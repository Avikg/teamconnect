'use strict';
/* Viewer window: connects to a partner, shows their screen and sends input. */

const sid = new URLSearchParams(location.search).get('sid');
const video = $('#screen');
const stage = $('#stage');

const S = {
  init: null,
  pc: null,
  ctl: null,
  files: null,
  perms: {},
  hello: null,
  connectedAt: 0,
  viewOnly: false,
  clipSync: false,
  lastClip: null,
  scale: 'fit',
  ended: false,
  pendingCandidates: [],
  recorder: null,
  unread: 0,
  authTimer: null,
  lsReq: 0,
  cwd: '',
  selected: new Set(),
};

function openModal(content) { $('#modal-body').replaceChildren(content); $('#modal').hidden = false; }
function closeModal() { $('#modal').hidden = true; $('#modal-body').replaceChildren(); }

function sendSig(payload) { rd.send('signal:send', S.init.target, { sessionId: sid, ...payload }); }
function sendCtl(msg) { if (S.ctl && S.ctl.readyState === 'open') S.ctl.send(JSON.stringify(msg)); }

// ---------- overlay ----------
function overlay(text, { spinner = true, actions = null } = {}) {
  const card = $('#overlay-card');
  card.replaceChildren(...[
    spinner ? h('div', { class: 'spinner' }) : null,
    h('div', { id: 'overlay-text' }, text),
    actions,
  ].filter(Boolean));
  $('#overlay').hidden = false;
}
const hideOverlay = () => { $('#overlay').hidden = true; };
function showReconnecting() {
  if (S.ended) return;
  overlay('Connection interrupted. Reconnecting…');
  S.reconnecting = true;
}
function hideReconnecting() {
  if (!S.reconnecting) return;
  S.reconnecting = false;
  if (S.init.mode !== 'files') hideOverlay(); else { $('#overlay').hidden = true; }
}

function passwordPrompt(message) {
  const inp = h('input', { class: 'input', type: 'password', placeholder: 'Password', autocomplete: 'off' });
  overlay(message, {
    spinner: false,
    actions: h('form', {
      class: 'pw-form',
      onsubmit: (e) => { e.preventDefault(); S.init.password = inp.value; startConnect(); },
    }, inp,
    h('div', { class: 'row' },
      h('button', { class: 'btn', type: 'button', onclick: () => rd.invoke('window:close') }, 'Cancel'),
      h('button', { class: 'btn primary', type: 'submit' }, 'Log in'))),
  });
  setTimeout(() => inp.focus(), 50);
}

function endSession(text, { closeSoon = false } = {}) {
  if (S.ended) return;
  S.ended = true;
  stopRecording();
  try { S.pc && S.pc.close(); } catch { /* ignore */ }
  if (S.connectedAt) rd.invoke('session:active', false);
  rd.invoke('history:add', {
    direction: 'out', peerId: S.init.target, peerName: (S.hello && S.hello.name) || S.init.label || '',
    mode: S.init.mode, duration: S.connectedAt ? Date.now() - S.connectedAt : 0,
    result: S.connectedAt ? 'ok' : text,
  });
  overlay(text, {
    spinner: false,
    actions: h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => rd.invoke('window:close') }, 'Close'),
      h('button', { class: 'btn primary', onclick: () => location.reload() }, 'Reconnect')),
  });
  $('#st-conn').textContent = 'Disconnected';
  if (closeSoon) setTimeout(() => rd.invoke('window:close'), 1500);
}

// ---------- connection ----------
function startConnect() {
  if (!S.init.password) { passwordPrompt(`Enter the password shown on ${fmtId(S.init.target)}`); return; }
  overlay(`Contacting ${S.init.label || fmtId(S.init.target)}…`);
  sendSig({ kind: 'connect-request', mode: S.init.mode, name: S.init.myName });
  clearTimeout(S.authTimer);
  S.authTimer = setTimeout(() => {
    if (!S.pc) endSession('The partner did not respond. Make sure RelayDesk is running there and both computers use the same server.');
  }, 15000);
}

