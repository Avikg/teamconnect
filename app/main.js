'use strict';
const {
  app, BrowserWindow, ipcMain, desktopCapturer, session, screen, clipboard,
  dialog, shell, Tray, Menu, nativeImage, Notification, safeStorage, powerSaveBlocker,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const WebSocket = require('ws');
const { makeIconPng } = require('./icon');

// ---------------------------------------------------------------------------
// Profile / single instance
// ---------------------------------------------------------------------------
const PROFILE = process.env.RELAYDESK_PROFILE || '';
app.setPath('userData', path.join(app.getPath('appData'), PROFILE ? `RelayDesk-${PROFILE}` : 'RelayDesk'));

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const LOG_PATH = () => path.join(app.getPath('userData'), 'relaydesk.log');
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(LOG_PATH(), line + '\n'); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
// A build can point every install at a public server out of the box, the way
// TeamViewer ships pointing at its own brokers: set "relaydesk.defaultServer"
// in package.json (e.g. "wss://relay.example.com") before `npm run dist`.
let BUILD = {};
try { BUILD = require('../package.json').relaydesk || {}; } catch { /* ignore */ }
const DEFAULT_SERVER = process.env.RELAYDESK_DEFAULT_SERVER || BUILD.defaultServer || '';

const DEFAULTS = {
  id: null,
  name: os.hostname(),
  serverUrl: DEFAULT_SERVER || 'ws://localhost:8787',
  embeddedServer: !DEFAULT_SERVER,
  forceRelay: false,
  embeddedPort: 8787,
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  salt: null,
  unattendedKey: null,
  startWithWindows: false,
  startMinimized: false,
  confirmIncoming: false,
  allowControl: true,
  allowFiles: true,
  allowAudio: true,
  allowClipboard: true,
  contacts: [],
  history: [],
};
let config = { ...DEFAULTS };
const CONFIG_PATH = () => path.join(app.getPath('userData'), 'config.json');

function loadConfig() {
  try { config = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_PATH(), 'utf8')) }; } catch { config = { ...DEFAULTS }; }
  if (process.env.RELAYDESK_ID) config.id = process.env.RELAYDESK_ID;
  if (process.env.RELAYDESK_SERVER) config.serverUrl = process.env.RELAYDESK_SERVER;
  if (process.env.RELAYDESK_NO_EMBEDDED) config.embeddedServer = false;
  if (!config.id) config.id = newId();
  if (!config.salt) config.salt = crypto.randomBytes(16).toString('hex');
  saveConfig();
}
function saveConfig() {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(CONFIG_PATH(), JSON.stringify(config, null, 2));
  } catch (e) { log('config save failed', e.message); }
}
function newId() { return String(crypto.randomInt(100000000, 1000000000)); }

// ---------------------------------------------------------------------------
// Passwords and authentication (challenge / response, password never sent)
// ---------------------------------------------------------------------------
const PW_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function randomPassword(len = 6) {
  let s = '';
  for (let i = 0; i < len; i++) s += PW_ALPHABET[crypto.randomInt(PW_ALPHABET.length)];
  return s;
}
const deriveKey = (password, salt) => crypto.pbkdf2Sync(String(password), String(salt), 100000, 32, 'sha256');

let tempPassword = process.env.RELAYDESK_TEMP_PASSWORD || randomPassword();
let tempKey = null;
function setTempPassword(pw) { tempPassword = pw; tempKey = deriveKey(pw, config.salt); }

const issuedNonces = new Map(); // nonce -> expiry
const failures = new Map(); // peerId -> { count, until }
let globalFailures = [];

function verifyAuth(peerId, nonce, response) {
  const now = Date.now();
  const exp = issuedNonces.get(nonce);
  issuedNonces.delete(nonce);
  if (!exp || exp < now) return { ok: false, reason: 'expired' };

  const f = failures.get(peerId) || { count: 0, until: 0 };
  globalFailures = globalFailures.filter((t) => t > now - 60000);
  if (f.until > now || globalFailures.length >= 20) return { ok: false, reason: 'locked' };

  let resp;
  try { resp = Buffer.from(String(response), 'hex'); } catch { resp = Buffer.alloc(0); }
  const check = (key) => {
    if (!key) return false;
    const expected = crypto.createHmac('sha256', key).update(nonce).digest();
    return resp.length === expected.length && crypto.timingSafeEqual(resp, expected);
  };
  if (check(tempKey)) { failures.delete(peerId); return { ok: true, method: 'temporary' }; }
  if (config.unattendedKey && check(Buffer.from(config.unattendedKey, 'hex'))) {
    failures.delete(peerId);
    return { ok: true, method: 'unattended' };
  }
  f.count += 1;
  if (f.count >= 5) { f.until = now + 60000; f.count = 0; }
  failures.set(peerId, f);
  globalFailures.push(now);
  return { ok: false, reason: 'wrong-password' };
}

