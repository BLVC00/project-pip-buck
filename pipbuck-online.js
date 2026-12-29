(function () {
  // Безопасная работа со Storage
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
