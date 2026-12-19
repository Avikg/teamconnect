'use strict';
/* Main window: home, contacts, history, settings. Hosts the HostManager. */

const host = new HostManager();
let appState = {};
let cfg = {};
let presence = {};

function openModal(content) {
  $('#modal-body').replaceChildren(content);
  $('#modal').hidden = false;
}
function closeModal() { $('#modal').hidden = true; $('#modal-body').replaceChildren(); }
$('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') closeModal(); });

// ---------- navigation ----------
function showPage(name) {
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.page === name));
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
  if (name === 'contacts') { renderContacts(); queryPresence(); }
  if (name === 'history') renderHistory();
  if (name === 'settings') fillSettings();
}
$$('.nav-item').forEach((b) => b.addEventListener('click', () => showPage(b.dataset.page)));

// ---------- state ----------
function applyState(s) {
  appState = s;
  host.state = s;
  $('#my-id').textContent = fmtId(s.id);
  $('#my-pw').textContent = s.tempPassword;
  const st = $('#status');
  st.dataset.state = s.sigState;
  $('#status-text').textContent = {
    online: 'Ready to connect',
    connecting: 'Connecting to server…',
    offline: 'Server unreachable',
  }[s.sigState] || s.sigState;
  $('#server-label').textContent = s.serverUrl + (s.profile ? ` · profile ${s.profile}` : '');
  $('#relay-label').textContent = s.sigState !== 'online' ? ''
    : s.relayAvailable ? 'Works across networks (relay available)' : 'Direct connections only (no relay)';
  const rs = $('#relay-status');
  rs.className = `pill ${s.relayAvailable ? 'ok' : 'warn'}`;
  rs.textContent = s.sigState !== 'online' ? 'Not connected to the server'
    : s.relayAvailable ? `Relay available (${s.relayMode}): works between any two networks`
      : 'No relay on this server: some networks (mobile data, strict routers, offices) can\'t connect';
  $('#use-default-server').hidden = !s.defaultServer || s.serverUrl === s.defaultServer;
  $('#unattended-line').replaceChildren(
    s.hasUnattended
      ? h('span', { class: 'pill ok' }, '✓ Unattended access on (permanent password set)')
      : h('a', { href: '#', class: 'link', onclick: (e) => { e.preventDefault(); showPage('settings'); $('#set-unattended').focus(); } }, 'Set up unattended access'));
  const lan = (s.lan || []).map((ip) => `ws://${ip}:${s.embeddedPort}`).join('  ·  ');
  $('#lan-hint').textContent = s.embeddedRunning
    ? `Built-in server is running. Other computers can use: ${lan || `ws://<this-computer>:${s.embeddedPort}`}`
    : 'Built-in server is not running on this computer.';
}

async function refreshConfig() {
  cfg = await rd.invoke('config:get');
  host.config = cfg;
  host.render();
  const dl = $('#recent-ids');
  const ids = [...new Set([...(cfg.history || []).filter((x) => x.direction === 'out').map((x) => x.peerId), ...cfg.contacts.map((c) => c.id)])];
  dl.replaceChildren(...ids.slice(0, 20).map((id) => h('option', { value: fmtId(id) })));
}

rd.on('state', applyState);
rd.on('history:changed', async () => { await refreshConfig(); if ($('#page-history').classList.contains('active')) renderHistory(); });
rd.on('presence', (online) => { presence = { ...presence, ...online }; renderContacts(); });
rd.on('signal:message', (m) => host.handle(m).catch((err) => rlog('host handler error', err.message)));

// ---------- home ----------
$('#copy-id').addEventListener('click', () => { rd.invoke('clipboard:write', appState.id); toast('ID copied'); });
$('#copy-pw').addEventListener('click', () => { rd.invoke('clipboard:write', appState.tempPassword); toast('Password copied'); });
$('#regen-pw').addEventListener('click', async () => { await rd.invoke('password:regenerate'); toast('New password created. The old one no longer works.'); });

$('#partner-id').addEventListener('input', (e) => {
  const digits = e.target.value.replace(/\D/g, '').slice(0, 9);
  e.target.value = digits.replace(/(\d{3})(?=\d)/g, '$1 ');
});
async function doConnect() {
  const target = $('#partner-id').value.replace(/\D/g, '');
  const password = $('#partner-pw').value;
  const mode = $('input[name=mode]:checked').value;
  $('#connect-error').textContent = '';
  if (appState.sigState !== 'online') { $('#connect-error').textContent = 'Not connected to the signaling server. Check Settings → Network.'; return; }
  const r = await rd.invoke('session:open', { target, password, mode });
  if (!r.ok) $('#connect-error').textContent = r.error;
  else $('#partner-pw').value = '';
}
$('#connect-btn').addEventListener('click', doConnect);
$('#partner-pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') doConnect(); });
$('#partner-id').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#partner-pw').focus(); });