// ---------------------------------------------------------------------------
// Signaling client
// ---------------------------------------------------------------------------
let sig = null;
let sigState = 'offline';
let reconnectTimer = null;
let heartbeatTimer = null;
let lastServerMessage = 0;
let reconnectDelay = 1000;
let autoConnectDone = false;
let serverIce = [];       // STUN/TURN handed out by the server
let serverRelay = 'none'; // the server's relay mode
let iceWaiters = [];
const viewerSessions = new Map(); // sessionId -> { win, target, mode, password, label }

function setSigState(s) {
  sigState = s;
  broadcastState();
  updateTray();
}
function sigSend(msg) {
  if (sig && sig.readyState === WebSocket.OPEN) { sig.send(JSON.stringify(msg)); return true; }
  return false;
}
function connectSignal() {
  clearTimeout(reconnectTimer);
  if (sig) { try { sig.removeAllListeners(); sig.terminate(); } catch { /* ignore */ } }
  setSigState('connecting');
  let ws;
  try { ws = new WebSocket(config.serverUrl, { handshakeTimeout: 8000 }); } catch (e) {
    log('bad server url', e.message);
    setSigState('offline');
    reconnectTimer = setTimeout(connectSignal, 5000);
    return;
  }
  sig = ws;
  ws.on('open', () => {
    lastServerMessage = Date.now();
    sigSend({ type: 'register', id: config.id, name: config.name });
  });
  ws.on('message', (raw) => {
    lastServerMessage = Date.now();
    let m; try { m = JSON.parse(raw); } catch { return; }
    handleSignal(m);
  });
  ws.on('pong', () => { lastServerMessage = Date.now(); });
  ws.on('close', () => {
    if (sig !== ws) return;
    setSigState('offline');
    // Back off up to 30 s while the server (or the internet) is unreachable.
    reconnectTimer = setTimeout(connectSignal, reconnectDelay);
    reconnectDelay = Math.min(30000, reconnectDelay * 2);
  });
  ws.on('error', (e) => log('signal error', e.message));

  // NAT routers and proxies silently drop idle connections. Ping every 20 s
  // and reconnect if the server has gone quiet for 50 s.
  clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    if (sig !== ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastServerMessage > 50000) {
      log('signal connection stale, reconnecting');
      try { ws.terminate(); } catch { /* ignore */ }
      return;
    }
    sigSend({ type: 'ping', t: Date.now() });
  }, 20000);
}

// ICE servers for a new session: the user's own list plus fresh relay
// credentials from the server.
function requestIce() {
  return new Promise((resolve) => {
    if (!sigSend({ type: 'ice' })) return resolve(serverIce);
    const timer = setTimeout(() => { iceWaiters = iceWaiters.filter((w) => w !== done); resolve(serverIce); }, 3000);
    const done = (servers) => { clearTimeout(timer); resolve(servers); };
    iceWaiters.push(done);
  });
}
async function sessionIceConfig() {
  const fromServer = await requestIce();
  const own = Array.isArray(config.iceServers) ? config.iceServers : [];
  return { iceServers: [...own, ...fromServer], forceRelay: !!config.forceRelay || process.env.RELAYDESK_FORCE_RELAY === '1' };
}
const hasTurn = (servers) => (servers || []).some((s) => [].concat(s.urls || []).some((u) => /^turns?:/.test(u)));

