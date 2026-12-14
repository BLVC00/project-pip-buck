(function () {
  // Безопасная работа со Storage (храним только настройки самой радиосвязи, но НЕ данные чужих игроков)
  const memStore = {};
  function safeGet(storeType, key) {
    try { return window[storeType].getItem(key); } catch (e) { return memStore[storeType + "_" + key] || null; }
  }
  function safeSet(storeType, key, val) {
    try { window[storeType].setItem(key, val); } catch (e) { memStore[storeType + "_" + key] = val; }
  }

  // Безопасное UTF-8 Base64 кодирование/декодирование (исправляет падение btoa/atob на кириллице)
  function encodePayloadUtf8(obj) {
    const json = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(json);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return encodeURIComponent(btoa(bin));
  }

  function decodePayloadUtf8(encoded) {
    const bin = atob(decodeURIComponent(encoded));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  // Жёсткая санитизация строковых данных от чужих игроков (защита от XSS и мусора)
  function cleanText(val, maxLen = 40) {
    return String(val || "").replace(/[\u0000-\u001F\u007F<>]/g, "").trim().slice(0, maxLen);
  }

  function cleanRoomCode(val) {
    return String(val || "").replace(/[^a-zA-Z0-9_-]/g, "").toUpperCase().slice(0, 24);
  }

  // Проверка валидности конфига Firebase (защита от подмены URL в invite-ссылке)
  function isValidFirebaseCfg(cfg) {
    if (!cfg || typeof cfg !== "object") return false;
    if (typeof cfg.apiKey !== "string" || !cfg.apiKey.trim()) return false;
    if (typeof cfg.databaseURL !== "string" || !/^https:\/\/[a-z0-9.-]+\.(firebaseio\.com|firebasedatabase\.app)\/?$/i.test(cfg.databaseURL.trim())) return false;
    return true;
  }

  // Санитизация векторных штрихов рисования (поддерживает привязку к модулю modId или к фону null)
  const ALLOWED_DRAW_COLORS = ["theme", "#39ff5a", "#ff9900", "#ff4444", "#5ce1ff", "#ffffff"];
  function sanitizeStrokes(arr) {
    if (!Array.isArray(arr)) return [];
    const res = [];
    const maxStrokes = 400;
    for (let i = 0; i < Math.min(arr.length, maxStrokes); i++) {
      const s = arr[i];
      if (!s || typeof s !== "object" || !Array.isArray(s.pts) || s.pts.length < 1) continue;
      const color = ALLOWED_DRAW_COLORS.includes(s.c) ? s.c : "theme";
      const size = Math.max(1, Math.min(28, Number(s.s) || 3));
      const modId = (typeof s.m === "string" && s.m.trim()) ? cleanText(s.m, 32) : null;
      const pts = [];
      for (let j = 0; j < Math.min(s.pts.length, 400); j++) {
        const pt = s.pts[j];
        if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1]))) {
          pts.push([Math.round(Number(pt[0])), Math.round(Number(pt[1]))]);
        }
      }
      if (pts.length > 0) {
        res.push({ c: color, s: size, m: modId, pts });
      }
    }
    return res;
  }

  // 1. Проверка и жёсткая фиксация статуса приглашённого игрока
  const urlParams = new URLSearchParams(window.location.search);
  const invitePayload = urlParams.get("invite");

  let isPlayerInvite = safeGet("sessionStorage", "pb_is_player") === "true" || safeGet("localStorage", "pb_kicked_lock") === "true";
  let inviteData = null;

  if (invitePayload) {
    isPlayerInvite = true;
    safeSet("sessionStorage", "pb_is_player", "true");
    try {
      const parsedInv = decodePayloadUtf8(invitePayload);
      if (parsedInv && isValidFirebaseCfg(parsedInv.cfg) && cleanRoomCode(parsedInv.room)) {
        inviteData = { cfg: parsedInv.cfg, room: cleanRoomCode(parsedInv.room) };
        safeSet("sessionStorage", "pb_invite_cache", JSON.stringify(inviteData));
      }
    } catch (e) {
      inviteData = null;
    }
    try {
      window.history.replaceState({}, document.title, window.location.pathname);
    } catch (e) { /* Игнорируем в sandbox */ }
  } else if (isPlayerInvite) {
    const cachedInv = safeGet("sessionStorage", "pb_invite_cache");
    if (cachedInv) {
      try {
        const parsedInv = JSON.parse(cachedInv);
        if (parsedInv && isValidFirebaseCfg(parsedInv.cfg) && cleanRoomCode(parsedInv.room)) {
          inviteData = { cfg: parsedInv.cfg, room: cleanRoomCode(parsedInv.room) };
        }
      } catch (e) { inviteData = null; }
    }
  }

  // 2. Идентификаторы текущей сессии
  let myId = safeGet("sessionStorage", "pb_uid") || "u_" + Math.random().toString(36).substring(2, 8);
  safeSet("sessionStorage", "pb_uid", myId);

  let myName = cleanText(safeGet("localStorage", "pb_name"), 28) || "Выживший_" + Math.floor(Math.random() * 99);
  let myRole = isPlayerInvite ? "player" : "gm";
  let gmSecret = isPlayerInvite ? "" : (safeGet("localStorage", "pb_gm_secret") || ("gm_" + (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2) + Date.now())));
  if (!isPlayerInvite) safeSet("localStorage", "pb_gm_secret", gmSecret);

  let isKicked = safeGet("localStorage", "pb_kicked_lock") === "true";
  let db = null;
  let fbApp = null;
  let fbRef = null;
  let currentRoom = null;
  let isSyncStarted = false;

  // Реестр активных слушателей и таймеров для предотвращения утечек памяти
  let unsubRoomPlayers = null;
  let unsubRoomMeta = null;
  let activeTargetUnsub = null;
  let fallbackSyncLoop = null;
  let cursorLoop = null;
  let gmSendTimer = null;
  let ownPushTimer = null;

  function cleanupSessionResources() {
    if (typeof unsubRoomPlayers === "function") { try { unsubRoomPlayers(); } catch (e) {} unsubRoomPlayers = null; }
    if (typeof unsubRoomMeta === "function") { try { unsubRoomMeta(); } catch (e) {} unsubRoomMeta = null; }
    if (typeof activeTargetUnsub === "function") { try { activeTargetUnsub(); } catch (e) {} activeTargetUnsub = null; }
    clearInterval(fallbackSyncLoop); fallbackSyncLoop = null;
    clearInterval(cursorLoop); cursorLoop = null;
    clearTimeout(gmSendTimer); gmSendTimer = null;
    clearTimeout(ownPushTimer); ownPushTimer = null;
    isSyncStarted = false;
  }

  // Оперативные состояния стрима и редактирования (без сохранения чужих данных у ГМ-а)
  let dataPanelOpen = false;
  let viewingTargetId = myId;
  let isGmEditingTarget = false;
  let ownSnapshotBeforeStream = null;
  let lastRenderedPacketHash = "";
  let lastSentGmCmdHash = "";
  let ignoreIncomingTargetUntil = 0;
  let isSilentRender = false;
  let targetNamesMap = {};

  // Состояния холста рисования (с жесткой привязкой штриха к модулю или к фону)
  let drawModeActive = false;
  let drawTool = "pen"; // "pen" | "eraser"
  let drawColor = "theme";
  let drawSize = 3;
  let currentDrawingStroke = null;
  let drawCanvasBg = null;
  let drawCanvasCapture = null; // Прозрачный слой-перехватчик кликов в режиме рисования
  let drawToolbarEl = null;

  // 3. Стили под интерфейс Пип-Бака и слоёв рисования
  const styleTag = document.createElement("style");
  styleTag.textContent = `
    #pb-net-data-modal {
      display: none;
      position: absolute;
      inset: 0;
      z-index: 980;
      background: rgba(2, 8, 3, 0.94);
      align-items: center;
      justify-content: center;
      padding: 12px;
    }
    #pb-net-data-modal.open { display: flex; }
    #pb-net-hud {
      display: none;
      position: sticky;
      top: 0; left: 0; right: 0;
      z-index: 910;
      background: rgba(7, 20, 9, 0.97);
      border-bottom: 1.5px solid var(--g);
      padding: 6px 10px;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 13px;
    }
    #pb-net-hud.open { display: flex; }
    #pb-net-hud.gm-editing {
      border-bottom-color: var(--amb);
      background: rgba(24, 14, 4, 0.97);
      color: var(--amb);
    }
    #pb-draw-toolbar {
      display: none;
      position: sticky;
      top: 0; left: 0; right: 0;
      z-index: 905;
      background: rgba(6, 16, 8, 0.96);
      border-bottom: 1.5px dashed var(--g);
      padding: 5px 10px;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      font-size: 12px;
    }
    #pb-draw-toolbar.open { display: flex; }
    .pb-draw-bg-layer {
      position: absolute;
      top: 0; left: 0;
      z-index: 0;
      pointer-events: none;
    }
    .pb-mod-draw-layer {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      z-index: 8;
      pointer-events: none;
    }
    #pb-draw-capture {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      z-index: 890;
      pointer-events: none;
      display: none;
    }
    #desktopCanvas.pb-drawing-active #pb-draw-capture {
      display: block;
      pointer-events: auto !important;
      cursor: crosshair;
      touch-action: none;
    }
    .pb-swatch {
      width: 18px; height: 18px;
      padding: 0;
      border: 1.5px solid var(--gd);
      border-radius: 3px;
      flex-shrink: 0;
    }
    .pb-swatch.active {
      border-color: #fff;
      box-shadow: 0 0 6px #fff;
      transform: scale(1.12);
    }
    #pb-remote-cursor {
      position: absolute;
      z-index: 915;
      pointer-events: none;
      display: none;
      transition: left 0.06s linear, top 0.06s linear;
    }
    .pb-cursor-arrow {
      width: 0; height: 0;
      border-left: 11px solid var(--g);
      border-top: 5px solid transparent;
      border-bottom: 5px solid transparent;
      transform: rotate(-35deg);
      filter: drop-shadow(0 0 4px var(--g));
    }
    .pb-cursor-tag {
      background: var(--g);
      color: #000;
      font-size: 10px;
      font-weight: 900;
      padding: 1px 5px;
      margin-left: 9px;
      margin-top: -2px;
      white-space: nowrap;
    }
    #desktopCanvas.pb-stream-readonly .win-body,
    #desktopCanvas.pb-stream-readonly .win-ctrls,
    #desktopCanvas.pb-stream-readonly .win-resize {
      pointer-events: none !important;
      user-select: none !important;
    }
    .pb-net-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      padding: 6px 8px;
      border: 1px solid var(--gd);
      background: var(--panel);
      font-size: .84rem;
      cursor: pointer;
    }
    .pb-net-row:hover { border-color: var(--g); background: var(--box); }
    .pb-net-row.active { border-color: var(--g); background: var(--box); box-shadow: inset 0 0 8px var(--glow); }
  `;
  document.head.appendChild(styleTag);

  let crtScreen = null;
  let screenContent = null;
  let desktopCanvas = null;
  let dataModal = null;
  let streamHud = null;
  let remoteCursorEl = null;

  function isTerminalReady() {
    if (!crtScreen) crtScreen = document.getElementById("crtScreen");
    if (!crtScreen) return false;
    return !crtScreen.classList.contains("off-state") && !crtScreen.classList.contains("booting-state");
  }

  // Безопасная отрисовка текста через DOM API (защита от XSS)
  function renderLockedPlayerModal(msg, isError) {
    if (!dataModal) return;
    dataModal.innerHTML = "";

    const mdl = document.createElement("div");
    mdl.className = "mdl";
    mdl.style.maxWidth = "440px";

    const hdr = document.createElement("div");
    hdr.className = "mdl-hdr";
    const titleSpan = document.createElement("span");
    titleSpan.style.color = isError ? "var(--red)" : "var(--g)";
    titleSpan.textContent = "[ DATA // РАДИОКАНАЛ ОТРЯДА ]";
    const closeBtn = document.createElement("button");
    closeBtn.className = "mini-btn";
    closeBtn.textContent = "✕";
    closeBtn.onclick = closeDataModal;
    hdr.append(titleSpan, closeBtn);

    const box = document.createElement("div");
    box.style.cssText = `padding:10px;border:1px solid ${isError ? "var(--red)" : "var(--gd)"};background:var(--bg);color:${isError ? "var(--red)" : "var(--g)"};font-size:.86rem;`;
    box.textContent = String(msg || "");

    mdl.append(hdr, box);
    dataModal.appendChild(mdl);
  }

  // --- ПОДСИСТЕМА РИСОВАНИЯ С ПРИВЯЗКОЙ К КОНКРЕТНОМУ МОДУЛЮ ИЛИ ФОНУ ---
  function ensureDrawLayers() {
    if (!desktopCanvas) return;
    if (!drawCanvasBg) {
      drawCanvasBg = document.createElement("canvas");
      drawCanvasBg.id = "pb-draw-bg";
      drawCanvasBg.className = "pb-draw-bg-layer";
    }
    if (!drawCanvasCapture) {
      drawCanvasCapture = document.createElement("div");
      drawCanvasCapture.id = "pb-draw-capture";
    }
    if (!desktopCanvas.contains(drawCanvasBg)) desktopCanvas.insertBefore(drawCanvasBg, desktopCanvas.firstChild);
    if (!desktopCanvas.contains(drawCanvasCapture)) desktopCanvas.appendChild(drawCanvasCapture);
    if (remoteCursorEl && !desktopCanvas.contains(remoteCursorEl)) desktopCanvas.appendChild(remoteCursorEl);
  }

  // Поиск самого верхнего (по z-index и порядку отрисовки) модуля под точкой (x, y) холста
  function findTopModuleAtPoint(x, y) {
    if (!Array.isArray(st.modules) || !st.modules.length) return null;
    let bestMod = null;
    let bestScore = -1;

    st.modules.forEach((m, idx) => {
      if (x >= m.x && x <= m.x + m.w && y >= m.y && y <= m.y + m.h) {
        const z = m.type === "bgpanel" ? 0 : (Number(m.z) || 1);
        const score = z * 10000 + idx;
        if (score >= bestScore) {
          bestScore = score;
          bestMod = m;
        }
      }
    });
    return bestMod;
  }

  function renderStrokeListOnCtx(ctx, strokes, themeColor) {
    strokes.forEach(s => {
      if (!s || !Array.isArray(s.pts) || s.pts.length === 0) return;
      const strokeColor = (s.c === "theme" || !s.c) ? themeColor : s.c;

      ctx.save();
      ctx.strokeStyle = strokeColor;
      ctx.fillStyle = strokeColor;
      ctx.lineWidth = s.s || 3;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.shadowColor = strokeColor;
      ctx.shadowBlur = Math.min(6, (s.s || 3) * 1.2);

      if (s.pts.length === 1) {
        ctx.beginPath();
        ctx.arc(s.pts[0][0], s.pts[0][1], (s.s || 3) / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(s.pts[0][0], s.pts[0][1]);
        for (let i = 1; i < s.pts.length; i++) {
          ctx.lineTo(s.pts[i][0], s.pts[i][1]);
        }
        ctx.stroke();
      }
      ctx.restore();
    });
  }

  function redrawAllStrokes() {
    ensureDrawLayers();
    if (!desktopCanvas || !drawCanvasBg) return;

    const themeColor = getComputedStyle(document.documentElement).getPropertyValue("--g").trim() || "#39ff5a";
    const allStrokes = Array.isArray(st.drawings) ? st.drawings : [];

    // 1. Отрисовка фонового слоя (штрихи с m === null, рисуются строго под всеми модулями)
    const bgW = Math.max(desktopCanvas.offsetWidth || 960, screenContent ? screenContent.clientWidth : 960);
    const bgH = Math.max(desktopCanvas.offsetHeight || 340, screenContent ? screenContent.clientHeight : 340);
    if (drawCanvasBg.width !== bgW || drawCanvasBg.height !== bgH) {
      drawCanvasBg.width = bgW;
      drawCanvasBg.height = bgH;
    }
    const ctxBg = drawCanvasBg.getContext("2d");
    ctxBg.clearRect(0, 0, bgW, bgH);
    const bgStrokes = allStrokes.filter(s => !s.m);
    renderStrokeListOnCtx(ctxBg, bgStrokes, themeColor);

    // 2. Отрисовка индивидуального слоя внутри каждого окна модуля (штрихи привязаны и обрезаны только им)
    const modById = new Map();
    if (Array.isArray(st.modules)) {
      st.modules.forEach(m => modById.set(m.id, m));
    }

    const strokesByMod = new Map();
    allStrokes.forEach(s => {
      if (!s.m || !modById.has(s.m)) return;
      if (!strokesByMod.has(s.m)) strokesByMod.set(s.m, []);
      strokesByMod.get(s.m).push(s);
    });

    desktopCanvas.querySelectorAll(".win-mod").forEach(winEl => {
      const mId = winEl.dataset.id;
      const modData = modById.get(mId);
      const modStrokes = strokesByMod.get(mId) || [];
      let modCanvas = winEl.querySelector(":scope > .pb-mod-draw-layer");

      if (!modStrokes.length || !modData) {
        if (modCanvas) modCanvas.remove();
        return;
      }

      if (!modCanvas) {
        modCanvas = document.createElement("canvas");
        modCanvas.className = "pb-mod-draw-layer";
        winEl.appendChild(modCanvas);
      }

      const mw = Math.max(10, Math.round(modData.w || winEl.offsetWidth || 100));
      const mh = Math.max(10, Math.round(modData.h || winEl.offsetHeight || 30));
      if (modCanvas.width !== mw || modCanvas.height !== mh) {
        modCanvas.width = mw;
        modCanvas.height = mh;
      }

      const mCtx = modCanvas.getContext("2d");
      mCtx.clearRect(0, 0, mw, mh);
      renderStrokeListOnCtx(mCtx, modStrokes, themeColor);
    });
  }

  function distToSegmentSq(px, py, x1, y1, x2, y2) {
    const l2 = (x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1);
    if (l2 === 0) return (px - x1) * (px - x1) + (py - y1) * (py - y1);
    let t = ((px - x1) * (x2 - x1) + (py - y1) * (y2 - y1)) / l2;
    t = Math.max(0, Math.min(1, t));
    const projX = x1 + t * (x2 - x1);
    const projY = y1 + t * (y2 - y1);
    return (px - projX) * (px - projX) + (py - projY) * (py - projY);
  }

  function eraseAtCanvasPoint(x, y) {
    if (!Array.isArray(st.drawings) || !st.drawings.length) return false;
    const radius = Math.max(12, drawSize * 3);
    const radSq = radius * radius;
    const beforeLen = st.drawings.length;

    const modById = new Map();
    if (Array.isArray(st.modules)) {
      st.modules.forEach(m => modById.set(m.id, m));
    }

    st.drawings = st.drawings.filter(s => {
      if (!s || !Array.isArray(s.pts)) return false;
      let offX = 0;
      let offY = 0;
      if (s.m) {
        const mod = modById.get(s.m);
        if (!mod) return false;
        offX = mod.x || 0;
        offY = mod.y || 0;
      }

      for (let i = 0; i < s.pts.length; i++) {
        const p1x = s.pts[i][0] + offX;
        const p1y = s.pts[i][1] + offY;
        if ((x - p1x) ** 2 + (y - p1y) ** 2 <= radSq) return false;
        if (i > 0) {
          const p0x = s.pts[i - 1][0] + offX;
          const p0y = s.pts[i - 1][1] + offY;
          if (distToSegmentSq(x, y, p0x, p0y, p1x, p1y) <= radSq) return false;
        }
      }
      return true;
    });

    if (st.drawings.length !== beforeLen) {
      redrawAllStrokes();
      if (typeof save === "function") save();
      if (viewingTargetId !== myId && isGmEditingTarget) scheduleLiveGmCommand();
      else if (viewingTargetId === myId) scheduleOwnPush(false);
      return true;
    }
    return false;
  }

  function toggleDrawMode(forceState) {
    if (!isTerminalReady()) return;
    if (viewingTargetId !== myId && !(myRole === "gm" && isGmEditingTarget)) return;

    drawModeActive = typeof forceState === "boolean" ? forceState : !drawModeActive;
    if (drawToolbarEl) drawToolbarEl.classList.toggle("open", drawModeActive);
    if (desktopCanvas) desktopCanvas.classList.toggle("pb-drawing-active", drawModeActive);

    const topDrawBtn = document.getElementById("pb-top-draw-btn");
    if (topDrawBtn) topDrawBtn.classList.toggle("on", drawModeActive);
  }

  function buildDrawSystem() {
    // 1. Кнопка "РИСОВАТЬ" в верхней панели переключателей корпуса
    const topBank = document.querySelector(".top-deck .switch-bank");
    if (topBank && !document.getElementById("pb-top-draw-btn")) {
      const slot = document.createElement("div");
      slot.className = "top-slot";
      const btn = document.createElement("button");
      btn.className = "hw-btn";
      btn.id = "pb-top-draw-btn";
      btn.textContent = "РИСОВАТЬ";
      btn.title = "Рисовать на модуле (привязывается к нему) или на фоне";
      btn.onclick = () => toggleDrawMode();
      slot.appendChild(btn);
      topBank.insertBefore(slot, topBank.firstChild);
    }

    // 2. Панель инструментов рисования внутри экрана
    drawToolbarEl = document.createElement("div");
    drawToolbarEl.id = "pb-draw-toolbar";
    drawToolbarEl.innerHTML = `
      <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
        <b>✏️ МАРКЕР:</b>
        <button class="mini-btn on" id="pb-dtool-pen">КИСТЬ</button>
        <button class="mini-btn" id="pb-dtool-eraser">ЛАСТИК</button>
        <span style="opacity:.4;">|</span>
        <div id="pb-dcolors" style="display:inline-flex;gap:4px;align-items:center;"></div>
        <span style="opacity:.4;">|</span>
        <label style="display:inline-flex;align-items:center;gap:4px;font-size:11px;">
          <span>ТОЛЩ:</span>
          <input type="range" id="pb-dsize" min="1" max="16" value="3" style="width:65px;padding:0;border:none;accent-color:var(--g);">
        </label>
        <small id="pb-dtarget-hint" style="opacity:.75;">(на модуле — крепится к нему, вне — на фоне)</small>
      </div>
      <div style="display:flex;align-items:center;gap:5px;">
        <button class="mini-btn" id="pb-dundo-btn" title="Отменить последний штрих">↶ ОТМЕНА</button>
        <button class="mini-btn red" id="pb-dclear-btn" title="Стереть все рисунки">ОЧИСТИТЬ</button>
        <button class="mini-btn" id="pb-dclose-btn">✕</button>
      </div>
    `;
    screenContent.insertBefore(drawToolbarEl, desktopCanvas);

    // Палитра цветов
    const colorsWrap = drawToolbarEl.querySelector("#pb-dcolors");
    ALLOWED_DRAW_COLORS.forEach(c => {
      const sw = document.createElement("button");
      sw.className = "pb-swatch" + (c === drawColor ? " active" : "");
      sw.style.background = c === "theme" ? "var(--g)" : c;
      sw.title = c === "theme" ? "Цвет экрана (темы)" : c;
      sw.onclick = () => {
        drawColor = c;
        drawTool = "pen";
        syncDrawToolbarUi();
      };
      colorsWrap.appendChild(sw);
    });

    function syncDrawToolbarUi() {
      document.getElementById("pb-dtool-pen").classList.toggle("on", drawTool === "pen");
      document.getElementById("pb-dtool-eraser").classList.toggle("on", drawTool === "eraser");
      colorsWrap.querySelectorAll(".pb-swatch").forEach((el, idx) => {
        el.classList.toggle("active", ALLOWED_DRAW_COLORS[idx] === drawColor && drawTool === "pen");
      });
    }

    document.getElementById("pb-dtool-pen").onclick = () => { drawTool = "pen"; syncDrawToolbarUi(); };
    document.getElementById("pb-dtool-eraser").onclick = () => { drawTool = "eraser"; syncDrawToolbarUi(); };
    document.getElementById("pb-dsize").oninput = (e) => {
      drawSize = Math.max(1, Math.min(16, Number(e.target.value) || 3));
    };
    document.getElementById("pb-dundo-btn").onclick = () => {
      if (!Array.isArray(st.drawings) || !st.drawings.length) return;
      st.drawings.pop();
      redrawAllStrokes();
      if (typeof save === "function") save();
      if (viewingTargetId !== myId && isGmEditingTarget) sendLiveGmCommandNow();
      else if (viewingTargetId === myId) scheduleOwnPush(false);
    };
    document.getElementById("pb-dclear-btn").onclick = () => {
      st.drawings = [];
      redrawAllStrokes();
      if (typeof save === "function") save();
      if (viewingTargetId !== myId && isGmEditingTarget) sendLiveGmCommandNow();
      else if (viewingTargetId === myId) scheduleOwnPush(false);
    };
    document.getElementById("pb-dclose-btn").onclick = () => toggleDrawMode(false);

    // 3. Обработка рисования: автоматическая привязка штриха к модулю под курсором или к фону
    ensureDrawLayers();
    let isPointerDown = false;
    let activeTargetMod = null;

    const getCanvasCoords = (e) => {
      const rect = desktopCanvas.getBoundingClientRect();
      return [
        Math.round(Math.max(0, Math.min(rect.width, e.clientX - rect.left))),
        Math.round(Math.max(0, Math.min(rect.height, e.clientY - rect.top)))
      ];
    };

    drawCanvasCapture.addEventListener("pointerdown", (e) => {
      if (!drawModeActive || e.button !== 0) return;
      if (viewingTargetId !== myId && !(myRole === "gm" && isGmEditingTarget)) return;

      e.preventDefault();
      e.stopPropagation();
      isPointerDown = true;
      try { drawCanvasCapture.setPointerCapture(e.pointerId); } catch (err) {}

      const [x, y] = getCanvasCoords(e);
      if (!Array.isArray(st.drawings)) st.drawings = [];

      if (drawTool === "eraser") {
        activeTargetMod = null;
        eraseAtCanvasPoint(x, y);
      } else {
        // Определяем: начали ли рисовать на конкретном модуле или на пустом фоне
        activeTargetMod = findTopModuleAtPoint(x, y);
        const hintEl = document.getElementById("pb-dtarget-hint");

        if (activeTargetMod) {
          // Координаты локальные относительно левого верхнего угла этого модуля
          const lx = Math.max(0, Math.min(activeTargetMod.w, x - activeTargetMod.x));
          const ly = Math.max(0, Math.min(activeTargetMod.h, y - activeTargetMod.y));
          currentDrawingStroke = { c: drawColor, s: drawSize, m: activeTargetMod.id, pts: [[lx, ly]] };
          if (hintEl) hintEl.textContent = `📌 ЗАКРЕПЛЕНО НА: ${activeTargetMod.title || "МОДУЛЬ"}`;
        } else {
          // Рисуем на фоне (координаты относительно холста, лежит под модулями)
          currentDrawingStroke = { c: drawColor, s: drawSize, m: null, pts: [[x, y]] };
          if (hintEl) hintEl.textContent = "🖼️ РИСУНОК НА ФОНЕ";
        }
        st.drawings.push(currentDrawingStroke);
        redrawAllStrokes();
      }
    });

    drawCanvasCapture.addEventListener("pointermove", (e) => {
      if (!isPointerDown || !drawModeActive) return;
      const [x, y] = getCanvasCoords(e);

      if (drawTool === "eraser") {
        eraseAtCanvasPoint(x, y);
      } else if (currentDrawingStroke) {
        let ptX = x;
        let ptY = y;
        if (activeTargetMod) {
          // Жёстко ограничиваем координаты границами выбранного модуля — рисунок остаётся ТОЛЬКО на нём
          ptX = Math.max(0, Math.min(activeTargetMod.w, x - activeTargetMod.x));
          ptY = Math.max(0, Math.min(activeTargetMod.h, y - activeTargetMod.y));
        }
        const lastPt = currentDrawingStroke.pts[currentDrawingStroke.pts.length - 1];
        if (!lastPt || Math.hypot(ptX - lastPt[0], ptY - lastPt[1]) >= 2) {
          currentDrawingStroke.pts.push([ptX, ptY]);
          redrawAllStrokes();
        }
      }
    });

    const finishStroke = (e) => {
      if (!isPointerDown) return;
      isPointerDown = false;
      activeTargetMod = null;
      try { drawCanvasCapture.releasePointerCapture(e.pointerId); } catch (err) {}
      currentDrawingStroke = null;
      redrawAllStrokes();
      if (typeof save === "function") save();
      if (viewingTargetId !== myId && isGmEditingTarget) sendLiveGmCommandNow();
      else if (viewingTargetId === myId) scheduleOwnPush(false);
    };

    drawCanvasCapture.addEventListener("pointerup", finishStroke);
    drawCanvasCapture.addEventListener("pointercancel", finishStroke);

    // 4. Интеграция рисунков в родной цикл отрисовки/удаления/изменения размера модулей Пип-Бака
    const origSanitizeState = window.sanitizeState;
    if (typeof origSanitizeState === "function") {
      window.sanitizeState = function (raw) {
        const res = origSanitizeState.apply(this, arguments);
        const validModIds = new Set(res.modules.map(m => m.id));
        const rawStrokes = raw && Array.isArray(raw.drawings) ? sanitizeStrokes(raw.drawings) : [];
        // Удаляем осиротевшие штрихи, если модуль был удалён
        res.drawings = rawStrokes.filter(s => !s.m || validModIds.has(s.m));
        return res;
      };
    }

    const origDeleteModule = window.deleteModule;
    if (typeof origDeleteModule === "function") {
      window.deleteModule = function () {
        const res = origDeleteModule.apply(this, arguments);
        if (Array.isArray(st.drawings)) {
          const validIds = new Set(st.modules.map(m => m.id));
          st.drawings = st.drawings.filter(s => !s.m || validIds.has(s.m));
        }
        redrawAllStrokes();
        return res;
      };
    }

    const origRenderModules = window.renderModules;
    if (typeof origRenderModules === "function") {
      window.renderModules = function () {
        const res = origRenderModules.apply(this, arguments);
        redrawAllStrokes();
        return res;
      };
    }

    const origApplyTheme = window.applyTheme;
    if (typeof origApplyTheme === "function") {
      window.applyTheme = function () {
        const res = origApplyTheme.apply(this, arguments);
        redrawAllStrokes();
        return res;
      };
    }

    const origExpand = window.expandCanvasToFit;
    if (typeof origExpand === "function") {
      window.expandCanvasToFit = function () {
        const res = origExpand.apply(this, arguments);
        redrawAllStrokes();
        return res;
      };
    }

    // Восстанавливаем рисунки из сохранённого профиля при старте
    try {
      const savedRaw = safeGet("localStorage", STORAGE_KEY);
      if (savedRaw) {
        const parsed = JSON.parse(savedRaw);
        let savedDrawings = [];
        if (Array.isArray(parsed.profiles)) {
          const act = parsed.profiles.find(p => p.id === parsed.activeProfId) || parsed.profiles[0];
          if (act && act.data && Array.isArray(act.data.drawings)) savedDrawings = act.data.drawings;
        } else if (Array.isArray(parsed.drawings)) {
          savedDrawings = parsed.drawings;
        }
        const validIds = new Set(st.modules.map(m => m.id));
        st.drawings = sanitizeStrokes(savedDrawings).filter(s => !s.m || validIds.has(s.m));
      }
    } catch (e) {}
    redrawAllStrokes();
  }

  function buildOnlineUI() {
    crtScreen = document.getElementById("crtScreen");
    screenContent = document.getElementById("screenContent");
    desktopCanvas = document.getElementById("desktopCanvas");
    if (!crtScreen || !screenContent || !desktopCanvas) return;

    dataModal = document.createElement("div");
    dataModal.id = "pb-net-data-modal";
    dataModal.onclick = (e) => { if (e.target === dataModal) closeDataModal(); };

    if (isKicked) {
      renderLockedPlayerModal("Вы были исключены из комнаты ГМ-ом. Меню создания комнаты недоступно.", true);
    } else if (isPlayerInvite) {
      if (!inviteData || !inviteData.cfg || !inviteData.room) {
        renderLockedPlayerModal("Ссылка-приглашение повреждена или устарела. Запросите у ГМ-а новую ссылку.", true);
      } else {
        dataModal.innerHTML = `
          <div class="mdl" style="max-width:440px;">
            <div class="mdl-hdr">
              <span>[ DATA // РАДИОКАНАЛ ОТРЯДА ]</span>
              <button class="mini-btn" id="pb-net-close">✕</button>
            </div>
            <div id="net-login" style="display:grid;gap:8px;">
              <small style="opacity:.8;">ПОЗЫВНОЙ ОПЕРАТИВНИКА:</small>
              <input type="text" id="net-name" maxlength="28" placeholder="Ваш позывной...">
              <button id="net-join-btn" style="width:100%;">[ ▶ ПОДКЛЮЧИТЬСЯ К КОМНАТЕ ]</button>
            </div>
            <div id="net-active" style="display:none;gap:8px;">
              <div style="font-size:.82rem;opacity:.9;">● ЧАСТОТА: <b id="pb-room-badge"></b> (РЕЖИМ ИГРОКА)</div>
              <small style="opacity:.75;">УЧАСТНИКИ (НАЖМИТЕ ДЛЯ СТРИМА ЛИСТА):</small>
              <div id="net-users-list" style="display:grid;gap:5px;max-height:220px;overflow-y:auto;"></div>
            </div>
          </div>
        `;
      }
    } else {
      const savedConfig = safeGet("localStorage", "pb_gm_firebase_cfg") || "";
      dataModal.innerHTML = `
        <div class="mdl" style="max-width:480px;">
          <div class="mdl-hdr">
            <span style="color:var(--amb);">[ DATA // КОМНАТА ГМ-А ]</span>
            <button class="mini-btn" id="pb-net-close">✕</button>
          </div>
          <div id="net-login" style="display:grid;gap:7px;">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
              <div>
                <small style="opacity:.8;">ИМЯ ГМ-А:</small>
                <input type="text" id="net-name" maxlength="28">
              </div>
              <div>
                <small style="opacity:.8;">КОД КОМНАТЫ:</small>
                <input type="text" id="net-room" maxlength="24" value="VAULT13">
              </div>
            </div>
            <small style="opacity:.8;">КЛЮЧ GOOGLE FIREBASE (firebaseConfig):</small>
            <textarea id="net-gm-cfg" style="min-height:84px;font-size:.76rem;" placeholder="Вставьте firebaseConfig = { ... }"></textarea>
            <button id="net-host-btn" class="amb" style="width:100%;">[ ▶ СОЗДАТЬ КОМНАТУ ]</button>
          </div>
          <div id="net-active" style="display:none;gap:8px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
              <span style="font-size:.82rem;">● КОМНАТА: <b id="pb-room-badge"></b></span>
              <button id="net-copy-invite" class="mini-btn">[ 🔗 ССЫЛКА ДЛЯ ИГРОКОВ ]</button>
            </div>
            <small style="opacity:.75;">УЧАСТНИКИ (НАЖМИТЕ ДЛЯ ПРОСМОТРА / ПРАВКИ):</small>
            <div id="net-users-list" style="display:grid;gap:5px;max-height:220px;overflow-y:auto;"></div>
          </div>
        </div>
      `;
      const cfgTa = dataModal.querySelector("#net-gm-cfg");
      if (cfgTa) cfgTa.value = savedConfig;
    }

    const nameInp = dataModal.querySelector("#net-name");
    if (nameInp) nameInp.value = myName;

    streamHud = document.createElement("div");
    streamHud.id = "pb-net-hud";
    streamHud.innerHTML = `
      <span id="pb-stream-title">📺 СТРИМ: <b id="pb-stream-target-name">---</b></span>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        <button id="net-gm-edit-btn" class="amb" style="display:none;">[ ✏️ РЕДАКТИРОВАТЬ ]</button>
        <button id="net-gm-kick-btn" class="red" style="display:none;">[ 🚫 ВЫГНАТЬ ]</button>
        <button id="pb-stream-list-btn">[ 👥 СПИСОК ]</button>
        <button id="pb-stream-exit-btn">[ ✕ МОЙ ЛИСТ ]</button>
      </div>
    `;

    remoteCursorEl = document.createElement("div");
    remoteCursorEl.id = "pb-remote-cursor";
    remoteCursorEl.innerHTML = `
      <div class="pb-cursor-arrow"></div>
      <div class="pb-cursor-tag" id="pb-cursor-name">Игрок</div>
    `;

    crtScreen.appendChild(dataModal);
    screenContent.insertBefore(streamHud, desktopCanvas);
    desktopCanvas.appendChild(remoteCursorEl);

    const btnClose = document.getElementById("pb-net-close");
    if (btnClose) btnClose.onclick = closeDataModal;
    document.getElementById("pb-stream-list-btn").onclick = openDataModal;
    document.getElementById("pb-stream-exit-btn").onclick = () => switchToOwnSheet();
  }

  function openDataModal() {
    if (!isTerminalReady() || !dataModal) return;
    dataPanelOpen = true;
    dataModal.classList.add("open");
    const dataBtn = findDataRockerBtn();
    if (dataBtn) dataBtn.classList.add("lit");
  }

  function closeDataModal() {
    dataPanelOpen = false;
    if (dataModal) dataModal.classList.remove("open");
    const dataBtn = findDataRockerBtn();
    if (dataBtn) dataBtn.classList.remove("lit");
  }

  function findDataRockerBtn() {
    return Array.from(document.querySelectorAll(".rocker-btn")).find(b => (b.getAttribute("onclick") || "").includes("'DATA'") || b.textContent.trim() === "DATA");
  }

  function closeAllNativeModals() {
    ["addMdl", "edMdl", "tagArchMdl", "artPickMdl", "jsMdl"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = "none";
    });
    if (typeof hideTip === "function") hideTip();
  }

  // 4. Сборка лёгкого эфемерного пакета (включая рисунки)
  function buildEphemeralPacket() {
    const curProf = profiles.find(p => p.id === activeProfId);
    const cleanSt = sanitizeState(st);
    const validIds = new Set(cleanSt.modules.map(m => m.id));
    cleanSt.drawings = sanitizeStrokes(st.drawings).filter(s => !s.m || validIds.has(s.m));
    return {
      st: cleanSt,
      activeProfName: cleanText(curProf ? curProf.name : "Профиль", 40),
      tagArchive: sanitizeArchive(tagArchive),
      cfgOpen: !!document.body.classList.contains("cfg-mode"),
      scroll: {
        x: screenContent ? Math.round(screenContent.scrollLeft) : 0,
        y: screenContent ? Math.round(screenContent.scrollTop) : 0
      }
    };
  }

  // Отрисовка входящего потока (вся чужая информация проходит через sanitizeState и sanitizeStrokes)
  function renderIncomingPacket(pkt, readonlyMode, saveToOwnDisk) {
    if (!pkt || typeof pkt !== "object" || !pkt.st || typeof pkt.st !== "object") return;
    isSilentRender = true;
    try {
      const incomingDrawings = sanitizeStrokes(pkt.st.drawings);
      st = sanitizeState(pkt.st);
      const validIds = new Set(st.modules.map(m => m.id));
      st.drawings = incomingDrawings.filter(s => !s.m || validIds.has(s.m));

      if (Array.isArray(pkt.tagArchive)) {
        tagArchive = sanitizeArchive(pkt.tagArchive);
      }

      if (typeof pkt.cfgOpen === "boolean") {
        const curCfg = document.body.classList.contains("cfg-mode");
        if (curCfg !== pkt.cfgOpen) {
          cfgOpen = pkt.cfgOpen;
          document.body.classList.toggle("cfg-mode", cfgOpen);
          const btnCfg = document.getElementById("btnCfg");
          if (btnCfg) btnCfg.classList.toggle("active", cfgOpen);
        }
      }

      const badge = document.getElementById("activeProfBadge");
      if (badge && pkt.activeProfName) badge.textContent = cleanText(pkt.activeProfName, 40).toUpperCase();

      applyTheme();
      applyCase();
      applyUiScale();
      syncLockUi();
      renderModules();
      redrawAllStrokes();

      if (pkt.scroll && typeof pkt.scroll === "object" && screenContent && readonlyMode) {
        screenContent.scrollLeft = Math.max(0, Number(pkt.scroll.x) || 0);
        screenContent.scrollTop = Math.max(0, Number(pkt.scroll.y) || 0);
      }

      ensureDrawLayers();
      desktopCanvas.classList.toggle("pb-stream-readonly", !!readonlyMode);

      if (saveToOwnDisk && viewingTargetId === myId) {
        const curSlot = profiles.find(p => p.id === activeProfId);
        if (curSlot) {
          curSlot.data = sanitizeState(st);
          curSlot.data.drawings = sanitizeStrokes(st.drawings);
        }
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProfId, profiles, tagArchive }));
        } catch (e) {}
      }
    } catch (e) { /* Игнорируем некорректный пакет */ }
    isSilentRender = false;
  }

  // 5. Подписка и отписка от потока конкретного игрока
  function switchToPlayerSheet(targetUid) {
    if (!fbRef || !db || targetUid === myId) return;

    closeAllNativeModals();
    toggleDrawMode(false);

    if (viewingTargetId === myId) {
      ownSnapshotBeforeStream = {
        rawStorage: safeGet("localStorage", STORAGE_KEY),
        packet: buildEphemeralPacket()
      };
    }

    if (typeof activeTargetUnsub === "function") {
      try { activeTargetUnsub(); } catch (e) {}
      activeTargetUnsub = null;
    }

    viewingTargetId = targetUid;
    isGmEditingTarget = false;
    lastRenderedPacketHash = "";
    lastSentGmCmdHash = "";
    ignoreIncomingTargetUntil = 0;
    closeDataModal();

    const targetName = targetNamesMap[targetUid] || "Игрок";
    updateStreamHud(targetName);

    const targetRef = fbRef.ref(db, `rooms/${currentRoom}/players/${targetUid}`);
    activeTargetUnsub = fbRef.onValue(targetRef, (snap) => {
      if (viewingTargetId !== targetUid) return;
      const data = snap.val();
      if (!data || typeof data !== "object") {
        switchToOwnSheet();
        openDataModal();
        return;
      }

      const safeTargetName = cleanText(data.name, 28) || targetName;
      targetNamesMap[targetUid] = safeTargetName;
      updateStreamHud(safeTargetName);
      updateRemoteCursor(data, safeTargetName);

      if (isGmEditingTarget && Date.now() < ignoreIncomingTargetUntil) {
        return;
      }

      if (data.livePacket && typeof data.livePacket === "object") {
        const incomingHash = JSON.stringify(data.livePacket);
        if (incomingHash !== lastRenderedPacketHash && incomingHash !== lastSentGmCmdHash) {
          const activeTag = document.activeElement && document.activeElement.tagName;
          const isTypingNow = isGmEditingTarget && (activeTag === "INPUT" || activeTag === "TEXTAREA");
          if (!isTypingNow) {
            lastRenderedPacketHash = incomingHash;
            renderIncomingPacket(data.livePacket, !isGmEditingTarget, false);
          }
        }
      }
    });
  }

  function switchToOwnSheet() {
    if (typeof activeTargetUnsub === "function") {
      try { activeTargetUnsub(); } catch (e) {}
      activeTargetUnsub = null;
    }

    closeAllNativeModals();
    toggleDrawMode(false);

    if (viewingTargetId === myId) {
      closeDataModal();
      return;
    }

    isGmEditingTarget = false;
    viewingTargetId = myId;
    lastRenderedPacketHash = "";
    lastSentGmCmdHash = "";
    streamHud.classList.remove("open", "gm-editing");
    if (remoteCursorEl) remoteCursorEl.style.display = "none";
    desktopCanvas.classList.remove("pb-stream-readonly");

    if (ownSnapshotBeforeStream) {
      const snap = ownSnapshotBeforeStream;
      ownSnapshotBeforeStream = null;
      if (snap.rawStorage) {
        safeSet("localStorage", STORAGE_KEY, snap.rawStorage);
        try {
          const parsed = JSON.parse(snap.rawStorage);
          if (Array.isArray(parsed.tagArchive)) tagArchive = sanitizeArchive(parsed.tagArchive);
          if (Array.isArray(parsed.profiles) && parsed.profiles.length) {
            profiles = parsed.profiles.map(p => {
              const d = sanitizeState(p.data);
              const vIds = new Set(d.modules.map(m => m.id));
              d.drawings = p.data && Array.isArray(p.data.drawings) ? sanitizeStrokes(p.data.drawings).filter(s => !s.m || vIds.has(s.m)) : [];
              return { id: String(p.id || uid()), name: String(p.name || "Профиль"), data: d };
            });
            activeProfId = profiles.some(p => p.id === parsed.activeProfId) ? parsed.activeProfId : profiles[0].id;
            st = sanitizeState(profiles.find(p => p.id === activeProfId).data);
          }
        } catch (e) {}
      }
      renderIncomingPacket(snap.packet, false, false);
      renderProfilesList();
    }
  }

  // Безопасное обновление HUD без вставки чужих имён через innerHTML
  function updateStreamHud(targetName) {
    streamHud.classList.add("open");
    streamHud.classList.toggle("gm-editing", isGmEditingTarget);

    const titleEl = document.getElementById("pb-stream-title");
    const editBtn = document.getElementById("net-gm-edit-btn");
    const kickBtn = document.getElementById("net-gm-kick-btn");

    if (titleEl) {
      titleEl.textContent = isGmEditingTarget ? "🔴 LIVE-ПРАВКА ТЕРМИНАЛА: " : "📺 СТРИМ ТЕРМИНАЛА: ";
      const b = document.createElement("b");
      b.textContent = cleanText(targetName, 28) || "Игрок";
      titleEl.appendChild(b);
    }

    if (editBtn) {
      if (isGmEditingTarget) {
        editBtn.style.display = "none";
      } else {
        editBtn.textContent = "[ ✏️ РЕДАКТИРОВАТЬ ]";
        editBtn.style.display = myRole === "gm" ? "inline-block" : "none";
      }
    }

    if (kickBtn) {
      kickBtn.style.display = myRole === "gm" ? "inline-block" : "none";
    }
  }

  function updateRemoteCursor(targetData, safeName) {
    if (!remoteCursorEl || viewingTargetId === myId) return;
    const c = targetData && targetData.cursor;
    if (c && typeof c === "object" && c.visible && Number.isFinite(Number(c.x)) && Number.isFinite(Number(c.y))) {
      const cx = Math.max(0, Math.min(1, Number(c.x)));
      const cy = Math.max(0, Math.min(1, Number(c.y)));
      remoteCursorEl.style.display = "block";
      remoteCursorEl.style.left = (cx * 100) + "%";
      remoteCursorEl.style.top = (cy * 100) + "%";
      document.getElementById("pb-cursor-name").textContent = safeName || "Игрок";
    } else {
      remoteCursorEl.style.display = "none";
    }
  }

  // 6. Мгновенная передача изменений в реальном времени (30 мс)
  function sendLiveGmCommandNow() {
    if (myRole !== "gm" || !isGmEditingTarget || viewingTargetId === myId || !fbRef || !db || isSilentRender) return;
    const pkt = buildEphemeralPacket();
    const hash = JSON.stringify(pkt);
    if (hash === lastSentGmCmdHash) return;

    lastSentGmCmdHash = hash;
    lastRenderedPacketHash = hash;
    ignoreIncomingTargetUntil = Date.now() + 750;

    fbRef.update(fbRef.ref(db, `rooms/${currentRoom}/players/${viewingTargetId}`), {
      livePacket: pkt,
      gmCommand: {
        packet: pkt,
        gmSignedBy: gmSecret,
        ts: Date.now()
      }
    });
  }

  function scheduleLiveGmCommand() {
    if (myRole !== "gm" || !isGmEditingTarget || viewingTargetId === myId || isSilentRender) return;
    clearTimeout(gmSendTimer);
    gmSendTimer = setTimeout(sendLiveGmCommandNow, 30);
  }

  // 7. Перехват родных функций Пип-Бака (только один раз)
  let hooksInstalled = false;
  function hookNativeEngine() {
    if (hooksInstalled) return;
    hooksInstalled = true;

    const origPersistAll = window.persistAll;
    window.persistAll = function () {
      if (isSilentRender) return;

      if (viewingTargetId !== myId) {
        sendLiveGmCommandNow();
        return;
      }

      if (typeof origPersistAll === "function") {
        origPersistAll.apply(this, arguments);
      }
      scheduleOwnPush(false);
    };

    const triggerInstantSync = () => {
      if (isSilentRender) return;
      if (viewingTargetId !== myId && isGmEditingTarget) {
        scheduleLiveGmCommand();
      } else if (viewingTargetId === myId) {
        scheduleOwnPush(false);
      }
    };

    document.addEventListener("input", triggerInstantSync, true);
    document.addEventListener("change", triggerInstantSync, true);
    document.addEventListener("pointerup", triggerInstantSync, true);
    document.addEventListener("keyup", triggerInstantSync, true);

    const guardReadonlyAction = (fnName) => {
      const orig = window[fnName];
      if (typeof orig !== "function") return;
      window[fnName] = function () {
        if (viewingTargetId !== myId && !(myRole === "gm" && isGmEditingTarget)) {
          return;
        }
        const res = orig.apply(this, arguments);
        if (viewingTargetId !== myId && isGmEditingTarget) {
          sendLiveGmCommandNow();
        } else if (viewingTargetId === myId) {
          scheduleOwnPush(false);
        }
        return res;
      };
    };

    ["cycleTheme", "cycleCase", "togLk", "doReset", "openJson", "openTagArchive", "openArtPick", "openEd", "toggleCfg"].forEach(guardReadonlyAction);
  }

  // 8. Привязка аппаратных кнопок корпуса (DATA, POWER, CFG)
  function bindNativeButtons() {
    buildOnlineUI();
    buildDrawSystem();
    hookNativeEngine();

    const dataBtn = findDataRockerBtn();
    if (dataBtn) {
      dataBtn.removeAttribute("onclick");
      dataBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (dataPanelOpen) closeDataModal();
        else openDataModal();
      });
    }

    const pwrBtn = document.getElementById("mechPwrBtn");
    if (pwrBtn) {
      pwrBtn.addEventListener("click", () => {
        if (dataPanelOpen) closeDataModal();
        if (drawModeActive) toggleDrawMode(false);
      }, true);
    }

    const cfgBtn = document.getElementById("btnCfg");
    if (cfgBtn) {
      cfgBtn.addEventListener("click", (e) => {
        if (viewingTargetId !== myId && !(myRole === "gm" && isGmEditingTarget)) {
          e.stopImmediatePropagation();
          switchToOwnSheet();
        }
      }, true);
    }

    if (isPlayerInvite && !isKicked) {
      setTimeout(openDataModal, 150);
    }

    setupAuthHandlers();
  }

  // 9. Подключение к Google Firebase (с кешированием SDK в памяти)
  let cachedFbSdk = null;
  async function loadFirebaseSDK() {
    if (cachedFbSdk) return cachedFbSdk;
    const host = ["https://www", "gstatic", "com"].join(".");
    const path = ["", "firebasejs", "10.8.0", ""].join("/");
    const { initializeApp, getApps, getApp } = await import(host + path + "firebase-app.js");
    const { getDatabase, ref, set, onValue, update, remove, onDisconnect } = await import(host + path + "firebase-database.js");
    cachedFbSdk = { initializeApp, getApps, getApp, getDatabase, ref, set, onValue, update, remove, onDisconnect };
    return cachedFbSdk;
  }

  function getOrCreateFirebaseApp(fb, cfg) {
    const existing = fb.getApps().find(a => a.name === "pb-online-app");
    return existing || fb.initializeApp(cfg, "pb-online-app");
  }

  function parseFirebaseConfig(rawText) {
    const cleaned = rawText
      .replace(/const\s+firebaseConfig\s*=\s*/g, "")
      .replace(/;$/, "")
      .replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":')
      .replace(/'/g, '"')
      .replace(/,\s*}/g, "}");
    const parsed = JSON.parse(cleaned);
    if (!isValidFirebaseCfg(parsed)) {
      throw new Error("Отсутствует корректный databaseURL (https://...firebaseio.com) или apiKey");
    }
    return parsed;
  }

  function setupAuthHandlers() {
    if (isKicked) return;

    if (isPlayerInvite) {
      const joinBtn = document.getElementById("net-join-btn");
      if (!joinBtn) return;
      joinBtn.onclick = async () => {
        if (isSyncStarted) return;
        joinBtn.disabled = true;
        try {
          const fb = await loadFirebaseSDK();
          fbRef = fb;
          myName = cleanText(document.getElementById("net-name").value, 28) || myName;
          safeSet("localStorage", "pb_name", myName);
          currentRoom = inviteData.room;
          fbApp = getOrCreateFirebaseApp(fb, inviteData.cfg);
          db = fb.getDatabase(fbApp);

          document.getElementById("pb-room-badge").textContent = currentRoom;
          document.getElementById("net-login").style.display = "none";
          document.getElementById("net-active").style.display = "grid";
          startSync(fb);
        } catch (err) {
          joinBtn.disabled = false;
          renderLockedPlayerModal("Ошибка подключения к комнате: " + err.message, true);
        }
      };
    } else {
      const hostBtn = document.getElementById("net-host-btn");
      if (!hostBtn) return;
      hostBtn.onclick = async () => {
        if (isSyncStarted) return;
        const rawCfg = document.getElementById("net-gm-cfg").value.trim();
        const room = cleanRoomCode(document.getElementById("net-room").value);
        if (!rawCfg || !room) return alert("Введите корректный код комнаты (латиница/цифры) и ключ Firebase!");

        let parsedCfg;
        try {
          parsedCfg = parseFirebaseConfig(rawCfg);
        } catch (e) {
          return alert("Ошибка в ключе Firebase: " + e.message);
        }

        hostBtn.disabled = true;
        try {
          const fb = await loadFirebaseSDK();
          fbRef = fb;
          safeSet("localStorage", "pb_gm_firebase_cfg", rawCfg);
          myName = cleanText(document.getElementById("net-name").value, 28) || myName;
          safeSet("localStorage", "pb_name", myName);
          currentRoom = room;
          fbApp = getOrCreateFirebaseApp(fb, parsedCfg);
          db = fb.getDatabase(fbApp);

          await fb.set(fb.ref(db, `rooms/${currentRoom}/meta`), {
            gmId: myId,
            gmSecret: gmSecret,
            createdAt: Date.now()
          });

          document.getElementById("net-copy-invite").onclick = () => {
            const encoded = encodePayloadUtf8({ cfg: parsedCfg, room: currentRoom });
            const inviteUrl = `${window.location.origin}${window.location.pathname}?invite=${encoded}`;
            try {
              navigator.clipboard.writeText(inviteUrl);
              alert("Ссылка скопирована! Отправьте её игрокам.");
            } catch (e) {
              prompt("Скопируйте ссылку для игроков вручную:", inviteUrl);
            }
          };

          document.getElementById("pb-room-badge").textContent = currentRoom;
          document.getElementById("net-login").style.display = "none";
          document.getElementById("net-active").style.display = "grid";
          startSync(fb);
        } catch (err) {
          hostBtn.disabled = false;
          alert("Ошибка запуска комнаты: " + err.message);
        }
      };
    }
  }

  // 10. Мгновенная трансляция своего экрана в облако
  let lastOwnPushedHash = "";

  function pushOwnPacketNow(force) {
    if (!fbRef || !db || !currentRoom || isKicked) return;
    if (viewingTargetId !== myId) return;

    const pkt = buildEphemeralPacket();
    const hash = JSON.stringify(pkt);
    if (force || hash !== lastOwnPushedHash) {
      lastOwnPushedHash = hash;
      fbRef.update(fbRef.ref(db, `rooms/${currentRoom}/players/${myId}`), {
        name: myName,
        role: myRole,
        livePacket: pkt,
        updatedAt: Date.now()
      });
    }
  }

  function scheduleOwnPush(force) {
    if (viewingTargetId !== myId || isSilentRender) return;
    if (force) {
      clearTimeout(ownPushTimer);
      pushOwnPacketNow(true);
      return;
    }
    clearTimeout(ownPushTimer);
    ownPushTimer = setTimeout(() => pushOwnPacketNow(false), 30);
  }

  let latestCursor = { x: 0.5, y: 0.5, visible: false };
  let cursorDirty = false;
  let mouseTrackingBound = false;

  function setupMouseTracking() {
    if (mouseTrackingBound) return;
    mouseTrackingBound = true;

    desktopCanvas.addEventListener("mousemove", (e) => {
      if (viewingTargetId !== myId) return;
      const rect = desktopCanvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const relY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      latestCursor = { x: Number(relX.toFixed(3)), y: Number(relY.toFixed(3)), visible: true };
      cursorDirty = true;
    }, { passive: true });

    desktopCanvas.addEventListener("mouseleave", () => {
      latestCursor.visible = false;
      cursorDirty = true;
    }, { passive: true });
  }

  // 11. Кик участника ГМ-ом
  async function kickPlayer(targetUid, targetName) {
    if (myRole !== "gm" || !fbRef || !db || targetUid === myId) return;
    const safeName = cleanText(targetName, 28) || "Участник";
    if (!confirm(`Выгнать участника "${safeName}" из комнаты?`)) return;

    await fbRef.update(fbRef.ref(db, `rooms/${currentRoom}/players/${targetUid}`), {
      kickedByGm: gmSecret
    });
    setTimeout(() => {
      if (fbRef && db && currentRoom) {
        fbRef.remove(fbRef.ref(db, `rooms/${currentRoom}/players/${targetUid}`));
      }
    }, 1200);

    if (viewingTargetId === targetUid) {
      switchToOwnSheet();
      openDataModal();
    }
  }

  // 12. Главный цикл комнаты
  function startSync(fb) {
    cleanupSessionResources();
    isSyncStarted = true;
    setupMouseTracking();
    pushOwnPacketNow(true);

    const myRef = fb.ref(db, `rooms/${currentRoom}/players/${myId}`);
    const roomRef = fb.ref(db, `rooms/${currentRoom}/players`);
    let verifiedGmSecret = null;

    try { fb.onDisconnect(myRef).remove(); } catch (e) {}

    unsubRoomMeta = fb.onValue(fb.ref(db, `rooms/${currentRoom}/meta`), (snap) => {
      if (snap.exists()) {
        verifiedGmSecret = snap.val().gmSecret;
      } else if (isPlayerInvite && !isKicked) {
        cleanupSessionResources();
        switchToOwnSheet();
        renderLockedPlayerModal("Комната закрыта ГМ-ом или связь с сервером потеряна.", true);
        openDataModal();
      }
    });

    fallbackSyncLoop = setInterval(() => {
      if (isKicked) return cleanupSessionResources();
      if (viewingTargetId !== myId && isGmEditingTarget) {
        sendLiveGmCommandNow();
      } else if (viewingTargetId === myId) {
        pushOwnPacketNow(false);
      }
    }, 1500);

    cursorLoop = setInterval(() => {
      if (isKicked) return cleanupSessionResources();
      if (cursorDirty) {
        cursorDirty = false;
        fb.update(myRef, { cursor: latestCursor });
      }
    }, 65);

    unsubRoomPlayers = fb.onValue(roomRef, (snapshot) => {
      if (isKicked) return;
      const allPlayers = snapshot.val() || {};
      const listEl = document.getElementById("net-users-list");
      if (!listEl) return;
      listEl.innerHTML = "";
      targetNamesMap = {};

      Object.entries(allPlayers).forEach(([uid, data]) => {
        if (!data || typeof data !== "object") return;
        const safePlayerName = cleanText(data.name, 28) || "Участник";
        targetNamesMap[uid] = safePlayerName;

        if (uid === myId && verifiedGmSecret && data.kickedByGm === verifiedGmSecret) {
          isKicked = true;
          safeSet("localStorage", "pb_kicked_lock", "true");
          fb.remove(myRef);
          cleanupSessionResources();
          switchToOwnSheet();
          renderLockedPlayerModal("Вы были исключены из комнаты ГМ-ом. Меню создания комнаты недоступно.", true);
          openDataModal();
          return;
        }

        if (uid === myId && verifiedGmSecret && data.gmCommand && typeof data.gmCommand === "object" && data.gmCommand.gmSignedBy === verifiedGmSecret) {
          const cmdPkt = data.gmCommand.packet;
          if (cmdPkt && typeof cmdPkt === "object") {
            if (viewingTargetId === myId) {
              const cmdHash = JSON.stringify(cmdPkt);
              lastOwnPushedHash = cmdHash;
              renderIncomingPacket(cmdPkt, false, true);
              fb.update(myRef, { gmCommand: null, livePacket: cmdPkt });
            } else if (ownSnapshotBeforeStream) {
              ownSnapshotBeforeStream.packet = cmdPkt;
              fb.update(myRef, { gmCommand: null });
            }
          }
        }

        const row = document.createElement("div");
        row.className = "pb-net-row" + (viewingTargetId === uid ? " active" : "");

        const label = document.createElement("span");
        const roleTag = data.role === "gm" ? "[ГМ]" : "[ИГРОК]";
        const selfTag = uid === myId ? " (ВЫ)" : "";
        label.textContent = `${uid === myId ? "★" : "📺"} ${safePlayerName}${selfTag} ${roleTag}`;
        row.appendChild(label);

        if (myRole === "gm" && uid !== myId) {
          const kickBtn = document.createElement("button");
          kickBtn.className = "mini-btn red";
          kickBtn.textContent = "✕ КИК";
          kickBtn.title = "Выгнать из комнаты";
          kickBtn.onclick = (e) => {
            e.stopPropagation();
            kickPlayer(uid, safePlayerName);
          };
          row.appendChild(kickBtn);
        }

        row.onclick = () => {
          if (uid === myId) switchToOwnSheet();
          else switchToPlayerSheet(uid);
        };

        listEl.appendChild(row);
      });
    });

    const editBtn = document.getElementById("net-gm-edit-btn");
    const kickBtn = document.getElementById("net-gm-kick-btn");

    if (editBtn && myRole === "gm") {
      editBtn.onclick = () => {
        if (viewingTargetId === myId || isGmEditingTarget) return;
        isGmEditingTarget = true;

        desktopCanvas.classList.remove("pb-stream-readonly");
        if (!document.body.classList.contains("cfg-mode")) {
          cfgOpen = true;
          document.body.classList.add("cfg-mode");
          const btnCfg = document.getElementById("btnCfg");
          if (btnCfg) btnCfg.classList.add("active");
          renderModules();
        }
        sendLiveGmCommandNow();

        ensureDrawLayers();
        updateStreamHud(targetNamesMap[viewingTargetId] || "Игрок");
      };
    }

    if (kickBtn && myRole === "gm") {
      kickBtn.onclick = () => {
        kickPlayer(viewingTargetId, targetNamesMap[viewingTargetId] || "Игрок");
      };
    }
  }

  window.addEventListener("beforeunload", () => {
    if (fbRef && db && currentRoom && myId) {
      try { fbRef.remove(fbRef.ref(db, `rooms/${currentRoom}/players/${myId}`)); } catch (e) {}
    }
    cleanupSessionResources();
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindNativeButtons);
  } else {
    bindNativeButtons();
  }
})();