// ---------- contacts ----------
function queryPresence() {
  const ids = (cfg.contacts || []).map((c) => c.id);
  if (ids.length) rd.send('presence:query', ids);
}
setInterval(() => { if ($('#page-contacts').classList.contains('active')) queryPresence(); }, 15000);

function renderContacts() {
  const list = $('#contact-list');
  const q = ($('#contact-search').value || '').toLowerCase();
  const items = (cfg.contacts || [])
    .filter((c) => !q || c.name.toLowerCase().includes(q) || c.id.includes(q.replace(/\D/g, '') || '¤') || (c.notes || '').toLowerCase().includes(q))
    .sort((a, b) => (presence[b.id] ? 1 : 0) - (presence[a.id] ? 1 : 0) || a.name.localeCompare(b.name));
  if (!items.length) {
    list.replaceChildren(h('div', { class: 'empty' }, cfg.contacts && cfg.contacts.length ? 'No contacts match.' : 'No contacts yet. Add the computers you connect to often.'));
    return;
  }
  list.replaceChildren(...items.map((c) => h('div', { class: 'contact' },
    h('div', { class: 'avatar' }, c.name.slice(0, 1).toUpperCase(), h('span', { class: `presence ${presence[c.id] ? 'on' : ''}` })),
    h('div', { class: 'contact-main' },
      h('div', { class: 'contact-name' }, c.name),
      h('div', { class: 'muted small' }, `${fmtId(c.id)} · ${presence[c.id] ? 'online' : 'offline'}${c.hasPassword ? ' · password saved' : ''}`),
      c.notes ? h('div', { class: 'muted small contact-notes' }, c.notes) : null),
    h('div', { class: 'contact-actions' },
      h('button', { class: 'btn small primary', onclick: () => connectContact(c, 'control') }, 'Control'),
      h('button', { class: 'btn small', onclick: () => connectContact(c, 'files') }, 'Files'),
      h('button', { class: 'icon-btn', title: 'Edit', onclick: () => editContact(c) }, '✎'),
      h('button', { class: 'icon-btn', title: 'Delete', onclick: () => deleteContact(c) }, '🗑')))));
}
$('#contact-search').addEventListener('input', renderContacts);

async function connectContact(c, mode) {
  if (!c.hasPassword) {
    const pw = await promptText(`Password for ${c.name}`, 'password');
    if (pw === null) return;
    const r = await rd.invoke('session:open', { target: c.id, password: pw, mode, label: c.name });
    if (!r.ok) toast(r.error, 'error');
    return;
  }
  const r = await rd.invoke('session:open', { target: c.id, contactId: c.id, mode, label: c.name });
  if (!r.ok) toast(r.error, 'error');
}

function promptText(title, type = 'text') {
  return new Promise((resolve) => {
    const inp = h('input', { class: 'input', type, autocomplete: 'off' });
    const done = (v) => { closeModal(); resolve(v); };
    openModal(h('form', { onsubmit: (e) => { e.preventDefault(); done(inp.value); } },
      h('h2', {}, title), inp,
      h('div', { class: 'modal-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => done(null) }, 'Cancel'),
        h('button', { class: 'btn primary', type: 'submit' }, 'Connect'))));
    inp.focus();
  });
}

function editContact(c) {
  const isNew = !c;
  c = c || { id: '', name: '', notes: '' };
  const id = h('input', { class: 'input', value: fmtId(c.id), placeholder: '123 456 789' });
  const name = h('input', { class: 'input', value: c.name, placeholder: 'e.g. Office PC' });
  const notes = h('textarea', { class: 'input', rows: 3, placeholder: 'Notes (optional)' }); notes.value = c.notes || '';
  const pw = h('input', { class: 'input', type: 'password', placeholder: c.hasPassword ? 'Saved — leave empty to keep' : 'Optional: permanent password', autocomplete: 'new-password' });
  const forget = h('input', { type: 'checkbox' });
  const err = h('div', { class: 'form-error' });
  openModal(h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      const r = await rd.invoke('contacts:save', {
        originalId: isNew ? undefined : c.id, id: id.value, name: name.value, notes: notes.value,
        password: forget.checked ? null : (pw.value || undefined),
      });
      if (!r.ok) { err.textContent = r.error; return; }
      closeModal(); await refreshConfig(); renderContacts(); queryPresence();
    },
  },
  h('h2', {}, isNew ? 'Add contact' : 'Edit contact'),
  h('label', { class: 'field-label' }, 'Partner ID'), id,
  h('label', { class: 'field-label' }, 'Name'), name,
  h('label', { class: 'field-label' }, 'Saved password'), pw,
  c.hasPassword ? h('label', { class: 'check' }, forget, ' Forget saved password') : null,
  h('p', { class: 'muted small' }, 'Saved passwords are encrypted with your Windows account.'),
  h('label', { class: 'field-label' }, 'Notes'), notes,
  err,
  h('div', { class: 'modal-actions' },
    h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Cancel'),
    h('button', { class: 'btn primary', type: 'submit' }, 'Save'))));
  (isNew ? id : name).focus();
}
$('#add-contact').addEventListener('click', () => editContact(null));