rd.on('signal:message', async (m) => {
  if (m.type === 'relay-error') {
    clearTimeout(S.authTimer);
    if (!S.connectedAt) endSession(`Partner ${fmtId(S.init.target)} is not online.`);
    return;
  }
  if (m.from !== S.init.target) return;
  const p = m.payload || {};
  switch (p.kind) {
    case 'challenge': {
      clearTimeout(S.authTimer);
      overlay('Checking password…');
      S.hostName = p.hostName;
      const response = await rd.invoke('auth:respond', S.init.password, p.salt, p.nonce);
      S.init.password = null;
      sendSig({ kind: 'auth', response });
      S.authTimer = setTimeout(() => {
        if (!S.pc) endSession('No answer from the partner. They may have declined the connection.');
      }, 45000);
      break;
    }
    case 'auth-result':
      if (!p.ok) {
        clearTimeout(S.authTimer);
        const msg = {
          'wrong-password': 'Wrong password. Try again.',
          locked: 'Too many wrong attempts. Wait a minute and try again.',
          expired: 'The login request expired. Try again.',
          rejected: 'The partner declined the connection.',
          'files-disabled': 'File transfer is turned off on the remote computer.',
        }[p.reason] || `Connection refused (${p.reason}).`;
        if (p.reason === 'wrong-password' || p.reason === 'expired') passwordPrompt(msg);
        else endSession(msg);
        return;
      }
      S.perms = p.perms || {};
      overlay(S.init.mode === 'files' ? 'Opening file transfer…' : 'Setting up secure connection…');
      break;
    case 'signal':
      await onSignal(p);
      break;
    case 'bye':
      endSession('The partner ended the session.');
      break;
    default:
  }
});

function createPc() {
  const pc = new RTCPeerConnection({
    iceServers: S.init.iceServers || [],
    iceTransportPolicy: S.init.forceRelay ? 'relay' : 'all',
  });
  S.pc = pc;
  clearTimeout(S.authTimer);
  pc.onicecandidate = (e) => { if (e.candidate) sendSig({ kind: 'signal', candidate: e.candidate.toJSON() }); };
  pc.ontrack = (e) => {
    if (video.srcObject !== e.streams[0]) video.srcObject = e.streams[0];
    video.play().catch(() => {});
  };
  pc.ondatachannel = (e) => {
    if (e.channel.label === 'ctl') setupCtl(e.channel);
    if (e.channel.label === 'file') setupFiles(e.channel);
  };
  pc.onconnectionstatechange = () => {
    rlog('viewer pc state', pc.connectionState);
    $('#st-conn').textContent = { connected: 'Connected · encrypted', connecting: 'Connecting…', disconnected: 'Reconnecting…', failed: 'Failed' }[pc.connectionState] || pc.connectionState;
    if (pc.connectionState === 'connected' && !S.connectedAt) {
      S.connectedAt = Date.now();
      rd.invoke('session:active', true);
      if (S.init.mode === 'files') { hideOverlay(); openPanel('files'); }
    }
    if (pc.connectionState === 'connected') { clearTimeout(S.failTimer); S.failTimer = null; hideReconnecting(); }
    if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
      // The host renegotiates (ICE restart); give it time before giving up.
      if (S.connectedAt) showReconnecting();
      if (!S.failTimer) {
        S.failTimer = setTimeout(() => {
          if (pc.connectionState === 'connected') return;
          endSession(S.connectedAt
            ? 'The connection was lost and could not be restored.'
            : 'Could not connect to the partner. Their network may need a relay server; ask whoever runs your RelayDesk server to turn on TURN.');
        }, S.connectedAt ? 45000 : 25000);
      }
    }
  };
  return pc;
}