function handleSignal(m) {
  switch (m.type) {
    case 'registered':
      log('registered as', m.id, 'relay:', m.relay || 'none');
      reconnectDelay = 1000;
      serverIce = Array.isArray(m.iceServers) ? m.iceServers : [];
      serverRelay = m.relay || (hasTurn(serverIce) ? 'turn' : 'none');
      setSigState('online');
      maybeAutoConnect();
      break;
    case 'ice':
      if (Array.isArray(m.iceServers)) serverIce = m.iceServers;
      iceWaiters.splice(0).forEach((w) => w(serverIce));
      break;
    case 'register-failed':
      log('register failed', m.reason);
      if (m.reason === 'id-taken' && !process.env.RELAYDESK_ID) {
        config.id = newId(); saveConfig(); connectSignal();
      }
      break;
    case 'relay':
    case 'relay-error': {
      const sid = m.type === 'relay' ? m.payload && m.payload.sessionId : m.sessionId;
      const vs = sid && viewerSessions.get(sid);
      if (vs && !vs.win.isDestroyed()) vs.win.webContents.send('signal:message', m);
      else if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('signal:message', m);
      break;
    }
    case 'presence':
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('presence', m.online);
      break;
    default:
  }
}

function maybeAutoConnect() {
  const spec = process.env.RELAYDESK_AUTOCONNECT;
  if (!spec || autoConnectDone) return;
  autoConnectDone = true;
  const [target, password, mode = 'control'] = spec.split(':');
  setTimeout(() => openViewerSession({ target, password, mode }), 1500);
}

// ---------------------------------------------------------------------------
// Embedded signaling server
// ---------------------------------------------------------------------------
let embedded = null;
async function startEmbeddedServer() {
  if (!config.embeddedServer || embedded) return;
  try {
    const { startServer } = require('../server/server');
    embedded = await startServer({ port: Number(config.embeddedPort) || 8787, log });
  } catch (e) {
    log('embedded server not started:', e.code || e.message);
  }
}
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Input injection (Windows: PowerShell agent using user32)
// ---------------------------------------------------------------------------
let agent = null;
function ensureAgent() {
  if (process.platform !== 'win32') return null;
  if (agent && agent.exitCode === null) return agent;
  const src = path.join(__dirname, 'input-agent.ps1');
  const dst = path.join(app.getPath('userData'), 'input-agent.ps1');
  try { fs.writeFileSync(dst, fs.readFileSync(src)); } catch (e) { log('agent copy failed', e.message); }
  agent = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', dst], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  agent.stdout.on('data', (d) => { if (String(d).includes('ready')) log('input agent ready'); });
  agent.stderr.on('data', (d) => log('input agent:', String(d).trim()));
  agent.on('exit', (code) => { log('input agent exited', code); agent = null; });
  return agent;
}
function agentCmd(cmd) {
  const a = ensureAgent();
  if (a && a.stdin.writable) a.stdin.write(cmd + '\n');
}

const VK = {
  Backspace: 0x08, Tab: 0x09, Enter: 0x0D, NumpadEnter: 0x0D, ShiftLeft: 0xA0, ShiftRight: 0xA1,
  ControlLeft: 0xA2, ControlRight: 0xA3, AltLeft: 0xA4, AltRight: 0xA5, Pause: 0x13, CapsLock: 0x14,
  Escape: 0x1B, Space: 0x20, PageUp: 0x21, PageDown: 0x22, End: 0x23, Home: 0x24, ArrowLeft: 0x25,
  ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28, PrintScreen: 0x2C, Insert: 0x2D, Delete: 0x2E,
  MetaLeft: 0x5B, MetaRight: 0x5C, ContextMenu: 0x5D, NumpadMultiply: 0x6A, NumpadAdd: 0x6B,
  NumpadSubtract: 0x6D, NumpadDecimal: 0x6E, NumpadDivide: 0x6F, NumLock: 0x90, ScrollLock: 0x91,
  Semicolon: 0xBA, Equal: 0xBB, Comma: 0xBC, Minus: 0xBD, Period: 0xBE, Slash: 0xBF, Backquote: 0xC0,
  BracketLeft: 0xDB, Backslash: 0xDC, BracketRight: 0xDD, Quote: 0xDE, IntlBackslash: 0xE2,
  AudioVolumeMute: 0xAD, AudioVolumeDown: 0xAE, AudioVolumeUp: 0xAF, MediaTrackNext: 0xB0,
  MediaTrackPrevious: 0xB1, MediaStop: 0xB2, MediaPlayPause: 0xB3,
};
for (let i = 0; i < 26; i++) VK['Key' + String.fromCharCode(65 + i)] = 0x41 + i;
for (let i = 0; i < 10; i++) { VK['Digit' + i] = 0x30 + i; VK['Numpad' + i] = 0x60 + i; }
for (let i = 1; i <= 24; i++) VK['F' + i] = 0x6F + i;
const EXTENDED = new Set(['NumpadEnter', 'ControlRight', 'AltRight', 'PageUp', 'PageDown', 'End', 'Home',
  'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Insert', 'Delete', 'MetaLeft', 'MetaRight',
  'ContextMenu', 'NumpadDivide', 'NumLock', 'PrintScreen']);