function deleteContact(c) {
  openModal(h('div', {},
    h('h2', {}, 'Delete contact?'),
    h('p', {}, `${c.name} (${fmtId(c.id)}) will be removed from your contacts.`),
    h('div', { class: 'modal-actions' },
      h('button', { class: 'btn', onclick: closeModal }, 'Cancel'),
      h('button', { class: 'btn danger', onclick: async () => { await rd.invoke('contacts:delete', c.id); closeModal(); await refreshConfig(); renderContacts(); } }, 'Delete'))));
}

// ---------- history ----------
function renderHistory() {
  const rows = (cfg.history || []).map((x) => h('tr', {},
    h('td', {}, new Date(x.at).toLocaleString()),
    h('td', {}, x.direction === 'in' ? '↓ Incoming' : '↑ Outgoing'),
    h('td', {}, `${x.peerName || ''} `, h('span', { class: 'muted' }, fmtId(x.peerId))),
    h('td', {}, { control: 'Remote control', view: 'View only', files: 'File transfer' }[x.mode] || x.mode),
    h('td', { class: 'mono' }, x.duration ? fmtDuration(x.duration) : '—'),
    h('td', {}, h('span', { class: `pill ${x.result === 'ok' ? 'ok' : 'warn'}` }, x.result === 'ok' ? 'completed' : x.result))));
  $('#history-body').replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 6, class: 'empty' }, 'No connections yet.'))]));
}
$('#clear-history').addEventListener('click', async () => { await rd.invoke('history:clear'); await refreshConfig(); renderHistory(); });

// ---------- settings ----------
function fillSettings() {
  $('#set-name').value = cfg.name || '';
  $('#set-startup').checked = !!cfg.startWithWindows;
  $('#set-minimized').checked = !!cfg.startMinimized;
  $('#set-confirm').checked = !!cfg.confirmIncoming;
  $('#set-control').checked = !!cfg.allowControl;
  $('#set-files').checked = !!cfg.allowFiles;
  $('#set-audio').checked = !!cfg.allowAudio;
  $('#set-clipboard').checked = !!cfg.allowClipboard;
  $('#set-server').value = cfg.serverUrl || '';
  $('#set-embedded').checked = !!cfg.embeddedServer;
  $('#set-force-relay').checked = !!cfg.forceRelay;
  $('#set-port').value = cfg.embeddedPort || 8787;
  $('#set-ice').value = JSON.stringify(cfg.iceServers || [], null, 2);
  const us = $('#unattended-status');
  us.className = `pill ${appState.hasUnattended ? 'ok' : 'warn'}`;
  us.textContent = appState.hasUnattended ? 'Permanent password is set' : 'No permanent password';
}
$('#save-settings').addEventListener('click', async () => {
  let ice;
  try {
    ice = JSON.parse($('#set-ice').value || '[]');
    if (!Array.isArray(ice)) throw new Error('must be a JSON array');
  } catch (err) { toast(`ICE servers: ${err.message}`, 'error'); return; }
  await rd.invoke('config:set', {
    name: $('#set-name').value.trim() || appState.name,
    startWithWindows: $('#set-startup').checked,
    startMinimized: $('#set-minimized').checked,
    confirmIncoming: $('#set-confirm').checked,
    allowControl: $('#set-control').checked,
    allowFiles: $('#set-files').checked,
    allowAudio: $('#set-audio').checked,
    allowClipboard: $('#set-clipboard').checked,
    serverUrl: $('#set-server').value.trim() || 'ws://localhost:8787',
    embeddedServer: $('#set-embedded').checked,
    forceRelay: $('#set-force-relay').checked,
    embeddedPort: Number($('#set-port').value) || 8787,
    iceServers: ice,
  });
  await refreshConfig();
  toast('Settings saved', 'ok');
});
$('#use-default-server').addEventListener('click', () => {
  $('#set-server').value = appState.defaultServer;
  $('#set-embedded').checked = false;
});
$('#save-unattended').addEventListener('click', async () => {
  const r = await rd.invoke('unattended:set', $('#set-unattended').value);
  if (!r.ok) { toast(r.error, 'error'); return; }
  $('#set-unattended').value = '';
  toast('Permanent password set', 'ok');
  appState = await rd.invoke('app:state'); applyState(appState); fillSettings();
});
$('#clear-unattended').addEventListener('click', async () => {
  await rd.invoke('unattended:set', null);
  toast('Permanent password removed');
  appState = await rd.invoke('app:state'); applyState(appState); fillSettings();
});

// ---------- boot ----------
(async () => {
  applyState(await rd.invoke('app:state'));
  await refreshConfig();
  rd.invoke('input:warmup');
})();