async function onSignal(p) {
  try {
    if (p.sdp) {
      const pc = S.pc || createPc();
      await pc.setRemoteDescription(p.sdp);
      for (const c of S.pendingCandidates) await pc.addIceCandidate(c).catch(() => {});
      S.pendingCandidates = [];
      if (p.sdp.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendSig({ kind: 'signal', sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
      }
    } else if (p.candidate) {
      if (S.pc && S.pc.remoteDescription) await S.pc.addIceCandidate(p.candidate).catch(() => {});
      else S.pendingCandidates.push(p.candidate);
    }
  } catch (err) { rlog('viewer signal error', err.message); }
}

video.addEventListener('playing', () => {
  if (S.init.mode !== 'files') hideOverlay();
  rlog('video-playing', `${video.videoWidth}x${video.videoHeight}`);
  stage.focus();
});
video.addEventListener('resize', () => { if (S.scale === 'actual') applyScale(); });

// ---------- control channel ----------
function setupCtl(dc) {
  S.ctl = dc;
  dc.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    switch (m.t) {
      case 'hello':
        S.hello = m;
        S.perms = m.perms || S.perms;
        $('#peer-title').textContent = m.name || S.init.label || fmtId(S.init.target);
        $('#peer-sub').textContent = `${fmtId(S.init.target)} · ${{ control: 'Remote control', view: 'View only', files: 'File transfer' }[S.init.mode]}`;
        rd.invoke('window:title', `${m.name || fmtId(S.init.target)} — RelayDesk`);
        renderDisplays(m.displays || [], m.current);
        applyPerms();
        break;
      case 'perms':
        S.perms = m.perms || {};
        applyPerms();
        toast(S.perms.control ? 'The partner allowed mouse and keyboard again.' : 'The partner blocked your mouse and keyboard.', S.perms.control ? 'ok' : 'warn');
        break;
      case 'display-changed':
        if (S.hello) renderDisplays(S.hello.displays, m.id);
        break;
      case 'chat':
        addChat('them', m.text);
        break;
      case 'clip':
        if (S.clipSync && typeof m.text === 'string') {
          S.lastClip = m.text;
          rd.invoke('clipboard:write', m.text);
        }
        break;
      case 'ls-result':
        onListing(m);
        break;
      case 'sysinfo-result':
        showSysInfo(m.info);
        break;
      default:
    }
  };
  dc.onclose = () => { if (!S.ended && S.connectedAt) endSession('The connection was closed.'); };
}

function applyPerms() {
  document.body.classList.toggle('no-control', !S.perms.control);
  document.body.classList.toggle('mode-files', S.init.mode === 'files');
  $('#btn-files').hidden = !S.perms.files;
  $('#btn-clip').hidden = !S.perms.clipboard;
}

// ---------- displays & quality ----------
function renderDisplays(list, current) {
  const menu = $('#menu-display');
  menu.replaceChildren(...list.map((d, i) => h('button', {
    class: d.id === current ? 'checked' : '',
    onclick: () => { sendCtl({ t: 'display', id: d.id }); closeMenus(); },
  }, `${i + 1}. ${d.label} — ${d.width}×${d.height}${d.primary ? ' (main)' : ''}`)));
  if (!list.length) menu.append(h('button', { disabled: true }, 'No displays'));
}
$$('#menu-quality [data-quality]').forEach((b) => b.addEventListener('click', () => {
  $$('#menu-quality [data-quality]').forEach((x) => x.classList.toggle('checked', x === b));
  sendCtl({ t: 'quality', preset: b.dataset.quality });
  closeMenus();
}));
$$('#menu-quality [data-scale]').forEach((b) => b.addEventListener('click', () => {
  $$('#menu-quality [data-scale]').forEach((x) => x.classList.toggle('checked', x === b));
  S.scale = b.dataset.scale;
  applyScale();
  closeMenus();
}));
function applyScale() {
  stage.classList.toggle('actual', S.scale === 'actual');
  if (S.scale === 'actual' && video.videoWidth) {
    video.style.width = `${video.videoWidth / devicePixelRatio}px`;
    video.style.height = `${video.videoHeight / devicePixelRatio}px`;
  } else { video.style.width = ''; video.style.height = ''; }
}

// ---------- menus ----------
function closeMenus() { $$('.menu.open').forEach((m) => m.classList.remove('open')); }
$$('[data-menu]').forEach((b) => b.addEventListener('click', (e) => {
  e.stopPropagation();
  const m = document.getElementById(b.dataset.menu);
  const open = m.classList.contains('open');
  closeMenus();
  if (!open) m.classList.add('open');
}));
document.addEventListener('click', (e) => { if (!e.target.closest('.menu')) closeMenus(); });
$$('#menu-keys [data-combo]').forEach((b) => b.addEventListener('click', () => {
  const name = b.dataset.combo;
  if (name === 'lock') sendCtl({ t: 'lock' }); else sendCtl({ t: 'combo', name });
  closeMenus();
  stage.focus();
}));

// ---------- input ----------
const canControl = () => S.perms.control && !S.viewOnly && S.ctl && S.ctl.readyState === 'open';

function contentRect() {
  const r = video.getBoundingClientRect();
  const vw = video.videoWidth; const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const scale = Math.min(r.width / vw, r.height / vh);
  const w = vw * scale; const hh = vh * scale;
  return { x: r.left + (r.width - w) / 2, y: r.top + (r.height - hh) / 2, w, h: hh };
}
function norm(e) {
  const r = contentRect();
  if (!r) return null;
  const x = (e.clientX - r.x) / r.w; const y = (e.clientY - r.y) / r.h;
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)), inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
}

