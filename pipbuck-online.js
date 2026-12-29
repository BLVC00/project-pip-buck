(function () {
  // Безопасная работа со Storage (храним только настройки самой радиосвязи, но НЕ данные чужих игроков)
  const memStore = {};
  function safeGet(storeType, key) {
    try { return window[storeType].getItem(key); } catch (e) { return memStore[storeType + "_" + key] || null; }
  }
  function safeSet(storeType, key, val) {
    try { window[storeType].setItem(key, val); } catch (e) { memStore[storeType + "_" + key] = val; }
  }
  function safeRemove(storeType, key) {
    try { window[storeType].removeItem(key); } catch (e) { delete memStore[storeType + "_" + key]; }
  }

  // Безопасное UTF-8 Base64 кодирование/декодирование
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

  // SHA-256 хэширование пароля комнаты
  async function hashRoomPassword(roomCode, rawPass) {
    const pass = String(rawPass || "").trim();
    if (!pass) return "";
    const text = `${cleanRoomCode(roomCode)}::pb_salt::${pass}`;
    if (typeof crypto !== "undefined" && crypto.subtle && typeof TextEncoder !== "undefined") {
      try {
        const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
      } catch (e) {}
    }
    let h1 = 0x811c9dc5, h2 = 0x1b873593;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 0x01000193);
      h2 = Math.imul(h2 ^ ch, 0x85ebca6b);
    }
    return "fbh_" + (h1 >>> 0).toString(16) + "_" + (h2 >>> 0).toString(16);
  }

  function normalizeMaxPlayers(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.max(1, Math.min(50, Math.round(n)));
  }

  function cleanText(val, maxLen = 40) {
    return String(val || "").replace(/[\u0000-\u001F\u007F<>]/g, "").trim().slice(0, maxLen);
  }

  function cleanRoomCode(val) {
    return String(val || "").replace(/[^a-zA-Z0-9_-]/g, "").toUpperCase().slice(0, 24);
  }

  function isValidFirebaseCfg(cfg) {
    if (!cfg || typeof cfg !== "object") return false;
    if (typeof cfg.apiKey !== "string" || !cfg.apiKey.trim()) return false;
    if (typeof cfg.databaseURL !== "string" || !/^https:\/\/[a-z0-9.-]+\.(firebaseio\.com|firebasedatabase\.app)\/?$/i.test(cfg.databaseURL.trim())) return false;
    return true;
  }

  function getRoomRestrictionsMap() {
    try {
      const raw = safeGet("localStorage", "pb_room_restrictions");
      const obj = raw ? JSON.parse(raw) : {};
      return (obj && typeof obj === "object") ? obj : {};
    } catch (e) { return {}; }
  }

  function getRoomRestriction(roomCode) {
    const code = cleanRoomCode(roomCode);
    if (!code) return null;
    const map = getRoomRestrictionsMap();
    return map[code] === "kick" || map[code] === "ban" ? map[code] : null;
  }

  function setRoomRestriction(roomCode, status) {
    const code = cleanRoomCode(roomCode);
    if (!code) return;
    const map = getRoomRestrictionsMap();
    if (status === "kick" || status === "ban") map[code] = status;
    else delete map[code];
    safeSet("localStorage", "pb_room_restrictions", JSON.stringify(map));
  }

  function hasAnyRoomRestrictions() {
    return Object.keys(getRoomRestrictionsMap()).length > 0;
  }

  // Санитизация векторных штрихов рисования
  const DRAW_SWATCHES = ["theme", "#39ff5a", "#00ffaa", "#5ce1ff", "#3b82f6", "#c86bff", "#ff4da6", "#ff4444", "#ff9900", "#ffe135", "#ffffff", "#111827"];

  function sanitizeStrokes(arr) {
    if (!Array.isArray(arr)) return [];
    const res = [];
    for (let i = 0; i < Math.min(arr.length, 800); i++) {
      const s = arr[i];
      if (!s || typeof s !== "object" || !Array.isArray(s.pts) || !s.pts.length) continue;
      const color = (s.c === "theme" || /^#[0-9a-fA-F]{6}$/.test(String(s.c || ""))) ? s.c : "theme";
      const size = Math.max(1, Math.min(32, Number(s.s) || 3));
      const modId = (typeof s.m === "string" && s.m.trim()) ? cleanText(s.m, 32) : null;
      const pts = [];
      for (let j = 0; j < Math.min(s.pts.length, 2500); j++) {
        const pt = s.pts[j];
        if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1]))) {
          pts.push([Math.round(Number(pt[0])), Math.round(Number(pt[1]))]);
        }
      }
      if (pts.length) res.push({ c: color, s: size, m: modId, pts });
    }
    return res;
  }

  // 1. Проверка и фиксация статуса приглашённого игрока
  const urlParams = new URLSearchParams(window.location.search);
  const invitePayload = urlParams.get("invite");

  safeRemove("localStorage", "pb_kicked_lock");
  safeRemove("localStorage", "pb_banned_lock");
  safeRemove("localStorage", "pb_locked_room");

  let isPlayerInvite = safeGet("sessionStorage", "pb_is_player") === "true" || hasAnyRoomRestrictions();
  let inviteData = null;

  if (invitePayload) {
    isPlayerInvite = true;
    safeSet("sessionStorage", "pb_is_player", "true");
    try {
      const parsedInv = decodePayloadUtf8(invitePayload);
      if (parsedInv && isValidFirebaseCfg(parsedInv.cfg) && cleanRoomCode(parsedInv.room)) {
        inviteData = {
          cfg: parsedInv.cfg,
          room: cleanRoomCode(parsedInv.room),
          hasPwd: !!parsedInv.hasPwd
        };
        safeSet("localStorage", "pb_invite_cache", JSON.stringify(inviteData));
      }
    } catch (e) { inviteData = null; }
    try { window.history.replaceState({}, document.title, window.location.pathname); } catch (e) {}
  } else if (isPlayerInvite) {
    const cachedInv = safeGet("localStorage", "pb_invite_cache") || safeGet("sessionStorage", "pb_invite_cache");
    if (cachedInv) {
      try {
        const parsedInv = JSON.parse(cachedInv);
        if (parsedInv && isValidFirebaseCfg(parsedInv.cfg) && cleanRoomCode(parsedInv.room)) {
          inviteData = {
            cfg: parsedInv.cfg,
            room: cleanRoomCode(parsedInv.room),
            hasPwd: !!parsedInv.hasPwd
          };
        }
      } catch (e) { inviteData = null; }
    }
  }

  // 2. Идентификаторы текущей сессии
  let myId = safeGet("localStorage", "pb_uid") || safeGet("sessionStorage", "pb_uid") || "u_" + Math.random().toString(36).substring(2, 8);
  safeSet("localStorage", "pb_uid", myId);
  safeSet("sessionStorage", "pb_uid", myId);

  let myName = cleanText(safeGet("localStorage", "pb_name"), 28) || "Выживший_" + Math.floor(Math.random() * 99);
  let myRole = isPlayerInvite ? "player" : "gm";
  let gmSecret = isPlayerInvite ? "" : (safeGet("localStorage", "pb_gm_secret") || ("gm_" + (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2) + Date.now())));
  if (!isPlayerInvite) safeSet("localStorage", "pb_gm_secret", gmSecret);

  const activeInviteRoom = inviteData ? inviteData.room : null;
  let isKicked = !!(activeInviteRoom && getRoomRestriction(activeInviteRoom) === "kick");
  let isBanned = !!(activeInviteRoom && getRoomRestriction(activeInviteRoom) === "ban");

  let db = null;
  let fbApp = null;
  let fbRef = null;
  let activeGmCfg = null;
  let currentRoom = null;
  let currentRoomMaxPlayers = 0;
  let currentRoomHasPassword = false;
  let isSyncStarted = false;

  function getGmSavedRooms() {
    try {
      const raw = safeGet("localStorage", "pb_gm_rooms_list");
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.map(cleanRoomCode).filter(Boolean) : [];
    } catch (e) { return []; }
  }

  function addGmSavedRoom(roomCode) {
    const code = cleanRoomCode(roomCode);
    if (!code) return;
    const list = getGmSavedRooms().filter(r => r !== code);
    list.unshift(code);
    safeSet("localStorage", "pb_gm_rooms_list", JSON.stringify(list.slice(0, 15)));
  }

  function removeGmSavedRoom(roomCode) {
    const code = cleanRoomCode(roomCode);
    const list = getGmSavedRooms().filter(r => r !== code);
    safeSet("localStorage", "pb_gm_rooms_list", JSON.stringify(list));
  }

  let unsubRoomPlayers = null;
  let unsubRoomKicked = null;
  let unsubRoomBanned = null;
  let unsubRoomMeta = null;
  let unsubMyRestriction = null;
  let activeTargetUnsub = null;
  let gmSendTimer = null;
  let ownPushTimer = null;
  let lastRenderedRosterSignature = "";

  function cleanupSessionResources() {
    if (typeof unsubRoomPlayers === "function") { try { unsubRoomPlayers(); } catch (e) {} unsubRoomPlayers = null; }
    if (typeof unsubRoomKicked === "function") { try { unsubRoomKicked(); } catch (e) {} unsubRoomKicked = null; }
    if (typeof unsubRoomBanned === "function") { try { unsubRoomBanned(); } catch (e) {} unsubRoomBanned = null; }
    if (typeof unsubRoomMeta === "function") { try { unsubRoomMeta(); } catch (e) {} unsubRoomMeta = null; }
    if (typeof unsubMyRestriction === "function") { try { unsubMyRestriction(); } catch (e) {} unsubMyRestriction = null; }
    if (typeof activeTargetUnsub === "function") { try { activeTargetUnsub(); } catch (e) {} activeTargetUnsub = null; }
    clearTimeout(gmSendTimer); gmSendTimer = null;
    clearTimeout(ownPushTimer); ownPushTimer = null;
    lastRenderedRosterSignature = "";
    isSyncStarted = false;
  }

  let dataPanelOpen = false;