const pressedKeys = new Set();
function keyEvent(code, up) {
  const vk = VK[code];
  if (!vk) return;
  if (up) pressedKeys.delete(code); else pressedKeys.add(code);
  agentCmd(`k ${vk} ${(EXTENDED.has(code) ? 1 : 0) | (up ? 2 : 0)}`);
}
function releaseAll() {
  for (const code of [...pressedKeys]) keyEvent(code, true);
}
const COMBOS = {
  'ctrl-shift-esc': ['ControlLeft', 'ShiftLeft', 'Escape'],
  'alt-tab': ['AltLeft', 'Tab'],
  'win': ['MetaLeft'],
  'win-d': ['MetaLeft', 'KeyD'],
  'win-r': ['MetaLeft', 'KeyR'],
  'win-e': ['MetaLeft', 'KeyE'],
  'ctrl-esc': ['ControlLeft', 'Escape'],
  'alt-f4': ['AltLeft', 'F4'],
  'printscreen': ['PrintScreen'],
};

function displayRect(displayId) {
  const displays = screen.getAllDisplays();
  const d = displays.find((x) => String(x.id) === String(displayId)) || screen.getPrimaryDisplay();
  return process.platform === 'win32' ? screen.dipToScreenRect(null, d.bounds) : d.bounds;
}
const clamp01 = (v) => Math.min(1, Math.max(0, Number(v) || 0));
const BTN = { 0: [0x02, 0x04], 1: [0x20, 0x40], 2: [0x08, 0x10] };