let pendingMove = null;
let moveScheduled = false;
video.addEventListener('mousemove', (e) => {
  if (!canControl()) return;
  const p = norm(e);
  if (!p || !p.inside) return;
  pendingMove = p;
  if (!moveScheduled) {
    moveScheduled = true;
    requestAnimationFrame(() => {
      moveScheduled = false;
      if (pendingMove) sendCtl({ t: 'mm', x: +pendingMove.x.toFixed(5), y: +pendingMove.y.toFixed(5) });
      pendingMove = null;
    });
  }
});
const heldButtons = new Set();
video.addEventListener('mousedown', (e) => {
  stage.focus();
  if (!canControl()) return;
  const p = norm(e);
  if (!p || !p.inside) return;
  e.preventDefault();
  heldButtons.add(e.button);
  sendCtl({ t: 'md', b: e.button, x: p.x, y: p.y });
});
window.addEventListener('mouseup', (e) => {
  if (!heldButtons.has(e.button)) return;
  heldButtons.delete(e.button);
  if (!canControl()) return;
  const p = norm(e) || {};
  sendCtl({ t: 'mu', b: e.button, x: p.x, y: p.y });
});
video.addEventListener('contextmenu', (e) => e.preventDefault());
video.addEventListener('wheel', (e) => {
  if (!canControl()) return;
  e.preventDefault();
  const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
  sendCtl({ t: 'wh', dx: e.deltaX * k, dy: e.deltaY * k });
}, { passive: false });

const heldKeys = new Set();
function keyTarget() {
  // Only capture keys while the remote screen has focus and no dialog is open.
  return document.activeElement === stage && $('#modal').hidden;
}
window.addEventListener('keydown', (e) => {
  if (e.code === 'F11' && !e.ctrlKey && !e.altKey) { e.preventDefault(); toggleFull(); return; }
  if (!keyTarget(e) || !canControl()) return;
  e.preventDefault();
  heldKeys.add(e.code);
  sendCtl({ t: 'kd', code: e.code });
}, true);
window.addEventListener('keyup', (e) => {
  if (!heldKeys.has(e.code)) return;
  heldKeys.delete(e.code);
  e.preventDefault();
  sendCtl({ t: 'ku', code: e.code });
}, true);
function releaseHeld() {
  for (const code of heldKeys) sendCtl({ t: 'ku', code });
  heldKeys.clear();
  for (const b of heldButtons) sendCtl({ t: 'mu', b });
  heldButtons.clear();
}
window.addEventListener('blur', releaseHeld);
stage.addEventListener('blur', releaseHeld);

$('#btn-viewonly').addEventListener('click', () => {
  S.viewOnly = !S.viewOnly;
  if (S.viewOnly) releaseHeld();
  $('#btn-viewonly').classList.toggle('on', S.viewOnly);
  toast(S.viewOnly ? 'View only: your mouse and keyboard are not sent.' : 'Control resumed.');
});