let viewingTargetId = myId;
window.pbGetActiveSheetOwner = () => viewingTargetId || myId;
  let isGmEditingTarget = false;
  let ownSnapshotBeforeStream = null;
  let lastRenderedPacketHash = "";
  let lastSentGmCmdHash = "";
  let ignoreIncomingTargetUntil = 0;
  let isSilentRender = false;
  let targetNamesMap = {};
  let cachedTagArchiveJson = "";
  let cachedTagArchiveSanitized = [];

  // Флаги защиты игрока от вмешательства во время его активных действий
  let isLocalPointerActive = false;
  let deferredIncomingGmPacket = null;

  // Состояния рисования и кэш холстов для 60 FPS плавности
  let drawOn = false, drawTool = "pen", drawColor = "theme", penSz = 3, eraSz = 16;
  let isDrawingStrokeNow = false, curStroke = null, targetDrawMod = null, drawPointerId = null;
  let drawBarEl = null, drawBgCvs = null, drawEraRing = null, topDrawBtn = null;
  let activeDrawCtx = null, activeDrawThemeColor = "#39ff5a", drawRafId = null;
  let cachedCanvasRect = null;

  // 3. Стили под интерфейс Пип-Бака и рисование
  const styleTag = document.createElement("style");
  styleTag.textContent = `
    .top-deck .switch-bank { position: relative; z-index: 25 !important; }
    #pb-net-data-modal {
      display: none; position: absolute; inset: 0; z-index: 980;
      background: rgba(2, 8, 3, 0.94); align-items: center; justify-content: center; padding: 12px;
    }
    #pb-net-data-modal.open { display: flex; }
    #pb-net-hud {
      display: none; position: sticky; top: 0; left: 0; right: 0; z-index: 910;
      background: rgba(7, 20, 9, 0.97); border-bottom: 1.5px solid var(--g);
      padding: 6px 10px; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px;
    }
    #pb-net-hud.open { display: flex; }
    #pb-net-hud.gm-editing { border-bottom-color: var(--amb); background: rgba(24, 14, 4, 0.97); color: var(--amb); }
    #pb-draw-bar {
      display: none; position: sticky; top: 0; left: 0; right: 0; z-index: 912;
      background: rgba(5,15,7,.97); border-bottom: 1.5px dashed var(--g);
      padding: 5px 10px; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px;
    }
    #pb-draw-bar.open { display: flex; }
    .pb-bg-cvs { position: absolute; top: 0; left: 0; z-index: 0; pointer-events: none; }
    .pb-mod-cvs { position: absolute; top: 0; left: 0; width: 100%; height: 100%; z-index: 60; pointer-events: none; }
    #desktopCanvas.pb-draw-mode { cursor: crosshair !important; touch-action: none !important; }
    #desktopCanvas.pb-draw-mode * { pointer-events: none !important; user-select: none !important; }
    #desktopCanvas.pb-draw-mode.pb-era-mode { cursor: none !important; }
    #pb-era-ring {
      position: absolute; left: 0; top: 0; border: 1.5px dashed var(--red); background: rgba(255,68,68,.15);
      border-radius: 50%; pointer-events: none; will-change: transform; z-index: 900; display: none;
    }
    .pb-sw { width: 16px; height: 16px; padding: 0; border: 1.5px solid var(--gd); border-radius: 3px; }
    .pb-sw.on { border-color: #fff; box-shadow: 0 0 6px #fff; transform: scale(1.15); }
    #screenContent.pb-stream-readonly-screen .debug-bar { display: none !important; pointer-events: none !important; }
    #desktopCanvas.pb-stream-readonly .win-mod,
    #desktopCanvas.pb-stream-readonly .win-hdr,
    #desktopCanvas.pb-stream-readonly .win-body,
    #desktopCanvas.pb-stream-readonly .win-ctrls,
    #desktopCanvas.pb-stream-readonly .win-resize {
      pointer-events: none !important; user-select: none !important; cursor: default !important;
    }
    #desktopCanvas.pb-stream-readonly .win-resize { display: none !important; }
    .pb-net-row {
      display: flex; justify-content: space-between; align-items: center; gap: 6px;
      padding: 6px 8px; border: 1px solid var(--gd); background: var(--panel); font-size: .84rem; cursor: pointer;
    }
    .pb-net-row:hover { border-color: var(--g); background: var(--box); }
    .pb-net-row.active { border-color: var(--g); background: var(--box); box-shadow: inset 0 0 8px var(--glow); }
    .pb-kicked-row {
      display: flex; justify-content: space-between; align-items: center; gap: 6px;
      padding: 5px 8px; border: 1px dashed var(--amb); background: rgba(45, 28, 5, 0.4); color: var(--amb); font-size: .79rem;
    }
    .pb-banned-row {
      display: flex; justify-content: space-between; align-items: center; gap: 6px;
      padding: 5px 8px; border: 1px solid var(--red); background: rgba(45, 8, 8, 0.45); color: var(--red); font-size: .79rem;
    }
    .pb-room-chip {
      display: inline-flex; align-items: center; gap: 4px; border: 1px solid var(--gd);
      background: var(--panel); padding: 2px 6px; font-size: .74rem; cursor: pointer;
    }
    .pb-room-chip:hover { border-color: var(--amb); color: var(--amb); }
  `;
  document.head.appendChild(styleTag);

  let crtScreen = null;
  let screenContent = null;
  let desktopCanvas = null;
  let dataModal = null;
  let streamHud = null;

  function isTerminalReady() {
    if (!crtScreen) crtScreen = document.getElementById("crtScreen");
    if (!crtScreen) return false;
    return !crtScreen.classList.contains("off-state") && !crtScreen.classList.contains("booting-state");
  }

  function isAnyNativeModalOpen() {
    return ["addMdl", "edMdl", "tagArchMdl", "artPickMdl", "jsMdl"].some(id => {
      const el = document.getElementById(id);
      return el && el.style.display === "flex";
    });
  }

  function isLocalUserBusyOnOwnSheet() {
    if (isDrawingStrokeNow || isLocalPointerActive) return true;
    if (isAnyNativeModalOpen()) return true;
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA" || activeEl.tagName === "SELECT")) {
      if (!activeEl.closest("#pb-net-data-modal") && !activeEl.closest("#pb-draw-bar")) {
        return true;
      }
    }
    return false;
  }

  function flushDeferredGmPacket() {
    if (!deferredIncomingGmPacket || viewingTargetId !== myId) return;
    if (isLocalUserBusyOnOwnSheet()) return;
    const pkt = deferredIncomingGmPacket;
    deferredIncomingGmPacket = null;
    renderIncomingPacket(pkt, false, true);
  }

  // --- ПОДСИСТЕМА РИСОВАНИЯ (ОПТИМИЗИРОВАННЫЙ 60 FPS РЕНДЕРИНГ) ---
  function drawStrokesList(ctx, list, thColor) {
    list.forEach(s => {
      if (!s || !Array.isArray(s.pts) || !s.pts.length) return;
      const col = (!s.c || s.c === "theme") ? thColor : s.c;
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle = col;
      ctx.lineWidth = s.s || 3;
      ctx.lineCap = ctx.lineJoin = "round";
      if (s.pts.length === 1) {
        ctx.beginPath();
        ctx.arc(s.pts[0][0], s.pts[0][1], (s.s || 3) / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(s.pts[0][0], s.pts[0][1]);
        for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i][0], s.pts[i][1]);
        ctx.stroke();
      }
      ctx.restore();
    });
  }

  function ensureModuleCanvas(modId, modObj) {
    if (!desktopCanvas) return null;
    const el = desktopCanvas.querySelector(`.win-mod[data-id="${modId}"]`);
    if (!el) return null;
    let c = el.querySelector(":scope > .pb-mod-cvs");
    if (!c) {
      c = document.createElement("canvas");
      c.className = "pb-mod-cvs";
      el.appendChild(c);
    }
    const mw = Math.max(10, Math.round((modObj && modObj.w) || el.offsetWidth || 100));
    const mh = Math.max(10, Math.round((modObj && modObj.h) || el.offsetHeight || 30));
    if (c.width !== mw || c.height !== mh) {
      c.width = mw;
      c.height = mh;
    }
    return c;
  }

  function redrawSingleLayer(modId) {
    const th = activeDrawThemeColor || getComputedStyle(document.documentElement).getPropertyValue("--g").trim() || "#39ff5a";
    const all = Array.isArray(st.drawings) ? st.drawings : [];
    if (!modId) {
      if (!drawBgCvs) return;
      const bCtx = drawBgCvs.getContext("2d");
      bCtx.clearRect(0, 0, drawBgCvs.width, drawBgCvs.height);
      drawStrokesList(bCtx, all.filter(s => !s.m), th);
    } else {
      const m = (st.modules || []).find(item => item.id === modId);
      const c = ensureModuleCanvas(modId, m);
      if (!c) return;
      const list = all.filter(s => s.m === modId);
      if (!list.length) {
        c.remove();
        return;
      }
      const mCtx = c.getContext("2d");
      mCtx.clearRect(0, 0, c.width, c.height);
      drawStrokesList(mCtx, list, th);
    }
  }

  function redrawAllStrokes() {
    if (!desktopCanvas || !screenContent || !drawBgCvs) return;
    if (!desktopCanvas.contains(drawBgCvs)) desktopCanvas.insertBefore(drawBgCvs, desktopCanvas.firstChild);
    if (drawEraRing && !desktopCanvas.contains(drawEraRing)) desktopCanvas.appendChild(drawEraRing);

    const th = getComputedStyle(document.documentElement).getPropertyValue("--g").trim() || "#39ff5a";
    activeDrawThemeColor = th;
    const all = Array.isArray(st.drawings) ? st.drawings : [];
    const w = Math.max(desktopCanvas.offsetWidth || 960, screenContent.clientWidth || 960);
    const h = Math.max(desktopCanvas.offsetHeight || 340, screenContent.clientHeight || 340);
    if (drawBgCvs.width !== w || drawBgCvs.height !== h) {
      drawBgCvs.width = w;
      drawBgCvs.height = h;
    }
    const bCtx = drawBgCvs.getContext("2d");
    bCtx.clearRect(0, 0, w, h);
    drawStrokesList(bCtx, all.filter(s => !s.m), th);

    const mods = new Map((st.modules || []).map(m => [m.id, m]));
    desktopCanvas.querySelectorAll(".win-mod").forEach(el => {
      const id = el.dataset.id;
      const m = mods.get(id);
      const list = all.filter(s => s.m === id);
      let c = el.querySelector(":scope > .pb-mod-cvs");
      if (!list.length || !m) {
        if (c) c.remove();
        return;
      }
      if (!c) {
        c = document.createElement("canvas");
        c.className = "pb-mod-cvs";
        el.appendChild(c);
      }
      const mw = Math.max(10, Math.round(m.w || el.offsetWidth || 100));
      const mh = Math.max(10, Math.round(m.h || el.offsetHeight || 30));
      if (c.width !== mw || c.height !== mh) {
        c.width = mw;
        c.height = mh;
      }
      const mCtx = c.getContext("2d");
      mCtx.clearRect(0, 0, mw, mh);
      drawStrokesList(mCtx, list, th);
    });
  }

  function topModAt(x, y) {
    let best = null, bestZ = -1;
    (st.modules || []).forEach((m, i) => {
      if (x >= m.x && x <= m.x + m.w && y >= m.y && y <= m.y + m.h) {
        const score = (m.type === "bgpanel" ? 0 : (m.z || 1)) * 10000 + i;
        if (score >= bestZ) { bestZ = score; best = m; }
      }
    });
    return best;
  }

  // Точечное вырезание окружности ластика из отрезка (x1, y1) -> (x2, y2)
  function subtractCircleFromSegment(x1, y1, x2, y2, cx, cy, r) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    const rSq = r * r;

    if (lenSq < 1e-6) {
      const dSq = (x1 - cx) * (x1 - cx) + (y1 - cy) * (y1 - cy);
      return dSq <= rSq ? [] : [[[x1, y1]]];
    }

    const fx = x1 - cx;
    const fy = y1 - cy;
    const b = 2 * (fx * dx + fy * dy);
    const c = (fx * fx + fy * fy) - rSq;
    let disc = b * b - 4 * lenSq * c;

    if (disc <= 0) {
      return [[[x1, y1], [x2, y2]]];
    }

    disc = Math.sqrt(disc);
    const t1 = (-b - disc) / (2 * lenSq);
    const t2 = (-b + disc) / (2 * lenSq);

    if (t2 <= 0 || t1 >= 1) {
      return [[[x1, y1], [x2, y2]]];
    }

    const out = [];
    if (t1 > 0) {
      out.push([[x1, y1], [Math.round(x1 + t1 * dx), Math.round(y1 + t1 * dy)]]);
    }
    if (t2 < 1) {
      out.push([[Math.round(x1 + t2 * dx), Math.round(y1 + t2 * dy)], [x2, y2]]);
    }
    return out;
  }

  function eraseAtPoint(x, y) {
    if (!Array.isArray(st.drawings) || !st.drawings.length) return;
    const activeMod = topModAt(x, y);
    const activeModId = activeMod ? activeMod.id : null;
    const ox = activeMod ? activeMod.x : 0;
    const oy = activeMod ? activeMod.y : 0;

    let layerChanged = false;
    const next = [];

    for (let idx = 0; idx < st.drawings.length; idx++) {
      const s = st.drawings[idx];
      if ((s.m || null) !== activeModId) {
        next.push(s);
        continue;
      }

      const effR = eraSz + (s.s || 3) * 0.35;
      const effRSq = effR * effR;

      if (s.pts.length === 1) {
        const gx = s.pts[0][0] + ox;
        const gy = s.pts[0][1] + oy;
        if ((gx - x) * (gx - x) + (gy - y) * (gy - y) > effRSq) {
          next.push(s);
        } else {
          layerChanged = true;
        }
        continue;
      }

      let strokeTouched = false;
      let curChain = [];
      for (let i = 0; i < s.pts.length - 1; i++) {
        const x1 = s.pts[i][0] + ox;
        const y1 = s.pts[i][1] + oy;
        const x2 = s.pts[i + 1][0] + ox;
        const y2 = s.pts[i + 1][1] + oy;

        // Быстрый отсев отрезков, которые заведомо далеко от круга ластика
        const minX = Math.min(x1, x2) - effR;
        const maxX = Math.max(x1, x2) + effR;
        const minY = Math.min(y1, y2) - effR;
        const maxY = Math.max(y1, y2) + effR;
        if (x < minX || x > maxX || y < minY || y > maxY) {
          if (!curChain.length) curChain.push([s.pts[i][0], s.pts[i][1]]);
          curChain.push([s.pts[i + 1][0], s.pts[i + 1][1]]);
          continue;
        }

        const pieces = subtractCircleFromSegment(x1, y1, x2, y2, x, y, effR);
        if (pieces.length !== 1 || pieces[0][0][0] !== x1 || pieces[0][0][1] !== y1 || pieces[0][1][0] !== x2 || pieces[0][1][1] !== y2) {
          strokeTouched = true;
          layerChanged = true;
        }

        if (!pieces.length) {
          if (curChain.length) {
            next.push({ c: s.c, s: s.s, m: s.m, pts: curChain });
            curChain = [];
          }
        } else {
          pieces.forEach(piece => {
            const p0 = [Math.round(piece[0][0] - ox), Math.round(piece[0][1] - oy)];
            const p1 = piece[1] ? [Math.round(piece[1][0] - ox), Math.round(piece[1][1] - oy)] : null;

            if (!curChain.length) {
              curChain.push(p0);
            } else {
              const tail = curChain[curChain.length - 1];
              if (Math.abs(tail[0] - p0[0]) > 1 || Math.abs(tail[1] - p0[1]) > 1) {
                next.push({ c: s.c, s: s.s, m: s.m, pts: curChain });
                curChain = [p0];
              }
            }
            if (p1 && (p1[0] !== p0[0] || p1[1] !== p0[1])) {
              curChain.push(p1);
            }
          });
        }
      }

      if (!strokeTouched) {
        next.push(s);
      } else if (curChain.length) {
        next.push({ c: s.c, s: s.s, m: s.m, pts: curChain });
      }
    }

    if (layerChanged) {
      st.drawings = next;
      redrawSingleLayer(activeModId);
    }
  }

  function setDrawMode(v) {
    if (!isTerminalReady() || !desktopCanvas || !drawBarEl) return;
    if (desktopCanvas.classList.contains("pb-stream-readonly")) return;
    drawOn = typeof v === "boolean" ? v : !drawOn;
    if (topDrawBtn) topDrawBtn.classList.toggle("on", drawOn);
    drawBarEl.classList.toggle("open", drawOn);
    desktopCanvas.classList.toggle("pb-draw-mode", drawOn);
    desktopCanvas.classList.toggle("pb-era-mode", drawOn && drawTool === "eraser");
    if (!drawOn && drawEraRing) drawEraRing.style.display = "none";
    if (drawOn) redrawAllStrokes();
  }

  function initDrawSystem() {
    const topDeck = document.querySelector(".top-deck");
    topDrawBtn = document.createElement("button");
    topDrawBtn.className = "hw-btn";
    topDrawBtn.id = "pb-draw-toggle";
    topDrawBtn.textContent = "РИСОВАТЬ";
    topDrawBtn.style.cssText = "width:auto;height:25px;position:relative;z-index:30;";

    const bank = topDeck && topDeck.querySelector(".switch-bank");
    if (bank) {
      const slot = document.createElement("div");
      slot.className = "top-slot";
      slot.appendChild(topDrawBtn);
      bank.insertBefore(slot, bank.firstChild);
    } else if (topDeck) {
      topDeck.appendChild(topDrawBtn);
    }

    drawBarEl = document.createElement("div");
    drawBarEl.id = "pb-draw-bar";
    drawBarEl.innerHTML = `
      <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
        <b>✏️ МАРКЕР:</b>
        <button class="mini-btn on" id="pbd-pen">КИСТЬ</button>
        <button class="mini-btn" id="pbd-era">ЛАСТИК</button>
        <div id="pbd-cols" style="display:inline-flex;gap:3px;align-items:center;"></div>
        <input type="color" id="pbd-pick" value="#39ff5a" style="width:22px;height:18px;padding:0;border:1px solid var(--g);background:none;">
        <label style="display:inline-flex;align-items:center;gap:4px;">
          <span>РАЗМЕР:</span>
          <input type="range" id="pbd-sz" min="1" max="32" value="3" style="width:60px;padding:0;border:none;accent-color:var(--g);">
          <b id="pbd-sval">3px</b>
        </label>
      </div>
      <div style="display:flex;gap:5px;">
        <button class="mini-btn" id="pbd-undo">↶ ОТМЕНА</button>
        <button class="mini-btn red" id="pbd-clr">ОЧИСТИТЬ</button>
        <button class="mini-btn" id="pbd-x">✕</button>
      </div>`;
    screenContent.insertBefore(drawBarEl, desktopCanvas);

    drawBgCvs = document.createElement("canvas");
    drawBgCvs.className = "pb-bg-cvs";
    desktopCanvas.insertBefore(drawBgCvs, desktopCanvas.firstChild);

    drawEraRing = document.createElement("div");
    drawEraRing.id = "pb-era-ring";
    desktopCanvas.appendChild(drawEraRing);

    const colsWrap = drawBarEl.querySelector("#pbd-cols");
    const picker = drawBarEl.querySelector("#pbd-pick");
    DRAW_SWATCHES.forEach(c => {
      const b = document.createElement("button");
      b.className = "pb-sw" + (c === drawColor ? " on" : "");
      b.style.background = c === "theme" ? "var(--g)" : c;
      b.onclick = () => { drawColor = c; drawTool = "pen"; if (c !== "theme") picker.value = c; syncDrawUi(); };
      colsWrap.appendChild(b);
    });
    picker.oninput = e => { drawColor = e.target.value; drawTool = "pen"; syncDrawUi(); };

    function syncDrawUi() {
      const isE = drawTool === "eraser";
      drawBarEl.querySelector("#pbd-pen").classList.toggle("on", !isE);
      drawBarEl.querySelector("#pbd-era").classList.toggle("on", isE);
      desktopCanvas.classList.toggle("pb-era-mode", drawOn && isE);
      if (!isE) drawEraRing.style.display = "none";
      colsWrap.querySelectorAll(".pb-sw").forEach((el, i) => el.classList.toggle("on", DRAW_SWATCHES[i] === drawColor && !isE));
      const sz = isE ? eraSz : penSz;
      drawBarEl.querySelector("#pbd-sz").value = String(sz);
      drawBarEl.querySelector("#pbd-sval").textContent = sz + "px";
    }

    const pushAfterDraw = () => {
      if (typeof save === "function") save();
      if (viewingTargetId !== myId && isGmEditingTarget) sendLiveGmCommandNow();
      else if (viewingTargetId === myId) scheduleOwnPush(true);
    };

    topDrawBtn.onclick = e => { e.stopPropagation(); setDrawMode(); };
    drawBarEl.querySelector("#pbd-pen").onclick = () => { drawTool = "pen"; syncDrawUi(); };
    drawBarEl.querySelector("#pbd-era").onclick = () => { drawTool = "eraser"; syncDrawUi(); };
    drawBarEl.querySelector("#pbd-sz").oninput = e => {
      const val = Number(e.target.value) || 3;
      if (drawTool === "eraser") {
        eraSz = val;
        drawEraRing.style.width = drawEraRing.style.height = (eraSz * 2) + "px";
      } else {
        penSz = val;
      }
      drawBarEl.querySelector("#pbd-sval").textContent = val + "px";
    };
    drawBarEl.querySelector("#pbd-undo").onclick = () => {
      if (Array.isArray(st.drawings) && st.drawings.length) {
        const popped = st.drawings.pop();
        redrawSingleLayer(popped ? popped.m : null);
        pushAfterDraw();
      }
    };
    drawBarEl.querySelector("#pbd-clr").onclick = () => {
      st.drawings = [];
      redrawAllStrokes();
      pushAfterDraw();
    };
    drawBarEl.querySelector("#pbd-x").onclick = () => setDrawMode(false);

    const getCanvasCoords = (e, useCachedRect) => {
      const r = (useCachedRect && cachedCanvasRect) ? cachedCanvasRect : desktopCanvas.getBoundingClientRect();
      return [Math.round(e.clientX - r.left), Math.round(e.clientY - r.top)];
    };

    // Инкрементальная отрисовка нового сегмента кисти за 1 операцию canvas (без перерисовки всего экрана)
    function drawIncrementalSegment(ctx, col, size, p1, p2) {
      if (!ctx) return;
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle = col;
      ctx.lineWidth = size;
      ctx.lineCap = ctx.lineJoin = "round";
      if (!p2 || (p1[0] === p2[0] && p1[1] === p2[1])) {
        ctx.beginPath();
        ctx.arc(p1[0], p1[1], size / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(p1[0], p1[1]);
        ctx.lineTo(p2[0], p2[1]);
        ctx.stroke();
      }
      ctx.restore();
    }

    desktopCanvas.addEventListener("pointerdown", e => {
      if (!drawOn) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      isDrawingStrokeNow = true;
      drawPointerId = e.pointerId;
      cachedCanvasRect = desktopCanvas.getBoundingClientRect();
      activeDrawThemeColor = getComputedStyle(document.documentElement).getPropertyValue("--g").trim() || "#39ff5a";

      try { desktopCanvas.setPointerCapture(e.pointerId); } catch (err) {}

      const [x, y] = getCanvasCoords(e, true);
      if (!Array.isArray(st.drawings)) st.drawings = [];

      if (drawTool === "eraser") {
        eraseAtPoint(x, y);
      } else {
        targetDrawMod = topModAt(x, y);
        const modId = targetDrawMod ? targetDrawMod.id : null;
        const pt = targetDrawMod
          ? [Math.max(0, Math.min(targetDrawMod.w, x - targetDrawMod.x)), Math.max(0, Math.min(targetDrawMod.h, y - targetDrawMod.y))]
          : [x, y];

        curStroke = { c: drawColor, s: penSz, m: modId, pts: [pt] };
        st.drawings.push(curStroke);

        // Кэшируем 2D-контекст целевого холста на время всего штриха
        if (modId) {
          const mCvs = ensureModuleCanvas(modId, targetDrawMod);
          activeDrawCtx = mCvs ? mCvs.getContext("2d") : null;
        } else {
          activeDrawCtx = drawBgCvs ? drawBgCvs.getContext("2d") : null;
        }

        const strokeCol = (!curStroke.c || curStroke.c === "theme") ? activeDrawThemeColor : curStroke.c;
        drawIncrementalSegment(activeDrawCtx, strokeCol, curStroke.s, pt, null);
      }
    }, { passive: false });

    let pendingMoveEvent = null;
    function processScheduledPointerMove() {
      drawRafId = null;
      const e = pendingMoveEvent;
      pendingMoveEvent = null;
      if (!e || !drawOn) return;

      const [x, y] = getCanvasCoords(e, isDrawingStrokeNow);
      if (drawTool === "eraser" && drawEraRing) {
        drawEraRing.style.display = "block";
        drawEraRing.style.width = drawEraRing.style.height = (eraSz * 2) + "px";
        drawEraRing.style.transform = `translate3d(${x - eraSz}px, ${y - eraSz}px, 0)`;
      }

      if (!isDrawingStrokeNow || (drawPointerId !== null && e.pointerId !== drawPointerId)) return;

      if (drawTool === "eraser") {
        eraseAtPoint(x, y);
      } else if (curStroke) {
        const pt = targetDrawMod
          ? [Math.max(0, Math.min(targetDrawMod.w, x - targetDrawMod.x)), Math.max(0, Math.min(targetDrawMod.h, y - targetDrawMod.y))]
          : [x, y];
        const prevPt = curStroke.pts[curStroke.pts.length - 1];
        if (!prevPt || Math.hypot(pt[0] - prevPt[0], pt[1] - prevPt[1]) >= 2) {
          curStroke.pts.push(pt);
          const strokeCol = (!curStroke.c || curStroke.c === "theme") ? activeDrawThemeColor : curStroke.c;
          drawIncrementalSegment(activeDrawCtx, strokeCol, curStroke.s, prevPt, pt);
        }
      }
    }

    desktopCanvas.addEventListener("pointermove", e => {
      if (!drawOn) return;
      pendingMoveEvent = e;
      if (!drawRafId) {
        drawRafId = requestAnimationFrame(processScheduledPointerMove);
      }
    }, { passive: true });

    const finishActiveStroke = (e) => {
      if (!isDrawingStrokeNow || (drawPointerId !== null && e.pointerId !== drawPointerId)) return;
      if (drawRafId) {
        cancelAnimationFrame(drawRafId);
        drawRafId = null;
      }
      if (pendingMoveEvent) processScheduledPointerMove();

      try { desktopCanvas.releasePointerCapture(e.pointerId); } catch (err) {}
      isDrawingStrokeNow = false;
      drawPointerId = null;
      curStroke = null;
      targetDrawMod = null;
      activeDrawCtx = null;
      cachedCanvasRect = null;
      pushAfterDraw();
      flushDeferredGmPacket();
    };

    desktopCanvas.addEventListener("pointerup", finishActiveStroke);
    desktopCanvas.addEventListener("pointercancel", finishActiveStroke);

    try {
      const raw = safeGet("localStorage", STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        let savedDrawings = [];
        if (Array.isArray(parsed.profiles)) {
          const act = parsed.profiles.find(p => p.id === parsed.activeProfId) || parsed.profiles[0];
          if (act && act.data && Array.isArray(act.data.drawings)) savedDrawings = act.data.drawings;
        } else if (Array.isArray(parsed.drawings)) {
          savedDrawings = parsed.drawings;
        }
        const vIds = new Set((st.modules || []).map(m => m.id));
        st.drawings = sanitizeStrokes(savedDrawings).filter(s => !s.m || vIds.has(s.m));
      }
    } catch (e) {}
    redrawAllStrokes();
  }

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

  function renderKickedPlayerScreen(requestStatusText, requestPending, rejectedNote) {
    if (!dataModal) return;
    dataModal.innerHTML = "";

    const targetRoom = inviteData && inviteData.room ? inviteData.room : "---";

    const mdl = document.createElement("div");
    mdl.className = "mdl";
    mdl.style.maxWidth = "450px";

    const hdr = document.createElement("div");
    hdr.className = "mdl-hdr";
    const titleSpan = document.createElement("span");
    titleSpan.style.color = "var(--amb)";
    titleSpan.textContent = `[ DATA // КИК ИЗ КОМНАТЫ ${targetRoom} ]`;
    const closeBtn = document.createElement("button");
    closeBtn.className = "mini-btn";
    closeBtn.textContent = "✕";
    closeBtn.onclick = closeDataModal;
    hdr.append(titleSpan, closeBtn);

    const info = document.createElement("div");
    info.style.cssText = "padding:8px;border:1px solid var(--amb);background:var(--bg);color:var(--amb);font-size:.84rem;";
    info.textContent = rejectedNote || `ГМ исключил вас из комнаты [${targetRoom}]. Вы можете отправить запрос на повторное вступление — доступ откроется только после ручного одобрения ГМ-а.`;

    mdl.append(hdr, info);

    if (inviteData && inviteData.cfg && inviteData.room) {
      const formBox = document.createElement("div");
      formBox.style.cssText = "display:grid;gap:7px;";

      const nameLbl = document.createElement("small");
      nameLbl.style.opacity = ".85";
      nameLbl.textContent = "ПОЗЫВНОЙ ДЛЯ ЗАПРОСА:";

      const nameInp = document.createElement("input");
      nameInp.type = "text";
      nameInp.maxLength = 28;
      nameInp.value = myName;
      nameInp.disabled = !!requestPending;

      const reqBtn = document.createElement("button");
      reqBtn.className = "amb";
      reqBtn.style.width = "100%";
      reqBtn.disabled = !!requestPending;
      reqBtn.textContent = requestPending
        ? (requestStatusText || "[ ⏳ ЗАПРОС ОТПРАВЛЕН — ОЖИДАНИЕ ОДОБРЕНИЯ ГМ... ]")
        : `[ 📨 ЗАПРОСИТЬ ВСТУПЛЕНИЕ В ${targetRoom} ]`;

      reqBtn.onclick = async () => {
        reqBtn.disabled = true;
        nameInp.disabled = true;
        reqBtn.textContent = "[ ⏳ ОТПРАВКА ЗАПРОСА... ]";
        try {
          const fb = await loadFirebaseSDK();
          fbRef = fb;
          fbApp = getOrCreateFirebaseApp(fb, inviteData.cfg);
          db = fb.getDatabase(fbApp);
          const room = inviteData.room;

          const banSnap = await fb.get(fb.ref(db, `rooms/${room}/banned/${myId}`));
          if (banSnap.exists()) {
            isKicked = false;
            isBanned = true;
            setRoomRestriction(room, "ban");
            renderLockedPlayerModal(`Вы занесены в список ЗАБАНЕННЫХ комнаты [${room}]. Повторное вступление невозможно.`, true);
            return;
          }

          myName = cleanText(nameInp.value, 28) || myName;
          safeSet("localStorage", "pb_name", myName);

          await fb.set(fb.ref(db, `rooms/${room}/kicked/${myId}`), {
            name: myName,
            requestedAt: Date.now(),
            requestPending: true,
            rejected: false
          });

          reqBtn.textContent = "[ ⏳ ЗАПРОС ОТПРАВЛЕН — ОЖИДАНИЕ ОДОБРЕНИЯ ГМ... ]";
          watchKickedPlayerApproval();
        } catch (err) {
          reqBtn.disabled = false;
          nameInp.disabled = false;
          reqBtn.textContent = `[ 📨 ЗАПРОСИТЬ ВСТУПЛЕНИЕ В ${targetRoom} ]`;
          alert("Ошибка отправки запроса: " + err.message);
        }
      };

      formBox.append(nameLbl, nameInp, reqBtn);
      mdl.appendChild(formBox);
    }

    dataModal.appendChild(mdl);
  }

  function renderPlayerJoinForm(approvedBanner, customErrorMsg) {
    if (!dataModal) return;
    const roomLabel = inviteData && inviteData.room ? inviteData.room : "";
    const showPwdField = !!(inviteData && inviteData.hasPwd);

    dataModal.innerHTML = `
      <div class="mdl" style="max-width:440px;">
        <div class="mdl-hdr">
          <span>[ DATA // РАДИОКАНАЛ ${roomLabel} ]</span>
          <button class="mini-btn" id="pb-net-close">✕</button>
        </div>
        <div id="net-login" style="display:grid;gap:8px;">
          ${approvedBanner ? '<div style="padding:6px;border:1px solid var(--g);background:var(--box);font-size:.8rem;">✓ ГМ одобрил ваш запрос! Нажмите кнопку ниже, чтобы войти в эфир.</div>' : ''}
          <div id="net-join-err" style="display:${customErrorMsg ? "block" : "none"};padding:6px;border:1px solid var(--red);background:var(--bg);color:var(--red);font-size:.8rem;"></div>
          <small style="opacity:.8;">ПОЗЫВНОЙ ОПЕРАТИВНИКА:</small>
          <input type="text" id="net-name" maxlength="28" placeholder="Ваш позывной...">
          <div id="net-pwd-row" style="display:${showPwdField ? "grid" : "none"};gap:4px;">
            <small style="color:var(--amb);opacity:.9;">🔒 ПАРОЛЬ КОМНАТЫ (ЗАДАН ГМ-ОМ):</small>
            <input type="password" id="net-room-pwd" maxlength="48" placeholder="Введите пароль доступа...">
          </div>
          <button id="net-join-btn" style="width:100%;">[ ▶ ПОДКЛЮЧИТЬСЯ К КОМНАТЕ ]</button>
        </div>
        <div id="net-active" style="display:none;gap:8px;">
          <div style="font-size:.82rem;opacity:.9;">● ЧАСТОТА: <b id="pb-room-badge"></b> <span id="pb-player-cap-badge" style="opacity:.8;"></span></div>
          <small style="opacity:.75;">УЧАСТНИКИ (НАЖМИТЕ ДЛЯ СТРИМА ЛИСТА):</small>
          <div id="net-users-list" style="display:grid;gap:5px;max-height:220px;overflow-y:auto;"></div>
        </div>
      </div>
    `;
    const nameInp = dataModal.querySelector("#net-name");
    if (nameInp) nameInp.value = myName;
    const errBox = dataModal.querySelector("#net-join-err");
    if (errBox && customErrorMsg) errBox.textContent = String(customErrorMsg);

    const pwdInp = dataModal.querySelector("#net-room-pwd");
    if (pwdInp) {
      pwdInp.onkeydown = (e) => {
        if (e.key === "Enter") {
          const btn = document.getElementById("net-join-btn");
          if (btn) btn.click();
        }
      };
    }

    const btnClose = document.getElementById("pb-net-close");
    if (btnClose) btnClose.onclick = closeDataModal;
    setupAuthHandlers();
  }

  function renderGmRoomChips() {
    const wrap = document.getElementById("pb-gm-saved-rooms");
    if (!wrap) return;
    wrap.innerHTML = "";
    const rooms = getGmSavedRooms();
    if (!rooms.length) return;

    const lbl = document.createElement("small");
    lbl.style.cssText = "opacity:.7;width:100%;";
    lbl.textContent = "БЫСТРЫЙ ВЫБОР / СОЗДАННЫЕ КОМНАТЫ:";
    wrap.appendChild(lbl);

    rooms.forEach(r => {
      const chip = document.createElement("span");
      chip.className = "pb-room-chip";
      const txt = document.createElement("span");
      txt.textContent = r;
      txt.onclick = () => {
        const roomInp = document.getElementById("net-room");
        if (roomInp) roomInp.value = r;
      };
      const del = document.createElement("b");
      del.style.color = "var(--red)";
      del.textContent = "×";
      del.title = "Убрать из списка";
      del.onclick = (e) => {
        e.stopPropagation();
        removeGmSavedRoom(r);
        renderGmRoomChips();
      };
      chip.append(txt, del);
      wrap.appendChild(chip);
    });
  }

  function buildOnlineUI() {
    crtScreen = document.getElementById("crtScreen");
    screenContent = document.getElementById("screenContent");
    desktopCanvas = document.getElementById("desktopCanvas");
    if (!crtScreen || !screenContent || !desktopCanvas) return;

    dataModal = document.createElement("div");
    dataModal.id = "pb-net-data-modal";
    dataModal.onclick = (e) => { if (e.target === dataModal) closeDataModal(); };

    if (isBanned) {
      renderLockedPlayerModal(`Вы занесены в список ЗАБАНЕННЫХ комнаты [${activeInviteRoom || "---"}]. Доступ закрыт.`, true);
    } else if (isKicked) {
      renderKickedPlayerScreen(null, false, null);
    } else if (isPlayerInvite) {
      if (!inviteData || !inviteData.cfg || !inviteData.room) {
        renderLockedPlayerModal("Ссылка-приглашение повреждена или устарела. Запросите у ГМ-а новую ссылку.", true);
      } else {
        renderPlayerJoinForm(false, null);
      }
    } else {
      const savedConfig = safeGet("localStorage", "pb_gm_firebase_cfg") || "";
      const savedRooms = getGmSavedRooms();
      const defaultRoom = savedRooms[0] || "VAULT13";
      const savedMaxPlayers = normalizeMaxPlayers(safeGet("localStorage", "pb_gm_max_players"));
      dataModal.innerHTML = `
        <div class="mdl" style="max-width:540px;">
          <div class="mdl-hdr">
            <span style="color:var(--amb);">[ DATA // УПРАВЛЕНИЕ КОМНАТАМИ ГМ-А ]</span>
            <button class="mini-btn" id="pb-net-close">✕</button>
          </div>
          <div id="net-login" style="display:grid;gap:7px;">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
              <div>
                <small style="opacity:.8;">ИМЯ ГМ-А:</small>
                <input type="text" id="net-name" maxlength="28">
              </div>
              <div>
                <small style="opacity:.8;">КОД НОВОЙ / ВЫБРАННОЙ КОМНАТЫ:</small>
                <input type="text" id="net-room" maxlength="24" value="${defaultRoom}">
              </div>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
              <div>
                <small style="opacity:.8;">ЛИМИТ ИГРОКОВ (0 = БЕЗ ЛИМИТА):</small>
                <input type="number" id="net-max-players" min="0" max="50" value="${savedMaxPlayers}" placeholder="0">
              </div>
              <div>
                <small style="opacity:.8;">ПАРОЛЬ КОМНАТЫ (НЕОБЯЗАТЕЛЬНО):</small>
                <input type="text" id="net-room-pass" maxlength="48" placeholder="Оставьте пустым без пароля">
              </div>
            </div>
            <div id="pb-gm-saved-rooms" style="display:flex;flex-wrap:wrap;gap:4px;"></div>
            <small style="opacity:.8;">КЛЮЧ GOOGLE FIREBASE (firebaseConfig):</small>
            <textarea id="net-gm-cfg" style="min-height:70px;font-size:.76rem;" placeholder="Вставьте firebaseConfig = { ... }"></textarea>
            <button id="net-host-btn" class="amb" style="width:100%;">[ ▶ ЗАПУСТИТЬ / ВОЙТИ В КОМНАТУ ]</button>
          </div>
          <div id="net-active" style="display:none;gap:8px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;background:var(--box);border:1px solid var(--gd);padding:5px 7px;">
              <span style="font-size:.82rem;">● КАНАЛ: <b id="pb-room-badge" style="color:var(--amb);"></b> <span id="pb-gm-lock-badge" style="font-size:.75rem;opacity:.85;"></span></span>
              <div style="display:flex;gap:4px;flex-wrap:wrap;">
                <button id="net-copy-invite" class="mini-btn">[ 🔗 ССЫЛКА ИГРОКАМ ]</button>
                <button id="net-switch-room-btn" class="mini-btn amb" title="Создать новую комнату или переключиться на другую">[ 🔄 СМЕНИТЬ / НОВАЯ КОМНАТА ]</button>
              </div>
            </div>

            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;background:var(--panel);border:1px solid var(--gd);padding:4px 7px;font-size:.78rem;">
              <span>👥 ИГРОКОВ В КОМНАТЕ: <b id="pb-players-counter">0</b></span>
              <label style="display:inline-flex;align-items:center;gap:5px;">
                <span>ЛИМИТ ИГРОКОВ (0=∞):</span>
                <input type="number" id="net-live-max-players" min="0" max="50" style="width:58px;padding:2px 5px;font-size:.78rem;">
              </label>
            </div>

            <small style="opacity:.8;">АКТИВНЫЕ УЧАСТНИКИ (НАЖМИТЕ ДЛЯ СТРИМА / ПРАВКИ):</small>
            <div id="net-users-list" style="display:grid;gap:5px;max-height:150px;overflow-y:auto;"></div>

            <div id="net-kicked-section" style="display:none;gap:4px;border-top:1px dashed var(--amb);padding-top:6px;">
              <small style="color:var(--amb);opacity:.9;">⚠️ КИКНУТЫЕ В КОМНАТЕ [<span id="pb-kicked-room-lbl"></span>] И ЗАПРОСЫ:</small>
              <div id="net-kicked-list" style="display:grid;gap:4px;max-height:105px;overflow-y:auto;"></div>
            </div>

            <div id="net-banned-section" style="display:none;gap:4px;border-top:1px dashed var(--red);padding-top:6px;">
              <small style="color:var(--red);opacity:.9;">🚫 ЗАБАНЕННЫЕ В КОМНАТЕ [<span id="pb-banned-room-lbl"></span>]:</small>
              <div id="net-banned-list" style="display:grid;gap:4px;max-height:105px;overflow-y:auto;"></div>
            </div>
          </div>
        </div>
      `;
      const cfgTa = dataModal.querySelector("#net-gm-cfg");
      if (cfgTa) cfgTa.value = savedConfig;
      const nameInp = dataModal.querySelector("#net-name");
      if (nameInp) nameInp.value = myName;
    }

    streamHud = document.createElement("div");
    streamHud.id = "pb-net-hud";
    streamHud.innerHTML = `
      <span id="pb-stream-title">📺 СТРИМ: <b id="pb-stream-target-name">---</b></span>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        <button id="net-gm-edit-btn" class="amb" style="display:none;">[ ✏️ РЕДАКТИРОВАТЬ ]</button>
        <button id="pb-stream-list-btn">[ 👥 СПИСОК ]</button>
        <button id="pb-stream-exit-btn">[ ✕ МОЙ ЛИСТ ]</button>
      </div>
    `;

    crtScreen.appendChild(dataModal);
    screenContent.insertBefore(streamHud, desktopCanvas);

    if (!isPlayerInvite && !isKicked && !isBanned) {
      renderGmRoomChips();
    }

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

  function setCfgUiState(enabled) {
    const nextState = !!enabled;
    cfgOpen = nextState;
    document.body.classList.toggle("cfg-mode", nextState);
    const btnCfg = document.getElementById("btnCfg");
    if (btnCfg) btnCfg.classList.toggle("active", nextState);
  }

  function setScreenReadonlyState(isReadonly) {
    if (screenContent) screenContent.classList.toggle("pb-stream-readonly-screen", !!isReadonly);
    if (desktopCanvas) desktopCanvas.classList.toggle("pb-stream-readonly", !!isReadonly);
    if (isReadonly) setCfgUiState(false);
  }

  function getCachedSanitizedTagArchive() {
    const rawJson = JSON.stringify(tagArchive || []);
    if (rawJson !== cachedTagArchiveJson) {
      cachedTagArchiveJson = rawJson;
      cachedTagArchiveSanitized = sanitizeArchive(tagArchive);
    }
    return cachedTagArchiveSanitized;
  }

  function buildEphemeralPacket() {
    const curProf = profiles.find(p => p.id === activeProfId);
    const cleanSt = sanitizeState(st);
    const vIds = new Set(cleanSt.modules.map(m => m.id));
    cleanSt.drawings = sanitizeStrokes(st.drawings).filter(s => !s.m || vIds.has(s.m));
    return {
      st: cleanSt,
      activeProfName: cleanText(curProf ? curProf.name : "Профиль", 40),
      tagArchive: getCachedSanitizedTagArchive()
    };
  }

  function renderIncomingPacket(pkt, readonlyMode, saveToOwnDisk) {
    if (!pkt || typeof pkt !== "object" || !pkt.st || typeof pkt.st !== "object") return;

    if (!readonlyMode && viewingTargetId === myId && isLocalUserBusyOnOwnSheet()) {
      deferredIncomingGmPacket = pkt;
      return;
    }

    isSilentRender = true;
    const savedScrollLeft = screenContent ? screenContent.scrollLeft : 0;
    const savedScrollTop = screenContent ? screenContent.scrollTop : 0;

    try {
      const incomingDraw = sanitizeStrokes(pkt.st.drawings);
      st = sanitizeState(pkt.st);
      const vIds = new Set((st.modules || []).map(m => m.id));
      st.drawings = incomingDraw.filter(s => !s.m || vIds.has(s.m));

      if (Array.isArray(pkt.tagArchive)) {
        tagArchive = sanitizeArchive(pkt.tagArchive);
        cachedTagArchiveJson = JSON.stringify(tagArchive);
        cachedTagArchiveSanitized = tagArchive;
      }

      if (readonlyMode) {
        setCfgUiState(false);
      } else {
        setCfgUiState(document.body.classList.contains("cfg-mode"));
      }

      const badge = document.getElementById("activeProfBadge");
      if (badge && pkt.activeProfName) badge.textContent = cleanText(pkt.activeProfName, 40).toUpperCase();

      applyTheme();
      applyCase();
      applyUiScale();
      syncLockUi();
      renderModules();
      redrawAllStrokes();

      if (screenContent) {
        screenContent.scrollLeft = savedScrollLeft;
        screenContent.scrollTop = savedScrollTop;
      }

      setScreenReadonlyState(!!readonlyMode);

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
    } catch (e) {}
    isSilentRender = false;
  }

  function highlightActiveRosterRow() {
    const listEl = document.getElementById("net-users-list");
    if (!listEl) return;
    listEl.querySelectorAll(".pb-net-row").forEach(row => {
      row.classList.toggle("active", row.dataset.uid === viewingTargetId);
    });
  }

  // 5. Подписка и отписка от потока конкретного игрока
  function switchToPlayerSheet(targetUid) {
    if (!fbRef || !db || !currentRoom || !targetUid || targetUid === myId) return;

    closeAllNativeModals();
    setDrawMode(false);
    if (viewingTargetId === myId) {
      ownSnapshotBeforeStream = {
        rawStorage: safeGet("localStorage", STORAGE_KEY),
        ownCfgOpen: document.body.classList.contains("cfg-mode"),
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
    highlightActiveRosterRow();
    setScreenReadonlyState(true);
    closeDataModal();

    const targetName = targetNamesMap[targetUid] || "Игрок";
    updateStreamHud(targetName);

    const targetRef = fbRef.ref(db, `rooms/${currentRoom}/players/${targetUid}`);
    activeTargetUnsub = fbRef.onValue(targetRef, (snap) => {
      if (viewingTargetId !== targetUid) return;
      const data = snap.val();
      if (!data || typeof data !== "object" || !data.name) {
        switchToOwnSheet();
        openDataModal();
        return;
      }

      const safeTargetName = cleanText(data.name, 28) || targetName;
      targetNamesMap[targetUid] = safeTargetName;
      updateStreamHud(safeTargetName);

      if (isGmEditingTarget && Date.now() < ignoreIncomingTargetUntil) return;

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
    setDrawMode(false);
    if (viewingTargetId === myId) {
      closeDataModal();
      return;
    }

    isGmEditingTarget = false;
    viewingTargetId = myId;
    lastRenderedPacketHash = "";
    lastSentGmCmdHash = "";
    highlightActiveRosterRow();
    streamHud.classList.remove("open", "gm-editing");
    setScreenReadonlyState(false);

    if (ownSnapshotBeforeStream) {
      const snap = ownSnapshotBeforeStream;
      ownSnapshotBeforeStream = null;
      setCfgUiState(!!snap.ownCfgOpen);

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

  function updateStreamHud(targetName) {
    streamHud.classList.add("open");
    streamHud.classList.toggle("gm-editing", isGmEditingTarget);

    const titleEl = document.getElementById("pb-stream-title");
    const editBtn = document.getElementById("net-gm-edit-btn");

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
  }

  // 6. Передача изменений ГМ-а в реальном времени
  function sendLiveGmCommandNow() {
    if (myRole !== "gm" || !isGmEditingTarget || viewingTargetId === myId || !fbRef || !db || isSilentRender) return;
    const targetUid = viewingTargetId;
    if (!targetNamesMap[targetUid]) return;

    const pkt = buildEphemeralPacket();
    const hash = JSON.stringify(pkt);
    if (hash === lastSentGmCmdHash) return;

    lastSentGmCmdHash = hash;
    lastRenderedPacketHash = hash;
    ignoreIncomingTargetUntil = Date.now() + 900;

    fbRef.update(fbRef.ref(db, `rooms/${currentRoom}/players/${targetUid}`), {
      livePacket: pkt,
      gmCommand: {
        packet: pkt,
        gmSignedBy: gmSecret,
        ts: Date.now()
      }
    });
  }

  function scheduleLiveGmCommand(immediate) {
    if (myRole !== "gm" || !isGmEditingTarget || viewingTargetId === myId || isSilentRender) return;
    clearTimeout(gmSendTimer);
    if (immediate) sendLiveGmCommandNow();
    else gmSendTimer = setTimeout(sendLiveGmCommandNow, 60);
  }

  // 7. Перехват родных функций Пип-Бака
  let hooksInstalled = false;
  function hookNativeEngine() {
    if (hooksInstalled) return;
    hooksInstalled = true;

    const origSave = window.save;
    window.save = function () {
      if (isSilentRender || isDrawingStrokeNow) return;
      if (viewingTargetId !== myId) {
        if (isGmEditingTarget) sendLiveGmCommandNow();
        return;
      }
      if (typeof origSave === "function") origSave.apply(this, arguments);
      pushOwnPacketNow(false);
    };

    const origPersistAll = window.persistAll;
    window.persistAll = function () {
      if (isSilentRender || isDrawingStrokeNow) return;
      if (viewingTargetId !== myId) {
        if (isGmEditingTarget) sendLiveGmCommandNow();
        return;
      }
      if (typeof origPersistAll === "function") origPersistAll.apply(this, arguments);
      const curSlot = profiles.find(p => p.id === activeProfId);
      if (curSlot) {
        curSlot.data.drawings = sanitizeStrokes(st.drawings);
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProfId, profiles, tagArchive })); } catch (e) {}
      }
      pushOwnPacketNow(false);
    };

    const origRenderModules = window.renderModules;
    if (typeof origRenderModules === "function") {
      window.renderModules = function () {
        if (isDrawingStrokeNow) return;
        const res = origRenderModules.apply(this, arguments);
        redrawAllStrokes();
        return res;
      };
    }

    const origApplyTheme = window.applyTheme;
    if (typeof origApplyTheme === "function") {
      window.applyTheme = function () {
        const res = origApplyTheme.apply(this, arguments);
        if (!isDrawingStrokeNow) redrawAllStrokes();
        return res;
      };
    }

    const origExpand = window.expandCanvasToFit;
    if (typeof origExpand === "function") {
      window.expandCanvasToFit = function () {
        const res = origExpand.apply(this, arguments);
        if (!isDrawingStrokeNow) redrawAllStrokes();
        return res;
      };
    }

    const origDeleteModule = window.deleteModule;
    if (typeof origDeleteModule === "function") {
      window.deleteModule = function () {
        const res = origDeleteModule.apply(this, arguments);
        if (Array.isArray(st.drawings)) {
          const vIds = new Set((st.modules || []).map(m => m.id));
          st.drawings = st.drawings.filter(s => !s.m || vIds.has(s.m));
        }
        redrawAllStrokes();
        return res;
      };
    }

    document.addEventListener("pointerdown", (e) => {
      if (!drawOn && e.target && e.target.closest("#desktopCanvas")) {
        isLocalPointerActive = true;
      }
    }, true);

    const handlePointerFinish = () => {
      if (isLocalPointerActive) {
        isLocalPointerActive = false;
        setTimeout(flushDeferredGmPacket, 60);
      }
      if (isSilentRender || isDrawingStrokeNow || drawOn) return;
      if (viewingTargetId !== myId && isGmEditingTarget) scheduleLiveGmCommand(true);
      else if (viewingTargetId === myId) scheduleOwnPush(false);
    };

    document.addEventListener("pointerup", handlePointerFinish, true);
    document.addEventListener("pointercancel", handlePointerFinish, true);
    document.addEventListener("focusout", () => {
      setTimeout(flushDeferredGmPacket, 60);
    }, true);

    document.addEventListener("input", () => {
      if (isSilentRender || isDrawingStrokeNow) return;
      if (viewingTargetId !== myId && isGmEditingTarget) scheduleLiveGmCommand(false);
      else if (viewingTargetId === myId) scheduleOwnPush(false);
    }, true);

    document.addEventListener("change", () => {
      if (isSilentRender || isDrawingStrokeNow) return;
      if (viewingTargetId !== myId && isGmEditingTarget) scheduleLiveGmCommand(true);
      else if (viewingTargetId === myId) scheduleOwnPush(false);
      setTimeout(flushDeferredGmPacket, 60);
    }, true);

    const guardReadonlyAction = (fnName) => {
      const orig = window[fnName];
      if (typeof orig !== "function") return;
      window[fnName] = function () {
        if (viewingTargetId !== myId && !(myRole === "gm" && isGmEditingTarget)) return;
        const res = orig.apply(this, arguments);
        if (viewingTargetId !== myId && isGmEditingTarget) sendLiveGmCommandNow();
        else if (viewingTargetId === myId) pushOwnPacketNow(false);
        if (fnName === "closeEd" || fnName === "closeAddMdl" || fnName === "closeTagArchive" || fnName === "closeArtPick" || fnName === "closeJson") {
          setTimeout(flushDeferredGmPacket, 50);
        }
        return res;
      };
    };

    [
      "cycleTheme", "cycleCase", "togLk", "doReset",
      "openJson", "closeJson", "openTagArchive", "closeTagArchive",
      "openArtPick", "closeArtPick", "openEd", "closeEd",
      "toggleCfg", "openAddMdl", "closeAddMdl", "createModule", "deleteModule", "setUiScale"
    ].forEach(guardReadonlyAction);
  }

  // 8. Привязка аппаратных кнопок корпуса (DATA, POWER, CFG)
  function bindNativeButtons() {
    buildOnlineUI();
    initDrawSystem();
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
        if (drawOn) setDrawMode(false);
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

    if (isPlayerInvite && (isKicked || isBanned) && inviteData && inviteData.cfg && inviteData.room) {
      watchKickedPlayerApproval();
    } else if (isPlayerInvite && !isKicked && !isBanned) {
      setTimeout(openDataModal, 150);
    }

    setupAuthHandlers();
  }

  async function watchKickedPlayerApproval() {
    if (typeof unsubMyRestriction === "function") {
      try { unsubMyRestriction(); } catch (e) {}
      unsubMyRestriction = null;
    }
    try {
      const fb = await loadFirebaseSDK();
      fbRef = fb;
      fbApp = getOrCreateFirebaseApp(fb, inviteData.cfg);
      db = fb.getDatabase(fbApp);
      const room = inviteData.room;

      const banSnap = await fb.get(fb.ref(db, `rooms/${room}/banned/${myId}`));
      if (banSnap.exists()) {
        isKicked = false;
        isBanned = true;
        setRoomRestriction(room, "ban");
        renderLockedPlayerModal(`Вы занесены в список ЗАБАНЕННЫХ комнаты [${room}]. Вступление невозможно.`, true);
        return;
      }

      const kickRef = fb.ref(db, `rooms/${room}/kicked/${myId}`);
      unsubMyRestriction = fb.onValue(kickRef, async (snap) => {
        if (snap.exists()) {
          const val = snap.val() || {};
          if (val.rejected) {
            renderKickedPlayerScreen(null, false, `ГМ отклонил ваш запрос в комнату [${room}]. Вы можете подать запрос повторно позже.`);
          } else if (val.requestPending) {
            renderKickedPlayerScreen("[ ⏳ ЗАПРОС ОТПРАВЛЕН — ОЖИДАНИЕ ОДОБРЕНИЯ ГМ... ]", true, null);
          } else {
            renderKickedPlayerScreen(null, false, null);
          }
        } else {
          const bCheck = await fb.get(fb.ref(db, `rooms/${room}/banned/${myId}`));
          if (bCheck.exists()) {
            isKicked = false;
            isBanned = true;
            setRoomRestriction(room, "ban");
            renderLockedPlayerModal(`ГМ перенёс вас в список ЗАБАНЕННЫХ комнаты [${room}]. Доступ закрыт.`, true);
            openDataModal();
            return;
          }

          if (isKicked) {
            isKicked = false;
            setRoomRestriction(room, null);
            if (typeof unsubMyRestriction === "function") {
              try { unsubMyRestriction(); } catch (e) {}
              unsubMyRestriction = null;
            }
            renderPlayerJoinForm(true, null);
            openDataModal();
          }
        }
      });
    } catch (e) {}
  }

  // 9. Подключение к Google Firebase
  let cachedFbSdk = null;
  async function loadFirebaseSDK() {
    if (cachedFbSdk) return cachedFbSdk;
    const host = ["https://www", "gstatic", "com"].join(".");
    const path = ["", "firebasejs", "10.8.0", ""].join("/");
    const { initializeApp, getApps, getApp } = await import(host + path + "firebase-app.js");
    const { getDatabase, ref, set, get, onValue, update, remove, onDisconnect } = await import(host + path + "firebase-database.js");
    cachedFbSdk = { initializeApp, getApps, getApp, getDatabase, ref, set, get, onValue, update, remove, onDisconnect };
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

  function switchGmToRoomSelector() {
    if (myRole !== "gm") return;
    switchToOwnSheet();
    if (fbRef && db && currentRoom && myId) {
      try { fbRef.remove(fbRef.ref(db, `rooms/${currentRoom}/players/${myId}`)); } catch (e) {}
    }
    cleanupSessionResources();
    currentRoom = null;

    const kSec = document.getElementById("net-kicked-section");
    const kList = document.getElementById("net-kicked-list");
    const bSec = document.getElementById("net-banned-section");
    const bList = document.getElementById("net-banned-list");
    if (kSec) kSec.style.display = "none";
    if (kList) kList.innerHTML = "";
    if (bSec) bSec.style.display = "none";
    if (bList) bList.innerHTML = "";

    const hostBtn = document.getElementById("net-host-btn");
    if (hostBtn) hostBtn.disabled = false;
    const loginBox = document.getElementById("net-login");
    const activeBox = document.getElementById("net-active");
    if (loginBox) loginBox.style.display = "grid";
    if (activeBox) activeBox.style.display = "none";
    renderGmRoomChips();
  }

  function setupAuthHandlers() {
    if (isKicked || isBanned) return;

    if (isPlayerInvite) {
      const joinBtn = document.getElementById("net-join-btn");
      if (!joinBtn) return;
      joinBtn.onclick = async () => {
        if (isSyncStarted) return;
        const errBox = document.getElementById("net-join-err");
        if (errBox) errBox.style.display = "none";
        joinBtn.disabled = true;

        try {
          const fb = await loadFirebaseSDK();
          fbRef = fb;
          myName = cleanText(document.getElementById("net-name").value, 28) || myName;
          safeSet("localStorage", "pb_name", myName);
          currentRoom = inviteData.room;
          fbApp = getOrCreateFirebaseApp(fb, inviteData.cfg);
          db = fb.getDatabase(fbApp);

          const metaSnap = await fb.get(fb.ref(db, `rooms/${currentRoom}/meta`));
          if (!metaSnap.exists()) {
            joinBtn.disabled = false;
            renderLockedPlayerModal(`Комната [${currentRoom}] ещё не запущена ГМ-ом или уже закрыта.`, true);
            return;
          }
          const metaVal = metaSnap.val() || {};

          const requiredHash = typeof metaVal.passwordHash === "string" ? metaVal.passwordHash : "";
          if (requiredHash) {
            const pwdRow = document.getElementById("net-pwd-row");
            const pwdInp = document.getElementById("net-room-pwd");
            if (pwdRow && pwdRow.style.display === "none") {
              pwdRow.style.display = "grid";
              joinBtn.disabled = false;
              if (errBox) {
                errBox.textContent = "Эта комната защищена паролем. Введите пароль от ГМ-а.";
                errBox.style.display = "block";
              }
              if (pwdInp) pwdInp.focus();
              return;
            }
            const enteredPwd = pwdInp ? pwdInp.value : "";
            if (!enteredPwd.trim()) {
              joinBtn.disabled = false;
              if (errBox) {
                errBox.textContent = "Введите пароль комнаты!";
                errBox.style.display = "block";
              }
              if (pwdInp) pwdInp.focus();
              return;
            }
            const enteredHash = await hashRoomPassword(currentRoom, enteredPwd);
            if (enteredHash !== requiredHash) {
              joinBtn.disabled = false;
              if (errBox) {
                errBox.textContent = "Неверный пароль комнаты!";
                errBox.style.display = "block";
              }
              if (pwdInp) { pwdInp.value = ""; pwdInp.focus(); }
              return;
            }
          }

          const banSnap = await fb.get(fb.ref(db, `rooms/${currentRoom}/banned/${myId}`));
          if (banSnap.exists()) {
            joinBtn.disabled = false;
            isBanned = true;
            setRoomRestriction(currentRoom, "ban");
            renderLockedPlayerModal(`Вы занесены в список ЗАБАНЕННЫХ комнаты [${currentRoom}]. Доступ закрыт.`, true);
            return;
          }

          const kickSnap = await fb.get(fb.ref(db, `rooms/${currentRoom}/kicked/${myId}`));
          if (kickSnap.exists()) {
            joinBtn.disabled = false;
            isKicked = true;
            setRoomRestriction(currentRoom, "kick");
            const kVal = kickSnap.val() || {};
            renderKickedPlayerScreen(
              kVal.requestPending ? "[ ⏳ ЗАПРОС ОТПРАВЛЕН — ОЖИДАНИЕ ОДОБРЕНИЯ ГМ... ]" : null,
              !!kVal.requestPending,
              kVal.rejected ? `ГМ отклонил ваш запрос в комнату [${currentRoom}]. Вы можете отправить запрос повторно.` : null
            );
            watchKickedPlayerApproval();
            return;
          }

          const maxPlayers = normalizeMaxPlayers(metaVal.maxPlayers);
          if (maxPlayers > 0) {
            const playersSnap = await fb.get(fb.ref(db, `rooms/${currentRoom}/players`));
            const existingPlayers = playersSnap.val() || {};
            const activePlayerIds = Object.entries(existingPlayers)
              .filter(([uid, p]) => uid !== myId && p && p.name && p.role !== "gm")
              .map(([uid]) => uid);

            if (activePlayerIds.length >= maxPlayers) {
              joinBtn.disabled = false;
              if (errBox) {
                errBox.textContent = `Комната [${currentRoom}] заполнена (${activePlayerIds.length}/${maxPlayers} игроков). Обратитесь к ГМ-у.`;
                errBox.style.display = "block";
              }
              return;
            }
          }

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
        try { parsedCfg = parseFirebaseConfig(rawCfg); }
        catch (e) { return alert("Ошибка в ключе Firebase: " + e.message); }

        const maxPlayersInp = document.getElementById("net-max-players");
        const passInp = document.getElementById("net-room-pass");
        const maxPlayers = normalizeMaxPlayers(maxPlayersInp ? maxPlayersInp.value : 0);
        const rawPass = passInp ? passInp.value.trim() : "";

        hostBtn.disabled = true;
        try {
          const fb = await loadFirebaseSDK();
          fbRef = fb;
          fbApp = getOrCreateFirebaseApp(fb, parsedCfg);
          db = fb.getDatabase(fbApp);

          const metaRef = fb.ref(db, `rooms/${room}/meta`);
          const existingMeta = await fb.get(metaRef);
          if (existingMeta.exists() && existingMeta.val().gmSecret !== gmSecret) {
            hostBtn.disabled = false;
            return alert(`Комната [${room}] уже занята другим ГМ-ом или создана со старым ключом! Введите другой код комнаты.`);
          }

          activeGmCfg = parsedCfg;
          safeSet("localStorage", "pb_gm_firebase_cfg", rawCfg);
          safeSet("localStorage", "pb_gm_max_players", String(maxPlayers));
          myName = cleanText(document.getElementById("net-name").value, 28) || myName;
          safeSet("localStorage", "pb_name", myName);
          currentRoom = room;
          currentRoomMaxPlayers = maxPlayers;
          currentRoomHasPassword = !!rawPass;
          addGmSavedRoom(currentRoom);

          const passwordHash = rawPass ? await hashRoomPassword(currentRoom, rawPass) : "";

          await fb.set(metaRef, {
            gmId: myId,
            gmSecret: gmSecret,
            maxPlayers: maxPlayers,
            passwordHash: passwordHash,
            hasPassword: !!passwordHash,
            createdAt: Date.now()
          });

          const copyBtn = document.getElementById("net-copy-invite");
          if (copyBtn) {
            copyBtn.onclick = () => {
              const encoded = encodePayloadUtf8({
                cfg: activeGmCfg,
                room: currentRoom,
                hasPwd: currentRoomHasPassword
              });
              const inviteUrl = `${window.location.origin}${window.location.pathname}?invite=${encoded}`;
              try {
                navigator.clipboard.writeText(inviteUrl);
                alert(`Ссылка для комнаты [${currentRoom}] скопирована!${currentRoomHasPassword ? " Не забудьте сообщить игрокам пароль." : ""}`);
              } catch (e) {
                prompt("Скопируйте ссылку для игроков вручную:", inviteUrl);
              }
            };
          }

          const switchRoomBtn = document.getElementById("net-switch-room-btn");
          if (switchRoomBtn) switchRoomBtn.onclick = () => switchGmToRoomSelector();

          const liveMaxInp = document.getElementById("net-live-max-players");
          if (liveMaxInp) {
            liveMaxInp.value = String(maxPlayers);
            liveMaxInp.onchange = async () => {
              const nextCap = normalizeMaxPlayers(liveMaxInp.value);
              liveMaxInp.value = String(nextCap);
              currentRoomMaxPlayers = nextCap;
              safeSet("localStorage", "pb_gm_max_players", String(nextCap));
              if (fbRef && db && currentRoom) {
                await fbRef.update(fbRef.ref(db, `rooms/${currentRoom}/meta`), { maxPlayers: nextCap });
              }
            };
          }

          document.getElementById("pb-room-badge").textContent = currentRoom;
          const lockBadge = document.getElementById("pb-gm-lock-badge");
          if (lockBadge) lockBadge.textContent = currentRoomHasPassword ? "🔒 С ПАРОЛЕМ" : "🔓 БЕЗ ПАРОЛЯ";

          const kRoomLbl = document.getElementById("pb-kicked-room-lbl");
          const bRoomLbl = document.getElementById("pb-banned-room-lbl");
          if (kRoomLbl) kRoomLbl.textContent = currentRoom;
          if (bRoomLbl) bRoomLbl.textContent = currentRoom;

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

  // 10. Событийная трансляция своего листа
  let lastOwnPushedHash = "";

  function pushOwnPacketNow(force) {
    if (!fbRef || !db || !currentRoom || isKicked || isBanned) return;
    if (viewingTargetId !== myId || isDrawingStrokeNow) return;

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
    if (viewingTargetId !== myId || isSilentRender || isDrawingStrokeNow) return;
    clearTimeout(ownPushTimer);
    if (force) pushOwnPacketNow(true);
    else ownPushTimer = setTimeout(() => pushOwnPacketNow(false), 60);
  }

  // 11. КИК, БАН, ОДОБРЕНИЕ ЗАПРОСА И РАЗБАН ДЛЯ КОНКРЕТНОЙ КОМНАТЫ
  async function kickPlayer(targetUid, targetName) {
    if (myRole !== "gm" || !fbRef || !db || !currentRoom || targetUid === myId) return;
    const safeName = cleanText(targetName, 28) || "Участник";
    const roomAtAction = currentRoom;
    if (!confirm(`Кикнуть участника "${safeName}" из комнаты [${roomAtAction}]? Он попадёт в список кикнутых этой комнаты и сможет отправить запрос на повторное вступление.`)) return;

    await fbRef.set(fbRef.ref(db, `rooms/${roomAtAction}/kicked/${targetUid}`), {
      name: safeName,
      kickedAt: Date.now(),
      requestPending: false,
      rejected: false,
      gmSignedBy: gmSecret
    });

    await fbRef.update(fbRef.ref(db, `rooms/${roomAtAction}/players/${targetUid}`), {
      restrictionByGm: { type: "kick", room: roomAtAction, gmSignedBy: gmSecret }
    });

    setTimeout(() => {
      if (fbRef && db && roomAtAction) {
        fbRef.remove(fbRef.ref(db, `rooms/${roomAtAction}/players/${targetUid}`));
      }
    }, 800);

    if (viewingTargetId === targetUid) {
      switchToOwnSheet();
      openDataModal();
    }
  }

  async function banPlayer(targetUid, targetName) {
    if (myRole !== "gm" || !fbRef || !db || !currentRoom || targetUid === myId) return;
    const safeName = cleanText(targetName, 28) || "Участник";
    const roomAtAction = currentRoom;
    if (!confirm(`ЗАБАНИТЬ участника "${safeName}" в комнате [${roomAtAction}]? Он не сможет даже запрашивать вступление в эту комнату, пока вы не снимете бан.`)) return;

    await fbRef.remove(fbRef.ref(db, `rooms/${roomAtAction}/kicked/${targetUid}`));
    await fbRef.set(fbRef.ref(db, `rooms/${roomAtAction}/banned/${targetUid}`), {
      name: safeName,
      bannedAt: Date.now(),
      gmSignedBy: gmSecret
    });

    await fbRef.update(fbRef.ref(db, `rooms/${roomAtAction}/players/${targetUid}`), {
      restrictionByGm: { type: "ban", room: roomAtAction, gmSignedBy: gmSecret }
    });

    setTimeout(() => {
      if (fbRef && db && roomAtAction) {
        fbRef.remove(fbRef.ref(db, `rooms/${roomAtAction}/players/${targetUid}`));
      }
    }, 800);

    if (viewingTargetId === targetUid) {
      switchToOwnSheet();
      openDataModal();
    }
  }

  async function approveKickedRequest(targetUid) {
    if (myRole !== "gm" || !fbRef || !db || !currentRoom) return;
    await fbRef.remove(fbRef.ref(db, `rooms/${currentRoom}/kicked/${targetUid}`));
  }

  async function rejectKickedRequest(targetUid) {
    if (myRole !== "gm" || !fbRef || !db || !currentRoom) return;
    await fbRef.update(fbRef.ref(db, `rooms/${currentRoom}/kicked/${targetUid}`), {
      requestPending: false,
      rejected: true
    });
  }

  async function unbanPlayer(targetUid) {
    if (myRole !== "gm" || !fbRef || !db || !currentRoom) return;
    await fbRef.remove(fbRef.ref(db, `rooms/${currentRoom}/banned/${targetUid}`));
  }

  // 12. Главный цикл комнаты
  function startSync(fb) {
    cleanupSessionResources();
    isSyncStarted = true;
    pushOwnPacketNow(true);

    const activeRoomCode = currentRoom;
    const myRef = fb.ref(db, `rooms/${activeRoomCode}/players/${myId}`);
    const roomRef = fb.ref(db, `rooms/${activeRoomCode}/players`);
    const kickedRef = fb.ref(db, `rooms/${activeRoomCode}/kicked`);
    const bannedRef = fb.ref(db, `rooms/${activeRoomCode}/banned`);
    let verifiedGmSecret = null;

    try { fb.onDisconnect(myRef).remove(); } catch (e) {}

    unsubRoomMeta = fb.onValue(fb.ref(db, `rooms/${activeRoomCode}/meta`), (snap) => {
      if (currentRoom !== activeRoomCode) return;
      if (snap.exists()) {
        const meta = snap.val() || {};
        verifiedGmSecret = meta.gmSecret;
        currentRoomMaxPlayers = normalizeMaxPlayers(meta.maxPlayers);
        const liveMaxInp = document.getElementById("net-live-max-players");
        if (liveMaxInp && document.activeElement !== liveMaxInp) {
          liveMaxInp.value = String(currentRoomMaxPlayers);
        }
      } else if (isPlayerInvite && !isKicked && !isBanned) {
        cleanupSessionResources();
        switchToOwnSheet();
        renderLockedPlayerModal(`Комната [${activeRoomCode}] закрыта ГМ-ом или связь с сервером потеряна.`, true);
        openDataModal();
      }
    });

    if (myRole === "gm") {
      unsubRoomKicked = fb.onValue(kickedRef, (snap) => {
        if (currentRoom !== activeRoomCode) return;
        const sec = document.getElementById("net-kicked-section");
        const kList = document.getElementById("net-kicked-list");
        if (!sec || !kList) return;
        const kickedObj = snap.val() || {};
        const entries = Object.entries(kickedObj);
        kList.innerHTML = "";

        if (!entries.length) {
          sec.style.display = "none";
          return;
        }

        sec.style.display = "grid";
        entries.forEach(([kUid, kData]) => {
          const kName = cleanText(kData && kData.name, 28) || "Игрок";
          const hasReq = !!(kData && kData.requestPending);

          const row = document.createElement("div");
          row.className = "pb-kicked-row";

          const span = document.createElement("span");
          span.textContent = hasReq ? `📨 ЗАПРОС: ${kName}` : `⚠️ КИК: ${kName}`;

          const btns = document.createElement("div");
          btns.style.cssText = "display:flex;gap:3px;flex-shrink:0;";

          const btnApprove = document.createElement("button");
          btnApprove.className = "mini-btn";
          btnApprove.textContent = hasReq ? "✓ ПРИНЯТЬ" : "✓ РАЗРЕШИТЬ ВХОД";
          btnApprove.title = "Разрешить игроку войти в эту комнату по его желанию";
          btnApprove.onclick = () => approveKickedRequest(kUid);
          btns.appendChild(btnApprove);

          if (hasReq) {
            const btnRej = document.createElement("button");
            btnRej.className = "mini-btn amb";
            btnRej.textContent = "✕ ОТКЛ";
            btnRej.title = "Отклонить запрос";
            btnRej.onclick = () => rejectKickedRequest(kUid);
            btns.appendChild(btnRej);
          }

          const btnBan = document.createElement("button");
          btnBan.className = "mini-btn red";
          btnBan.textContent = "🚫 БАН";
          btnBan.title = "Перенести в перманентный бан этой комнаты";
          btnBan.onclick = () => banPlayer(kUid, kName);
          btns.appendChild(btnBan);

          row.append(span, btns);
          kList.appendChild(row);
        });
      });

      unsubRoomBanned = fb.onValue(bannedRef, (snap) => {
        if (currentRoom !== activeRoomCode) return;
        const sec = document.getElementById("net-banned-section");
        const bList = document.getElementById("net-banned-list");
        if (!sec || !bList) return;
        const bannedObj = snap.val() || {};
        const entries = Object.entries(bannedObj);
        bList.innerHTML = "";

        if (!entries.length) {
          sec.style.display = "none";
          return;
        }

        sec.style.display = "grid";
        entries.forEach(([bUid, bData]) => {
          const bName = cleanText(bData && bData.name, 28) || "Игрок";
          const row = document.createElement("div");
          row.className = "pb-banned-row";

          const span = document.createElement("span");
          span.textContent = `🚫 БАН: ${bName}`;

          const btnUnban = document.createElement("button");
          btnUnban.className = "mini-btn";
          btnUnban.textContent = "СНЯТЬ БАН";
          btnUnban.onclick = () => unbanPlayer(bUid);

          row.append(span, btnUnban);
          bList.appendChild(row);
        });
      });
    }

    unsubRoomPlayers = fb.onValue(roomRef, (snapshot) => {
      if (isKicked || isBanned || currentRoom !== activeRoomCode) return;
      const allPlayers = snapshot.val() || {};
      const listEl = document.getElementById("net-users-list");
      if (!listEl) return;

      const seenUids = new Set();
      const validEntries = [];
      Object.entries(allPlayers).forEach(([uid, data]) => {
        if (!uid || seenUids.has(uid)) return;
        if (!data || typeof data !== "object" || typeof data.name !== "string" || !data.name.trim()) return;
        seenUids.add(uid);
        validEntries.push([uid, data]);
      });

      const nonGmCount = validEntries.filter(([, d]) => d.role !== "gm").length;

      const gmCounter = document.getElementById("pb-players-counter");
      if (gmCounter) {
        gmCounter.textContent = currentRoomMaxPlayers > 0
          ? `${nonGmCount} / ${currentRoomMaxPlayers}`
          : `${nonGmCount} / ∞`;
      }
      const playerCapBadge = document.getElementById("pb-player-cap-badge");
      if (playerCapBadge) {
        playerCapBadge.textContent = currentRoomMaxPlayers > 0
          ? `(ИГРОКОВ: ${nonGmCount}/${currentRoomMaxPlayers})`
          : `(ИГРОКОВ: ${nonGmCount})`;
      }

      const nextNamesMap = {};

      validEntries.forEach(([uid, data]) => {
        const safePlayerName = cleanText(data.name, 28) || "Участник";
        nextNamesMap[uid] = safePlayerName;

        if (uid === myId && verifiedGmSecret && data.restrictionByGm && data.restrictionByGm.gmSignedBy === verifiedGmSecret) {
          const rType = data.restrictionByGm.type;
          fb.remove(myRef);
          cleanupSessionResources();
          switchToOwnSheet();

          if (rType === "ban") {
            isBanned = true;
            setRoomRestriction(activeRoomCode, "ban");
            renderLockedPlayerModal(`ГМ заблокировал вас (БАН) в комнате [${activeRoomCode}]. Доступ закрыт.`, true);
            openDataModal();
          } else {
            isKicked = true;
            setRoomRestriction(activeRoomCode, "kick");
            renderKickedPlayerScreen(null, false, null);
            openDataModal();
            watchKickedPlayerApproval();
          }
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
      });

      targetNamesMap = nextNamesMap;

      const rosterSignature = validEntries
        .map(([uid, data]) => `${uid}:${cleanText(data.name, 28)}:${data.role || ""}`)
        .join("|");

      if (rosterSignature === lastRenderedRosterSignature && listEl.children.length === validEntries.length) {
        highlightActiveRosterRow();
        return;
      }
      lastRenderedRosterSignature = rosterSignature;

      const frag = document.createDocumentFragment();
      validEntries.forEach(([uid, data]) => {
        const safePlayerName = nextNamesMap[uid];
        const row = document.createElement("div");
        row.dataset.uid = uid;
        row.className = "pb-net-row" + (viewingTargetId === uid ? " active" : "");

        const label = document.createElement("span");
        const roleTag = data.role === "gm" ? "[ГМ]" : "[ИГРОК]";
        const selfTag = uid === myId ? " (ВЫ)" : "";
        label.textContent = `${uid === myId ? "★" : "📺"} ${safePlayerName}${selfTag} ${roleTag}`;
        row.appendChild(label);

        if (myRole === "gm" && uid !== myId) {
          const actionGroup = document.createElement("div");
          actionGroup.style.cssText = "display:flex;gap:3px;flex-shrink:0;";

          const kickBtn = document.createElement("button");
          kickBtn.className = "mini-btn amb";
          kickBtn.textContent = "КИК";
          kickBtn.title = "Выгнать из этой комнаты (сможет запросить возврат)";
          kickBtn.onclick = (e) => {
            e.stopPropagation();
            kickPlayer(uid, safePlayerName);
          };

          const banBtn = document.createElement("button");
          banBtn.className = "mini-btn red";
          banBtn.textContent = "БАН";
          banBtn.title = "Забанить в этой комнате (полный запрет)";
          banBtn.onclick = (e) => {
            e.stopPropagation();
            banPlayer(uid, safePlayerName);
          };

          actionGroup.append(kickBtn, banBtn);
          row.appendChild(actionGroup);
        }

        row.onclick = () => {
          if (uid === myId) switchToOwnSheet();
          else switchToPlayerSheet(uid);
        };

        frag.appendChild(row);
      });

      listEl.replaceChildren(frag);
    });

    const editBtn = document.getElementById("net-gm-edit-btn");

    if (editBtn && myRole === "gm") {
      editBtn.onclick = () => {
        if (viewingTargetId === myId || isGmEditingTarget) return;
        isGmEditingTarget = true;

        setScreenReadonlyState(false);
        setCfgUiState(true);
        renderModules();
        sendLiveGmCommandNow();

        updateStreamHud(targetNamesMap[viewingTargetId] || "Игрок");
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
