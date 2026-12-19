'use strict';
/* Shared helpers for the main window and the session window. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const fmtId = (id) => String(id || '').replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3');
function fmtBytes(n) {
  n = Number(n) || 0;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : n < 10 ? 1 : 0)} ${u[i]}`;
}
function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const hh = Math.floor(s / 3600); const mm = Math.floor((s % 3600) / 60); const ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg, kind = 'info', ms = 3500) {
  let host = $('#toasts');
  if (!host) { host = h('div', { id: 'toasts' }); document.body.append(host); }
  const t = h('div', { class: `toast ${kind}` }, msg);
  host.append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
}

const rlog = (...a) => rd.send('log', ...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))));

/**
 * File transfer over an RTCDataChannel.
 * Each side sends one file at a time, so binary chunks on the wire always
 * belong to the most recent "start" header from that peer.
 */
class FileChannel {
  constructor(dc, ui) {
    this.dc = dc;
    this.ui = ui; // { add(t), update(id, patch) }
    this.queue = [];
    this.sending = false;
    this.incoming = null;
    this.cancelled = new Set();
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 1 << 20;
    dc.addEventListener('message', (e) => this.onMessage(e.data));
  }

  sendFile({ path, name, size, destDir }) {
    const t = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, dir: 'out', path, name, size, destDir, done: 0, status: 'queued' };
    this.queue.push(t);
    this.ui.add(t);
    this.pump();
    return t.id;
  }

  cancel(id) {
    this.cancelled.add(id);
    this.queue = this.queue.filter((t) => {
      if (t.id === id) { this.ui.update(id, { status: 'cancelled' }); return false; }
      return true;
    });
  }

  async pump() {
    if (this.sending) return;
    this.sending = true;
    while (this.queue.length && this.dc.readyState === 'open') {
      const t = this.queue.shift();
      try { await this.sendOne(t); } catch (err) {
        this.ui.update(t.id, { status: 'error', error: err.message });
        try { this.dc.send(JSON.stringify({ t: 'abort', id: t.id })); } catch { /* ignore */ }
      }
    }
    this.sending = false;
  }

  waitLow() {
    return new Promise((resolve) => {
      const done = () => { this.dc.removeEventListener('bufferedamountlow', done); resolve(); };
      this.dc.addEventListener('bufferedamountlow', done);
    });
  }

  async sendOne(t) {
    const f = await rd.invoke('file:open', t.path);
    t.size = f.size;
    this.ui.update(t.id, { status: 'sending', size: f.size });
    this.dc.send(JSON.stringify({ t: 'start', id: t.id, name: f.name, size: f.size, destDir: t.destDir || null }));
    let sent = 0;
    let lastUi = 0;
    try {
      for (;;) {
        if (this.cancelled.has(t.id)) throw new Error('cancelled');
        if (this.dc.readyState !== 'open') throw new Error('connection closed');
        const chunk = await rd.invoke('file:read', f.handle, 64 * 1024);
        if (!chunk) break;
        if (this.dc.bufferedAmount > 8 * 1024 * 1024) await this.waitLow();
        this.dc.send(chunk);
        sent += chunk.byteLength;
        const now = performance.now();
        if (now - lastUi > 150) { lastUi = now; this.ui.update(t.id, { done: sent }); }
      }
    } finally {
      await rd.invoke('file:close', f.handle);
    }
    this.dc.send(JSON.stringify({ t: 'end', id: t.id }));
    this.ui.update(t.id, { done: sent, status: 'done' });
  }

  onMessage(data) {
    if (typeof data === 'string') {
      let m; try { m = JSON.parse(data); } catch { return; }
      if (m.t === 'start') {
        const t = { id: m.id, dir: 'in', name: m.name, size: m.size, done: 0, status: 'receiving' };
        this.incoming = t;
        t.handle = rd.invoke('file:recv-start', { name: m.name, size: m.size, destDir: m.destDir });
        this.ui.add(t);
      } else if (m.t === 'end' && this.incoming && this.incoming.id === m.id) {
        const t = this.incoming; this.incoming = null;
        t.handle.then((hd) => rd.invoke('file:recv-end', hd.handle, true)).then((p) => {
          this.ui.update(t.id, { done: t.size, status: 'done', savedPath: p });
          if (this.ui.received) this.ui.received(t, p);
        });
      } else if (m.t === 'abort' && this.incoming && this.incoming.id === m.id) {
        const t = this.incoming; this.incoming = null;
        t.handle.then((hd) => rd.invoke('file:recv-end', hd.handle, false));
        this.ui.update(t.id, { status: 'cancelled' });
      }
      return;
    }
    const t = this.incoming;
    if (!t) return;
    t.done += data.byteLength;
    t.handle.then((hd) => rd.send('file:recv-chunk', hd.handle, data));
    const now = performance.now();
    if (!t.lastUi || now - t.lastUi > 150) { t.lastUi = now; this.ui.update(t.id, { done: t.done }); }
  }
}

/** Renders a transfer list into a container. */
function transferListUI(container, onCancel) {
  const rows = new Map();
  const render = (t) => {
    let row = rows.get(t.id);
    if (!row) {
      row = h('div', { class: 'xfer' },
        h('div', { class: 'xfer-top' },
          h('span', { class: 'xfer-dir' }, t.dir === 'in' ? '↓' : '↑'),
          h('span', { class: 'xfer-name', title: t.name }, t.name),
          h('span', { class: 'xfer-meta' }),
          h('button', { class: 'icon-btn xfer-x', title: 'Cancel' }, '✕')),
        h('div', { class: 'bar' }, h('div', { class: 'bar-fill' })));
      row.querySelector('.xfer-x').addEventListener('click', () => {
        if (t.savedPath) rd.invoke('shell:show', t.savedPath);
        else if (onCancel) onCancel(t.id);
      });
      rows.set(t.id, row);
      container.prepend(row);
    }
    const pct = t.size ? Math.min(100, (t.done / t.size) * 100) : (t.status === 'done' ? 100 : 0);
    row.querySelector('.bar-fill').style.width = `${pct}%`;
    row.dataset.status = t.status;
    const meta = t.status === 'done' ? `${fmtBytes(t.size)} · done`
      : t.status === 'error' ? `failed: ${t.error || ''}`
        : t.status === 'cancelled' ? 'cancelled'
          : `${fmtBytes(t.done)} / ${fmtBytes(t.size)}`;
    row.querySelector('.xfer-meta').textContent = meta;
    const x = row.querySelector('.xfer-x');
    if (t.status === 'done' && t.savedPath) { x.textContent = '📂'; x.title = 'Show in folder'; x.style.visibility = ''; }
    else if (t.status === 'done' || t.status === 'cancelled' || t.status === 'error' || t.dir === 'in') x.style.visibility = 'hidden';
  };
  const items = new Map();
  return {
    add(t) { items.set(t.id, t); render(t); },
    update(id, patch) { const t = items.get(id); if (!t) return; Object.assign(t, patch); render(t); },
  };
}