// ---------- clipboard ----------
$('#btn-clip').addEventListener('click', async () => {
  S.clipSync = !S.clipSync;
  $('#btn-clip').classList.toggle('on', S.clipSync);
  sendCtl({ t: 'clip-sync', on: S.clipSync });
  if (S.clipSync) {
    S.lastClip = await rd.invoke('clipboard:read');
    sendCtl({ t: 'clip', text: S.lastClip });
  }
  toast(S.clipSync ? 'Clipboard sync on: copied text is shared both ways.' : 'Clipboard sync off.');
});
setInterval(async () => {
  if (!S.clipSync) return;
  const text = await rd.invoke('clipboard:read');
  if (text !== S.lastClip) { S.lastClip = text; sendCtl({ t: 'clip', text }); }
}, 1000);

// ---------- audio ----------
$('#btn-audio').addEventListener('click', () => {
  video.muted = !video.muted;
  $('#btn-audio').classList.toggle('on', !video.muted);
  $('#btn-audio').firstChild.textContent = video.muted ? '🔇' : '🔊';
  const hasAudio = video.srcObject && video.srcObject.getAudioTracks().length;
  if (!video.muted && !hasAudio) toast('The remote computer is not sharing sound.', 'warn');
});

// ---------- panel: chat & files ----------
function openPanel(tab) {
  $('#panel').hidden = false;
  $$('.panel-tabs [data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('#pane-files').hidden = tab !== 'files';
  $('#pane-chat').hidden = tab !== 'chat';
  $('#btn-files').classList.toggle('on', tab === 'files');
  $('#btn-chat').classList.toggle('on', tab === 'chat');
  if (tab === 'chat') { S.unread = 0; $('#chat-badge').hidden = true; $('#chat-input').focus(); }
  if (tab === 'files' && !S.listedOnce) { S.listedOnce = true; listDir(''); }
}
function closePanel() {
  if (S.init.mode === 'files') return;
  $('#panel').hidden = true;
  $('#btn-files').classList.remove('on');
  $('#btn-chat').classList.remove('on');
  stage.focus();
}
$$('.panel-tabs [data-tab]').forEach((b) => b.addEventListener('click', () => openPanel(b.dataset.tab)));
$('#panel-close').addEventListener('click', closePanel);
$('#btn-files').addEventListener('click', () => ($('#panel').hidden || $('#pane-files').hidden ? openPanel('files') : closePanel()));
$('#btn-chat').addEventListener('click', () => ($('#panel').hidden || $('#pane-chat').hidden ? openPanel('chat') : closePanel()));

function addChat(who, text) {
  if (!text) return;
  const log = $('#chat-log');
  log.append(h('div', { class: `msg ${who}` }, h('span', { class: 'bubble' }, text), h('span', { class: 'msg-time' }, new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))));
  log.scrollTop = log.scrollHeight;
  if (who === 'them' && ($('#panel').hidden || $('#pane-chat').hidden)) {
    S.unread += 1;
    $('#chat-badge').hidden = false;
    $('#chat-badge').textContent = String(S.unread);
    toast(`💬 ${text.slice(0, 80)}`);
  }
}
$('#chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#chat-input').value.trim();
  if (!text) return;
  sendCtl({ t: 'chat', text });
  addChat('me', text);
  $('#chat-input').value = '';
});