function handleInput(displayId, ev) {
  if (!config.allowControl || !ev) return;
  const moveTo = () => {
    const r = displayRect(displayId);
    const x = Math.round(r.x + clamp01(ev.x) * (r.width - 1));
    const y = Math.round(r.y + clamp01(ev.y) * (r.height - 1));
    agentCmd(`m ${x} ${y}`);
  };
  switch (ev.t) {
    case 'mm': moveTo(); break;
    case 'md':
    case 'mu': {
      const flags = BTN[ev.b];
      if (!flags) return;
      if (ev.x !== undefined) moveTo();
      agentCmd(`b ${ev.t === 'md' ? flags[0] : flags[1]}`);
      break;
    }
    case 'wh': {
      const dy = Math.max(-2400, Math.min(2400, Math.round(-(Number(ev.dy) || 0) * 1.2)));
      const dx = Math.max(-2400, Math.min(2400, Math.round((Number(ev.dx) || 0) * 1.2)));
      if (dy) agentCmd(`w ${dy}`);
      if (dx) agentCmd(`h ${dx}`);
      break;
    }
    case 'kd': keyEvent(ev.code, false); break;
    case 'ku': keyEvent(ev.code, true); break;
    default:
  }
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------
const readHandles = new Map();
const writeHandles = new Map();
let handleSeq = 1;
const downloadsDir = () => path.join(app.getPath('downloads'), 'RelayDesk');

function uniquePath(dir, name) {
  const safe = path.basename(String(name || 'file')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'file';
  const ext = path.extname(safe);
  const base = safe.slice(0, safe.length - ext.length);
  let p = path.join(dir, safe);
  for (let i = 1; fs.existsSync(p); i++) p = path.join(dir, `${base} (${i})${ext}`);
  return p;
}

// ---------------------------------------------------------------------------
// Windows, tray
// ---------------------------------------------------------------------------
let mainWindow = null;
let tray = null;
let quitting = false;
let appIcon = null;
const PRELOAD = path.join(__dirname, 'preload.js');

function webPrefs() {
  return { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false };
}

function createMainWindow(show) {
  mainWindow = new BrowserWindow({
    width: 1040, height: 700, minWidth: 860, minHeight: 580, show,
    title: 'RelayDesk', backgroundColor: '#0e131a', icon: appIcon, webPreferences: webPrefs(),
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('close', (e) => {
    // Keep running in the tray so the machine stays reachable.
    if (!quitting && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function showMain() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function updateTray() {
  if (!tray) return;
  const idFmt = fmtId(config.id);
  tray.setToolTip(`RelayDesk — ID ${idFmt} (${sigState})`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `ID: ${idFmt}`, enabled: false },
    { label: `Status: ${sigState}`, enabled: false },
    { type: 'separator' },
    { label: 'Open RelayDesk', click: showMain },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
}
const fmtId = (id) => String(id || '').replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3');

function broadcastState() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('state', publicState());
}
function publicState() {
  return {
    id: config.id,
    name: config.name,
    tempPassword,
    sigState,
    hasUnattended: !!config.unattendedKey,
    serverUrl: config.serverUrl,
    embeddedRunning: !!embedded,
    relayAvailable: hasTurn(serverIce) || hasTurn(config.iceServers),
    relayMode: serverRelay,
    forceRelay: !!config.forceRelay,
    defaultServer: DEFAULT_SERVER,
    embeddedPort: config.embeddedPort,
    lan: lanAddresses(),
    version: app.getVersion(),
    platform: process.platform,
    profile: PROFILE,
  };
}

function openViewerSession({ target, password, mode = 'control', label = '' }) {
  target = String(target || '').replace(/\D/g, '');
  if (!/^[1-9]\d{8}$/.test(target)) return { ok: false, error: 'Enter a valid 9-digit partner ID.' };
  if (target === config.id) return { ok: false, error: 'That is this computer\'s own ID.' };
  const sessionId = crypto.randomUUID();
  const win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 640, minHeight: 420,
    title: `${label || fmtId(target)} — RelayDesk`, backgroundColor: '#05070a', icon: appIcon,
    webPreferences: webPrefs(),
  });
  viewerSessions.set(sessionId, { win, target, mode, password, label });
  win.loadFile(path.join(__dirname, 'renderer', 'session.html'), { query: { sid: sessionId } });
  win.on('closed', () => {
    const s = viewerSessions.get(sessionId);
    if (s) sigSend({ type: 'relay', to: s.target, payload: { kind: 'bye', sessionId } });
    viewerSessions.delete(sessionId);
  });
  return { ok: true, sessionId };
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
let pendingCapture = null;
let blocker = null;
let activeSessions = 0;

function registerIpc() {
  ipcMain.handle('app:state', () => publicState());
  ipcMain.handle('config:get', () => {
    const { unattendedKey, salt, ...rest } = config;
    return { ...rest, contacts: config.contacts.map(({ pwEnc, ...c }) => ({ ...c, hasPassword: !!pwEnc })) };
  });
  ipcMain.handle('config:set', (e, patch) => {
    const allowed = ['name', 'serverUrl', 'embeddedServer', 'embeddedPort', 'iceServers', 'forceRelay', 'startWithWindows',
      'startMinimized', 'confirmIncoming', 'allowControl', 'allowFiles', 'allowAudio', 'allowClipboard'];
    const prevServer = config.serverUrl;
    const prevName = config.name;
    for (const k of allowed) if (patch && k in patch) config[k] = patch[k];
    saveConfig();
    if (process.platform === 'win32' || process.platform === 'darwin') {
      app.setLoginItemSettings({ openAtLogin: !!config.startWithWindows, args: ['--hidden'], name: 'RelayDesk' });
    }
    if (config.embeddedServer) startEmbeddedServer();
    else if (embedded) { embedded.close(); embedded = null; }
    if (prevServer !== config.serverUrl || prevName !== config.name) connectSignal();
    broadcastState();
    return true;
  });
  ipcMain.handle('password:regenerate', () => { setTempPassword(randomPassword()); broadcastState(); return tempPassword; });
  ipcMain.handle('unattended:set', (e, pw) => {
    if (pw) {
      if (String(pw).length < 8) return { ok: false, error: 'Use at least 8 characters.' };
      config.unattendedKey = deriveKey(pw, config.salt).toString('hex');
    } else config.unattendedKey = null;
    saveConfig(); broadcastState();
    return { ok: true };
  });

  // Signaling
  ipcMain.on('signal:send', (e, to, payload) => sigSend({ type: 'relay', to: String(to), payload }));
  ipcMain.on('presence:query', (e, ids) => sigSend({ type: 'presence', ids }));
  ipcMain.handle('signal:reconnect', () => { connectSignal(); return true; });

  // Auth
  ipcMain.handle('auth:challenge', () => {
    const nonce = crypto.randomBytes(32).toString('hex');
    issuedNonces.set(nonce, Date.now() + 60000);
    return { nonce, salt: config.salt };
  });
  ipcMain.handle('auth:respond', (e, password, salt, nonce) =>
    crypto.createHmac('sha256', deriveKey(password, salt)).update(String(nonce)).digest('hex'));
  ipcMain.handle('auth:verify', (e, peerId, nonce, response) => verifyAuth(String(peerId), String(nonce), response));

  // Sessions
  ipcMain.handle('session:open', (e, opts) => {
    const o = { ...opts };
    if (o.contactId && !o.password) {
      const c = config.contacts.find((x) => x.id === o.contactId);
      if (c && c.pwEnc && safeStorage.isEncryptionAvailable()) {
        try { o.password = safeStorage.decryptString(Buffer.from(c.pwEnc, 'base64')); } catch { /* ignore */ }
      }
      if (c && !o.label) o.label = c.name;
    }
    return openViewerSession(o);
  });
  ipcMain.handle('ice:get', () => sessionIceConfig());
  ipcMain.handle('session:init', async (e, sid) => {
    const s = viewerSessions.get(sid);
    if (!s) return null;
    const ice = await sessionIceConfig();
    const out = {
      sessionId: sid, target: s.target, mode: s.mode, password: s.password || '', label: s.label,
      myId: config.id, myName: config.name, iceServers: ice.iceServers, forceRelay: ice.forceRelay,
    };
    s.password = null; // hand over once, don't keep it around
    return out;
  });
  ipcMain.handle('session:active', (e, active) => {
    activeSessions = Math.max(0, activeSessions + (active ? 1 : -1));
    if (activeSessions > 0 && blocker === null) blocker = powerSaveBlocker.start('prevent-display-sleep');
    if (activeSessions === 0 && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
    if (!active) releaseAll();
    return true;
  });
  ipcMain.handle('window:fullscreen', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w) w.setFullScreen(!w.isFullScreen());
    return w ? w.isFullScreen() : false;
  });
  ipcMain.handle('window:close', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.close(); });
  ipcMain.handle('window:attention', () => { showMain(); if (mainWindow) mainWindow.flashFrame(true); });
  ipcMain.handle('window:title', (e, title) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.setTitle(title); });
  ipcMain.handle('notify', (e, title, body) => {
    if (Notification.isSupported()) new Notification({ title, body, icon: appIcon }).show();
  });

  // Capture
  ipcMain.handle('displays:list', () => {
    const primary = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d, i) => ({
      id: String(d.id),
      label: d.label || `Display ${i + 1}`,
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
      primary: d.id === primary,
    }));
  });
  ipcMain.handle('capture:prepare', (e, displayId, audio) => {
    pendingCapture = { displayId: String(displayId || ''), audio: !!audio };
    return true;
  });

  // Input
  ipcMain.on('input:event', (e, displayId, ev) => handleInput(displayId, ev));
  ipcMain.on('input:combo', (e, name) => {
    if (!config.allowControl) return;
    if (name === 'lock') { execFile('rundll32.exe', ['user32.dll,LockWorkStation']); return; }
    const keys = COMBOS[name];
    if (!keys) return;
    keys.forEach((k) => keyEvent(k, false));
    [...keys].reverse().forEach((k) => keyEvent(k, true));
  });
  ipcMain.on('input:release-all', () => releaseAll());
  ipcMain.handle('input:warmup', () => { ensureAgent(); return process.platform === 'win32'; });

  // Clipboard
  ipcMain.handle('clipboard:read', () => clipboard.readText());
  ipcMain.handle('clipboard:write', (e, text) => { clipboard.writeText(String(text ?? '')); return true; });

  // Files
  ipcMain.handle('file:pick', async (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(w, { properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return [];
    return r.filePaths.map((p) => {
      let size = 0; try { size = fs.statSync(p).size; } catch { /* ignore */ }
      return { path: p, name: path.basename(p), size };
    });
  });
  ipcMain.handle('file:stat', (e, p) => {
    try { const st = fs.statSync(p); return { path: p, name: path.basename(p), size: st.size, isDir: st.isDirectory() }; } catch { return null; }
  });
  ipcMain.handle('file:open', async (e, p) => {
    const st = await fs.promises.stat(p);
    if (!st.isFile()) throw new Error('Not a file');
    const fh = await fs.promises.open(p, 'r');
    const handle = handleSeq++;
    readHandles.set(handle, { fh, pos: 0 });
    return { handle, name: path.basename(p), size: st.size };
  });
  ipcMain.handle('file:read', async (e, handle, len) => {
    const h = readHandles.get(handle);
    if (!h) return null;
    const buf = Buffer.allocUnsafe(Math.min(Number(len) || 65536, 262144));
    const { bytesRead } = await h.fh.read(buf, 0, buf.length, h.pos);
    if (!bytesRead) return null;
    h.pos += bytesRead;
    return bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
  });
  ipcMain.handle('file:close', async (e, handle) => {
    const h = readHandles.get(handle);
    readHandles.delete(handle);
    if (h) await h.fh.close().catch(() => {});
    return true;
  });
  ipcMain.handle('file:recv-start', (e, meta) => {
    let dir = downloadsDir();
    if (meta && meta.destDir) {
      try { if (fs.statSync(meta.destDir).isDirectory()) dir = meta.destDir; } catch { /* fall back */ }
    }
    fs.mkdirSync(dir, { recursive: true });
    const p = uniquePath(dir, meta && meta.name);
    const stream = fs.createWriteStream(p);
    const handle = handleSeq++;
    writeHandles.set(handle, { stream, path: p });
    return { handle, path: p };
  });
  ipcMain.on('file:recv-chunk', (e, handle, data) => {
    const h = writeHandles.get(handle);
    if (h) h.stream.write(Buffer.from(data));
  });
  ipcMain.handle('file:recv-end', (e, handle, ok) => new Promise((resolve) => {
    const h = writeHandles.get(handle);
    writeHandles.delete(handle);
    if (!h) return resolve(null);
    h.stream.end(() => {
      if (!ok) { fs.unlink(h.path, () => resolve(null)); return; }
      resolve(h.path);
    });
  }));
  ipcMain.handle('fs:list', async (e, dir) => {
    if (!dir) {
      const entries = [];
      const home = os.homedir();
      for (const [n, p] of [['Desktop', 'desktop'], ['Documents', 'documents'], ['Downloads', 'downloads']]) {
        try { entries.push({ name: n, path: app.getPath(p), isDir: true, size: 0, special: true }); } catch { /* ignore */ }
      }
      entries.push({ name: `Home (${path.basename(home)})`, path: home, isDir: true, size: 0, special: true });
      if (process.platform === 'win32') {
        for (const c of 'CDEFGHIJKLMNOPQRSTUVWXYZAB') {
          const root = `${c}:\\`;
          try { await fs.promises.access(root); entries.push({ name: `${c}:`, path: root, isDir: true, size: 0, drive: true }); } catch { /* none */ }
        }
      } else entries.push({ name: '/', path: '/', isDir: true, size: 0, drive: true });
      return { path: '', parent: null, entries };
    }
    const full = path.resolve(String(dir));
    const dirents = (await fs.promises.readdir(full, { withFileTypes: true })).slice(0, 5000);
    const entries = await Promise.all(dirents.map(async (d) => {
      const p = path.join(full, d.name);
      let size = 0; let mtime = 0; let isDir = d.isDirectory();
      try { const st = await fs.promises.stat(p); size = st.size; mtime = st.mtimeMs; isDir = st.isDirectory(); } catch { /* ignore */ }
      return { name: d.name, path: p, isDir, size, mtime };
    }));
    entries.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    const parent = path.dirname(full) === full ? '' : path.dirname(full);
    return { path: full, parent, entries };
  });
  ipcMain.handle('downloads:open', () => { fs.mkdirSync(downloadsDir(), { recursive: true }); return shell.openPath(downloadsDir()); });
  ipcMain.handle('shell:show', (e, p) => { shell.showItemInFolder(String(p)); return true; });

  // System
  ipcMain.handle('sysinfo:get', () => {
    const cpus = os.cpus();
    return {
      hostname: os.hostname(),
      user: (() => { try { return os.userInfo().username; } catch { return ''; } })(),
      os: `${os.type()} ${os.release()} (${os.arch()})`,
      cpu: cpus[0] ? cpus[0].model.trim() : 'unknown',
      cores: cpus.length,
      totalMem: os.totalmem(),
      freeMem: os.freemem(),
      uptime: os.uptime(),
      displays: screen.getAllDisplays().length,
      app: `RelayDesk ${app.getVersion()}`,
    };
  });
  ipcMain.handle('record:save', async (e, data, suggested) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showSaveDialog(w, {
      defaultPath: path.join(app.getPath('videos'), suggested || `RelayDesk-${Date.now()}.webm`),
      filters: [{ name: 'WebM video', extensions: ['webm'] }],
    });
    if (r.canceled || !r.filePath) return null;
    await fs.promises.writeFile(r.filePath, Buffer.from(data));
    return r.filePath;
  });

  // Contacts and history
  ipcMain.handle('contacts:save', (e, c) => {
    const id = String(c.id || '').replace(/\D/g, '');
    if (!/^[1-9]\d{8}$/.test(id)) return { ok: false, error: 'Partner ID must be 9 digits.' };
    const existing = config.contacts.find((x) => x.id === (c.originalId || id));
    const entry = existing || { id };
    entry.id = id;
    entry.name = String(c.name || '').slice(0, 80) || fmtId(id);
    entry.notes = String(c.notes || '').slice(0, 500);
    if (c.password === null) delete entry.pwEnc;
    else if (c.password) {
      if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'Secure storage is not available on this system.' };
      entry.pwEnc = safeStorage.encryptString(String(c.password)).toString('base64');
    }
    if (!existing) config.contacts.push(entry);
    saveConfig();
    return { ok: true };
  });
  ipcMain.handle('contacts:delete', (e, id) => {
    config.contacts = config.contacts.filter((x) => x.id !== id);
    saveConfig();
    return true;
  });
  ipcMain.handle('history:add', (e, entry) => {
    config.history.unshift({ ...entry, at: Date.now() });
    config.history = config.history.slice(0, 300);
    saveConfig();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('history:changed');
    return true;
  });
  ipcMain.handle('history:clear', () => { config.history = []; saveConfig(); return true; });

  ipcMain.on('log', (e, ...args) => {
    log('[renderer]', ...args);
    maybeSnapshot(e.sender, args.join(' '));
  });
}

// Test hook: RELAYDESK_TEST_SNAPSHOT=<png path> captures the viewer window once video plays.
let snapshotTaken = false;
function maybeSnapshot(wc, msg) {
  const out = process.env.RELAYDESK_TEST_SNAPSHOT;
  if (!out || snapshotTaken || !msg.includes('video-playing')) return;
  snapshotTaken = true;
  setTimeout(async () => {
    try {
      const img = await wc.capturePage();
      fs.writeFileSync(out, img.toPNG());
      log('test snapshot saved', out);
    } catch (e) { log('snapshot failed', e.message); }
  }, 4000);
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
// Must match build.appId so Windows notifications and taskbar grouping work
// for the installed app.
if (process.platform === 'win32') app.setAppUserModelId('com.relaydesk.app');

app.whenReady().then(async () => {
  loadConfig();
  setTempPassword(tempPassword);
  Menu.setApplicationMenu(null);
  appIcon = nativeImage.createFromBuffer(makeIconPng(64));

  // Host side: the renderer asks for a specific display via capture:prepare,
  // then calls getDisplayMedia(); we grant exactly that screen (+ system audio).
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const want = pendingCapture || { displayId: '', audio: false };
    pendingCapture = null;
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).then((sources) => {
      const src = sources.find((s) => String(s.display_id) === want.displayId) || sources[0];
      if (!src) return callback(null);
      const grant = { video: src };
      if (want.audio && request.audioRequested && process.platform === 'win32') grant.audio = 'loopback';
      callback(grant);
    }, () => callback(null));
  });

  registerIpc();
  await startEmbeddedServer();

  const hidden = process.argv.includes('--hidden') || config.startMinimized;
  tray = new Tray(nativeImage.createFromBuffer(makeIconPng(32)));
  tray.on('click', showMain);
  updateTray();
  createMainWindow(!hidden);
  connectSignal();
  if (process.platform === 'win32') ensureAgent();
  log('RelayDesk started', { id: config.id, profile: PROFILE, server: config.serverUrl });
});

app.on('second-instance', showMain);
app.on('before-quit', () => {
  quitting = true;
  try { if (agent) agent.stdin.write('q\n'); } catch { /* ignore */ }
});
app.on('window-all-closed', () => { if (!tray) app.quit(); });