// Files
let xferUI = null;
function setupFiles(dc) {
  xferUI = transferListUI($('#xfers'), (id) => S.files.cancel(id));
  S.files = new FileChannel(dc, {
    add: (t) => xferUI.add(t),
    update: (id, p) => xferUI.update(id, p),
    received: (t, p) => { if (p) toast(`Saved ${t.name}`, 'ok'); },
  });
}
function listDir(p) {
  S.lsReq += 1;
  $('#fm-list').replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
  sendCtl({ t: 'ls', path: p, req: S.lsReq });
}
function onListing(m) {
  if (m.req !== S.lsReq) return;
  if (m.error) { $('#fm-list').replaceChildren(h('div', { class: 'empty error' }, m.error)); return; }
  S.cwd = m.path || '';
  S.parent = m.parent;
  S.selected.clear();
  updateFmButtons();
  $('#fm-path').value = S.cwd || 'This computer';
  const rows = m.entries.map((en) => {
    const row = h('div', { class: `fm-row ${en.isDir ? 'dir' : 'file'}`, title: en.path },
      h('span', { class: 'fm-ico' }, en.drive ? '🖴' : en.isDir ? '📁' : '📄'),
      h('span', { class: 'fm-name' }, en.name),
      h('span', { class: 'fm-size' }, en.isDir ? '' : fmtBytes(en.size)));
    row.addEventListener('dblclick', () => {
      if (en.isDir) listDir(en.path);
      else sendCtl({ t: 'get', paths: [en.path] });
    });
    row.addEventListener('click', (e) => {
      if (en.isDir) return;
      if (!e.ctrlKey && !e.shiftKey) { S.selected.clear(); $$('.fm-row.sel').forEach((r) => r.classList.remove('sel')); }
      if (S.selected.has(en.path)) { S.selected.delete(en.path); row.classList.remove('sel'); } else { S.selected.add(en.path); row.classList.add('sel'); }
      updateFmButtons();
    });
    return row;
  });
  $('#fm-list').replaceChildren(...(rows.length ? rows : [h('div', { class: 'empty' }, 'This folder is empty.')]));
}
function updateFmButtons() {
  $('#fm-download').disabled = S.selected.size === 0;
  $('#fm-download').textContent = S.selected.size > 1 ? `Download ${S.selected.size} files` : 'Download';
  $('#fm-upload').disabled = !S.cwd;
  $('#fm-upload').title = S.cwd ? `Upload to ${S.cwd}` : 'Open a folder first';
}
$('#fm-up').addEventListener('click', () => { if (S.parent !== null && S.parent !== undefined) listDir(S.parent); });
$('#fm-home').addEventListener('click', () => listDir(''));
$('#fm-refresh').addEventListener('click', () => listDir(S.cwd));
$('#fm-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') listDir(e.target.value.trim() === 'This computer' ? '' : e.target.value.trim()); });
$('#fm-download').addEventListener('click', () => { sendCtl({ t: 'get', paths: [...S.selected] }); toast('Download started — files go to Downloads\\RelayDesk'); });
$('#fm-upload').addEventListener('click', async () => {
  if (!S.cwd) return;
  const files = await rd.invoke('file:pick');
  for (const f of files) S.files.sendFile({ ...f, destDir: S.cwd });
});
$('#fm-open-local').addEventListener('click', () => rd.invoke('downloads:open'));

// Drag & drop: onto the file panel (to current remote folder) or onto the screen (to remote Downloads\RelayDesk).
function dropFiles(e, destDir) {
  e.preventDefault();
  $('#dropzone').classList.remove('hot');
  stage.classList.remove('drop-hot');
  if (!S.files || !S.perms.files) { toast('File transfer is not available in this session.', 'warn'); return; }
  for (const f of e.dataTransfer.files) {
    const p = window.rdFilePath ? window.rdFilePath(f) : f.path;
    if (p) S.files.sendFile({ path: p, name: f.name, size: f.size, destDir });
  }
}
for (const el of [$('#dropzone'), $('#pane-files')]) {
  el.addEventListener('dragover', (e) => { e.preventDefault(); $('#dropzone').classList.add('hot'); });
  el.addEventListener('dragleave', () => $('#dropzone').classList.remove('hot'));
  el.addEventListener('drop', (e) => dropFiles(e, S.cwd || null));
}
stage.addEventListener('dragover', (e) => { e.preventDefault(); stage.classList.add('drop-hot'); });
stage.addEventListener('dragleave', () => stage.classList.remove('drop-hot'));
stage.addEventListener('drop', (e) => dropFiles(e, null));

// ---------- info ----------
$('#btn-info').addEventListener('click', () => sendCtl({ t: 'sysinfo' }));
function showSysInfo(i) {
  const up = i.uptime; const d = Math.floor(up / 86400); const hh = Math.floor((up % 86400) / 3600); const mm = Math.floor((up % 3600) / 60);
  const rows = [
    ['Computer', i.hostname], ['User', i.user], ['Operating system', i.os], ['Processor', `${i.cpu} (${i.cores} threads)`],
    ['Memory', `${fmtBytes(i.totalMem - i.freeMem)} used of ${fmtBytes(i.totalMem)}`], ['Displays', i.displays],
    ['Up time', `${d}d ${hh}h ${mm}m`], ['Software', i.app],
  ];
  openModal(h('div', {},
    h('h2', {}, 'Remote computer'),
    h('table', { class: 'kv' }, ...rows.map(([k, v]) => h('tr', {}, h('th', {}, k), h('td', {}, String(v))))),
    h('div', { class: 'modal-actions' }, h('button', { class: 'btn primary', onclick: closeModal }, 'Close'))));
}
$('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') closeModal(); });

// ---------- recording ----------
function stopRecording() {
  if (S.recorder && S.recorder.state !== 'inactive') S.recorder.stop();
}
$('#btn-record').addEventListener('click', () => {
  if (S.recorder && S.recorder.state === 'recording') { stopRecording(); return; }
  if (!video.srcObject) return;
  const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  const chunks = [];
  const rec = new MediaRecorder(video.srcObject, { mimeType: mime, videoBitsPerSecond: 4_000_000 });
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  rec.onstop = async () => {
    $('#btn-record').classList.remove('on', 'rec');
    const blob = new Blob(chunks, { type: 'video/webm' });
    const name = `RelayDesk-${S.init.target}-${new Date().toISOString().replace(/[:.]/g, '-')}.webm`;
    const saved = await rd.invoke('record:save', await blob.arrayBuffer(), name);
    if (saved) toast(`Recording saved: ${saved}`, 'ok', 6000);
  };
  rec.start(1000);
  S.recorder = rec;
  $('#btn-record').classList.add('on', 'rec');
  toast('Recording started. Click Record again to stop and save.');
});

// ---------- full screen / end ----------
async function toggleFull() {
  const full = await rd.invoke('window:fullscreen');
  document.body.classList.toggle('fullscreen', full);
  stage.focus();
}
$('#btn-full').addEventListener('click', toggleFull);
$('#btn-end').addEventListener('click', () => {
  sendCtl({ t: 'bye' });
  sendSig({ kind: 'bye' });
  endSession('Session ended.', { closeSoon: true });
});

// ---------- stats ----------
let lastBytes = 0; let lastTs = 0;
setInterval(async () => {
  if (S.connectedAt && !S.ended) $('#st-time').textContent = fmtDuration(Date.now() - S.connectedAt);
  if (!S.pc || S.ended) return;
  const stats = await S.pc.getStats();
  let inb = null; let pair = null;
  stats.forEach((s) => {
    if (s.type === 'inbound-rtp' && s.kind === 'video') inb = s;
    if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || !pair)) pair = s;
  });
  if (inb) {
    $('#st-res').textContent = inb.frameWidth ? `${inb.frameWidth}×${inb.frameHeight}` : '';
    $('#st-fps').textContent = inb.framesPerSecond !== undefined ? `${Math.round(inb.framesPerSecond)} fps` : '';
    if (lastTs) {
      const kbps = ((inb.bytesReceived - lastBytes) * 8) / (inb.timestamp - lastTs);
      $('#st-rate').textContent = `${kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbit/s` : `${Math.round(kbps)} kbit/s`}`;
    }
    lastBytes = inb.bytesReceived; lastTs = inb.timestamp;
  }
  if (pair) {
    if (pair.currentRoundTripTime !== undefined) $('#st-rtt').textContent = `${Math.round(pair.currentRoundTripTime * 1000)} ms`;
    const remote = stats.get(pair.remoteCandidateId); const local = stats.get(pair.localCandidateId);
    const relay = (remote && remote.candidateType === 'relay') || (local && local.candidateType === 'relay');
    $('#st-route').textContent = relay ? 'via relay (TURN)' : 'direct (P2P)';
  }
}, 1000);

// ---------- boot ----------
(async () => {
  S.init = await rd.invoke('session:init', sid);
  if (!S.init) { overlay('This session is no longer available.', { spinner: false }); return; }
  $('#peer-title').textContent = S.init.label || fmtId(S.init.target);
  $('#peer-sub').textContent = fmtId(S.init.target);
  document.body.classList.toggle('mode-files', S.init.mode === 'files');
  if (S.init.mode === 'view') S.perms.control = false;
  startConnect();
})();
