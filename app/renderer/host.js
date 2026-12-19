'use strict';
/*
 * Host side: answers incoming connection requests, checks the password
 * (challenge/response), shares the screen over WebRTC and applies the
 * partner's input, chat, clipboard and file actions.
 */

const QUALITY = {
  auto: { hint: 'detail' },
  quality: { maxBitrate: 12_000_000, maxFramerate: 30, scale: 1, hint: 'detail' },
  balanced: { maxBitrate: 4_000_000, maxFramerate: 30, scale: 1, hint: 'detail' },
  speed: { maxBitrate: 1_200_000, maxFramerate: 20, scale: 1.5, hint: 'motion' },
};

let captureChain = Promise.resolve();
function captureDisplay(displayId, audio) {
  const job = captureChain.then(async () => {
    await rd.invoke('capture:prepare', displayId, audio);
    try {
      return await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 60 } }, audio: !!audio });
    } catch (err) {
      if (!audio) throw err;
      rlog('audio capture failed, retrying video only', err.message);
      await rd.invoke('capture:prepare', displayId, false);
      return navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 60 } }, audio: false });
    }
  });
  captureChain = job.catch(() => {});
  return job;
}

class HostSession {
  constructor(mgr, { sessionId, peerId, peerName, mode }) {
    this.mgr = mgr;
    this.sessionId = sessionId;
    this.peerId = peerId;
    this.peerName = peerName || fmtId(peerId);
    this.mode = ['control', 'view', 'files'].includes(mode) ? mode : 'control';
    this.state = 'auth';
    this.createdAt = Date.now();
    this.connectedAt = 0;
    this.pendingCandidates = [];
    this.clipSync = false;
    this.controlEnabled = true;
    this.chat = [];
    this.result = 'cancelled';
  }

  signal(data) { rd.send('signal:send', this.peerId, { kind: 'signal', sessionId: this.sessionId, ...data }); }
  sendCtl(msg) { if (this.ctl && this.ctl.readyState === 'open') this.ctl.send(JSON.stringify(msg)); }

  get perms() {
    const c = this.mgr.config;
    return {
      control: !!c.allowControl && this.mode === 'control' && this.controlEnabled,
      files: !!c.allowFiles,
      audio: !!c.allowAudio && this.mode !== 'files',
      clipboard: !!c.allowClipboard && this.mode === 'control',
    };
  }

  async start() {
    this.state = 'connecting';
    const ice = await rd.invoke('ice:get');
    const pc = new RTCPeerConnection({
      iceServers: ice.iceServers,
      iceTransportPolicy: ice.forceRelay ? 'relay' : 'all',
      iceCandidatePoolSize: 2,
    });
    this.pc = pc;
    this.restarts = 0;
    this.ctl = pc.createDataChannel('ctl', { ordered: true });
    const fdc = pc.createDataChannel('file', { ordered: true });
    this.xferUI = null;
    this.files = new FileChannel(fdc, {
      add: (t) => { this.mgr.render(); this.xferUI && this.xferUI.add(t); },
      update: (id, p) => this.xferUI && this.xferUI.update(id, p),
      received: (t, p) => { if (p) rd.invoke('notify', 'File received', `${t.name} from ${this.peerName}`); },
    });
    this._pendingXfers = [];
    const origAdd = this.files.ui.add;
    this.files.ui.add = (t) => { this._pendingXfers.push(t); origAdd(t); };

    this.ctl.onopen = () => this.sendHello();
    this.ctl.onmessage = (e) => this.onCtl(e.data);

    if (this.mode !== 'files') {
      this.displays = await rd.invoke('displays:list');
      const primary = this.displays.find((d) => d.primary) || this.displays[0];
      this.displayId = primary ? primary.id : '';
      this.stream = await captureDisplay(this.displayId, this.perms.audio);
      for (const track of this.stream.getTracks()) {
        if (track.kind === 'video') {
          track.contentHint = 'detail';
          this.videoSender = pc.addTrack(track, this.stream);
        } else {
          pc.addTrack(track, this.stream);
        }
      }
    }

    pc.onicecandidate = (e) => { if (e.candidate) this.signal({ candidate: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => {
      rlog('host pc state', pc.connectionState);
      if (pc.connectionState === 'connected' && !this.connectedAt) {
        this.connectedAt = Date.now();
        this.state = 'connected';
        this.result = 'ok';
        rd.invoke('session:active', true);
        rd.invoke('notify', 'RelayDesk', `${this.peerName} (${fmtId(this.peerId)}) is now connected to this computer.`);
        this.mgr.render();
      }
      if (pc.connectionState === 'connected') { clearTimeout(this.restartTimer); this.restarts = 0; this.mgr.render(); }
      // Network changed or a path died: renegotiate ICE (we are the offerer).
      if (pc.connectionState === 'disconnected') {
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => this.restartIce(), 4000);
      }
      if (pc.connectionState === 'failed') this.restartIce();
      if (pc.connectionState === 'closed') this.stop(false);
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.signal({ sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
    this.mgr.render();
  }

  async restartIce() {
    if (this.state === 'closed' || !this.pc) return;
    if (this.pc.connectionState === 'connected') return;
    if (this.restarts >= 3) { this.result = 'network failed'; this.stop(true); return; }
    this.restarts += 1;
    rlog('host ICE restart', this.restarts);
    try {
      // Fresh relay credentials in case the old ones expired.
      const ice = await rd.invoke('ice:get');
      this.pc.setConfiguration({ ...this.pc.getConfiguration(), iceServers: ice.iceServers });
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      this.signal({ sdp: { type: offer.type, sdp: this.pc.localDescription.sdp } });
    } catch (err) { rlog('ICE restart failed', err.message); }
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      if (this.pc && this.pc.connectionState !== 'connected') this.restartIce();
    }, 12000);
  }

  sendHello() {
    this.sendCtl({
      t: 'hello',
      name: this.mgr.state.name,
      os: navigator.userAgentData ? navigator.userAgentData.platform : navigator.platform,
      displays: this.displays || [],
      current: this.displayId || null,
      perms: this.perms,
      mode: this.mode,
    });
  }

  async onSignal(p) {
    if (!this.pc) return;
    try {
      if (p.sdp) {
        await this.pc.setRemoteDescription(p.sdp);
        for (const c of this.pendingCandidates) await this.pc.addIceCandidate(c).catch(() => {});
        this.pendingCandidates = [];
      } else if (p.candidate) {
        if (this.pc.remoteDescription) await this.pc.addIceCandidate(p.candidate).catch(() => {});
        else this.pendingCandidates.push(p.candidate);
      }
    } catch (err) { rlog('host signal error', err.message); }
  }

  async onCtl(raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const perms = this.perms;
    switch (m.t) {
      case 'mm': case 'md': case 'mu': case 'wh': case 'kd': case 'ku':
        if (perms.control) rd.send('input:event', this.displayId, m);
        break;
      case 'combo':
        if (perms.control) rd.send('input:combo', String(m.name));
        break;
      case 'release':
        rd.send('input:release-all');
        break;
      case 'display':
        await this.switchDisplay(String(m.id));
        break;
      case 'quality':
        await this.applyQuality(String(m.preset));
        break;
      case 'chat':
        this.addChat('them', String(m.text || '').slice(0, 4000));
        break;
      case 'clip-sync':
        this.clipSync = !!m.on && perms.clipboard;
        if (this.clipSync) this.mgr.lastClip = await rd.invoke('clipboard:read');
        this.mgr.render();
        break;
      case 'clip':
        if (perms.clipboard && this.clipSync && typeof m.text === 'string') {
          this.mgr.lastClip = m.text;
          await rd.invoke('clipboard:write', m.text);
        }
        break;
      case 'ls':
        if (!perms.files) return this.sendCtl({ t: 'ls-result', req: m.req, error: 'File access is turned off on the remote computer.' });
        try {
          const r = await rd.invoke('fs:list', m.path || '');
          this.sendCtl({ t: 'ls-result', req: m.req, ...r });
        } catch (err) {
          this.sendCtl({ t: 'ls-result', req: m.req, path: m.path, error: err.message });
        }
        break;
      case 'get':
        if (!perms.files) return;
        for (const p of [].concat(m.paths || m.path || [])) {
          const st = await rd.invoke('file:stat', p);
          if (st && !st.isDir) this.files.sendFile({ path: st.path, name: st.name, size: st.size });
        }
        break;
      case 'sysinfo':
        this.sendCtl({ t: 'sysinfo-result', info: await rd.invoke('sysinfo:get') });
        break;
      case 'lock':
        if (perms.control) rd.send('input:combo', 'lock');
        break;
      case 'bye':
        this.result = 'ok';
        this.stop(false);
        break;
      default:
    }
  }

  async switchDisplay(id) {
    if (!this.videoSender || !this.displays.some((d) => d.id === id) || id === this.displayId) return;
    try {
      const stream = await captureDisplay(id, false);
      const track = stream.getVideoTracks()[0];
      track.contentHint = this.contentHint || 'detail';
      const old = this.videoSender.track;
      await this.videoSender.replaceTrack(track);
      if (old) old.stop();
      this.videoTrack = track;
      this.displayId = id;
      this.sendCtl({ t: 'display-changed', id });
    } catch (err) { rlog('switch display failed', err.message); }
  }

  async applyQuality(preset) {
    const q = QUALITY[preset] || QUALITY.auto;
    if (!this.videoSender) return;
    const params = this.videoSender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    const enc = params.encodings[0];
    if (q.maxBitrate) enc.maxBitrate = q.maxBitrate; else delete enc.maxBitrate;
    if (q.maxFramerate) enc.maxFramerate = q.maxFramerate; else delete enc.maxFramerate;
    enc.scaleResolutionDownBy = q.scale || 1;
    try { await this.videoSender.setParameters(params); } catch (err) { rlog('setParameters failed', err.message); }
    this.contentHint = q.hint;
    if (this.videoSender.track) this.videoSender.track.contentHint = q.hint;
  }

  addChat(who, text) {
    if (!text) return;
    this.chat.push({ who, text, at: Date.now() });
    if (who === 'me') this.sendCtl({ t: 'chat', text });
    else if (document.hidden) rd.invoke('notify', `Message from ${this.peerName}`, text);
    this.mgr.renderChat(this);
  }

  setControl(enabled) {
    this.controlEnabled = enabled;
    if (!enabled) rd.send('input:release-all');
    this.sendCtl({ t: 'perms', perms: this.perms });
    this.mgr.render();
  }

  stop(notifyPeer) {
    if (this.state === 'closed') return;
    const wasConnected = !!this.connectedAt;
    this.state = 'closed';
    clearTimeout(this.restartTimer);
    if (notifyPeer) rd.send('signal:send', this.peerId, { kind: 'bye', sessionId: this.sessionId });
    try { this.stream && this.stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    try { this.videoSender && this.videoSender.track && this.videoSender.track.stop(); } catch { /* ignore */ }
    try { this.pc && this.pc.close(); } catch { /* ignore */ }
    if (wasConnected) rd.invoke('session:active', false);
    rd.send('input:release-all');
    rd.invoke('history:add', {
      direction: 'in', peerId: this.peerId, peerName: this.peerName, mode: this.mode,
      duration: wasConnected ? Date.now() - this.connectedAt : 0,
      result: this.result,
    });
    this.mgr.sessions.delete(this.sessionId);
    this.mgr.render();
  }
}

class HostManager {
  constructor() {
    this.sessions = new Map();
    this.config = {};
    this.state = {};
    this.lastClip = null;
    this.expanded = new Set();
    setInterval(() => this.pollClipboard(), 1000);
    setInterval(() => this.tickTimers(), 1000);
  }

  async handle(m) {
    if (m.type === 'relay-error') {
      const s = this.sessions.get(m.sessionId);
      if (s) { s.result = 'partner offline'; s.stop(false); }
      return;
    }
    const p = m.payload || {};
    const s = this.sessions.get(p.sessionId);
    switch (p.kind) {
      case 'connect-request': {
        if (s || typeof p.sessionId !== 'string') return;
        const ns = new HostSession(this, { sessionId: p.sessionId, peerId: m.from, peerName: p.name || m.fromName, mode: p.mode });
        this.sessions.set(ns.sessionId, ns);
        const ch = await rd.invoke('auth:challenge');
        ns.nonce = ch.nonce;
        rd.send('signal:send', ns.peerId, { kind: 'challenge', sessionId: ns.sessionId, nonce: ch.nonce, salt: ch.salt, hostName: this.state.name });
        // Drop sessions that never authenticate.
        setTimeout(() => { if (ns.state === 'auth') { this.sessions.delete(ns.sessionId); this.render(); } }, 60000);
        break;
      }
      case 'auth': {
        if (!s || s.state !== 'auth' || s.peerId !== m.from) return;
        s.state = 'verifying';
        const res = await rd.invoke('auth:verify', s.peerId, s.nonce, p.response);
        if (!res.ok) {
          rd.send('signal:send', s.peerId, { kind: 'auth-result', sessionId: s.sessionId, ok: false, reason: res.reason });
          s.result = res.reason === 'locked' ? 'blocked (too many attempts)' : 'wrong password';
          s.stop(false);
          return;
        }
        if (s.mode === 'files' && !this.config.allowFiles) {
          rd.send('signal:send', s.peerId, { kind: 'auth-result', sessionId: s.sessionId, ok: false, reason: 'files-disabled' });
          s.result = 'refused (file transfer off)';
          s.stop(false);
          return;
        }
        if (this.config.confirmIncoming) {
          const allowed = await askToAllow(s);
          if (!allowed) {
            rd.send('signal:send', s.peerId, { kind: 'auth-result', sessionId: s.sessionId, ok: false, reason: 'rejected' });
            s.result = 'declined';
            s.stop(false);
            return;
          }
        }
        s.authMethod = res.method;
        rd.send('signal:send', s.peerId, { kind: 'auth-result', sessionId: s.sessionId, ok: true, perms: s.perms });
        try { await s.start(); } catch (err) {
          rlog('host start failed', err.message);
          s.result = `error: ${err.message}`;
          s.stop(true);
        }
        break;
      }
      case 'signal':
        if (s && s.peerId === m.from) s.onSignal(p);
        break;
      case 'bye':
        if (s && s.peerId === m.from) { if (s.connectedAt) s.result = 'ok'; s.stop(false); }
        break;
      default:
    }
  }

  async pollClipboard() {
    const targets = [...this.sessions.values()].filter((s) => s.clipSync && s.state === 'connected');
    if (!targets.length) return;
    const text = await rd.invoke('clipboard:read');
    if (text === this.lastClip) return;
    this.lastClip = text;
    for (const s of targets) s.sendCtl({ t: 'clip', text });
  }

  tickTimers() {
    for (const s of this.sessions.values()) {
      const el = document.querySelector(`[data-sid="${s.sessionId}"] .sess-time`);
      if (el && s.connectedAt) el.textContent = fmtDuration(Date.now() - s.connectedAt);
    }
  }

  render() {
    const card = $('#incoming-card');
    const list = $('#incoming-list');
    const live = [...this.sessions.values()].filter((s) => s.state === 'connecting' || s.state === 'connected');
    card.hidden = live.length === 0;
    // Remove rows for ended sessions.
    for (const row of $$('.sess-row', list)) if (!this.sessions.has(row.dataset.sid)) row.remove();
    for (const s of live) {
      let row = list.querySelector(`[data-sid="${s.sessionId}"]`);
      if (!row) {
        row = h('div', { class: 'sess-row', 'data-sid': s.sessionId },
          h('div', { class: 'sess-head' },
            h('div', { class: 'avatar' }, (s.peerName || '?').slice(0, 1).toUpperCase()),
            h('div', { class: 'sess-who' },
              h('div', { class: 'sess-name' }),
              h('div', { class: 'muted small sess-sub' })),
            h('span', { class: 'sess-time mono' }, '0:00'),
            h('button', { class: 'btn small sess-chat' }, 'Chat & files'),
            h('button', { class: 'btn small sess-ctl' }),
            h('button', { class: 'btn small danger sess-end' }, 'Disconnect')),
          h('div', { class: 'sess-body', hidden: true },
            h('div', { class: 'chat-log' }),
            h('form', { class: 'chat-form' },
              h('input', { class: 'input chat-input', placeholder: 'Type a message…', autocomplete: 'off' }),
              h('button', { class: 'btn primary', type: 'submit' }, 'Send')),
            h('div', { class: 'muted small', style: 'margin-top:10px' }, 'File transfers'),
            h('div', { class: 'xfers' })));
        row.querySelector('.sess-end').addEventListener('click', () => { s.result = 'ok'; s.stop(true); });
        row.querySelector('.sess-ctl').addEventListener('click', () => s.setControl(!s.controlEnabled));
        row.querySelector('.sess-chat').addEventListener('click', () => {
          const body = row.querySelector('.sess-body');
          body.hidden = !body.hidden;
          if (!body.hidden) row.querySelector('.chat-input').focus();
        });
        row.querySelector('.chat-form').addEventListener('submit', (e) => {
          e.preventDefault();
          const inp = row.querySelector('.chat-input');
          s.addChat('me', inp.value.trim());
          inp.value = '';
        });
        s.xferUI = transferListUI(row.querySelector('.xfers'), (id) => s.files.cancel(id));
        for (const t of s._pendingXfers || []) s.xferUI.add(t);
        list.append(row);
        this.renderChat(s);
      }
      row.querySelector('.sess-name').textContent = `${s.peerName} · ${fmtId(s.peerId)}`;
      const modeLabel = { control: 'Remote control', view: 'View only', files: 'File transfer' }[s.mode];
      const status = s.state === 'connected' ? 'connected' : 'connecting…';
      row.querySelector('.sess-sub').textContent = `${modeLabel} · ${status}${s.clipSync ? ' · clipboard sync' : ''}${s.authMethod === 'unattended' ? ' · permanent password' : ''}`;
      const ctlBtn = row.querySelector('.sess-ctl');
      ctlBtn.hidden = s.mode !== 'control' || !this.config.allowControl;
      ctlBtn.textContent = s.controlEnabled ? 'Block input' : 'Allow input';
    }
  }

  renderChat(s) {
    const row = document.querySelector(`[data-sid="${s.sessionId}"]`);
    if (!row) return;
    const log = row.querySelector('.chat-log');
    log.replaceChildren(...s.chat.map((c) => h('div', { class: `msg ${c.who}` }, h('span', { class: 'bubble' }, c.text))));
    log.scrollTop = log.scrollHeight;
    if (s.chat.length && s.chat[s.chat.length - 1].who === 'them') row.querySelector('.sess-body').hidden = false;
  }
}

function askToAllow(s) {
  return new Promise((resolve) => {
    rd.invoke('window:attention');
    let left = 30;
    const timerEl = h('span', {}, String(left));
    const finish = (v) => { clearInterval(iv); closeModal(); resolve(v); };
    openModal(h('div', {},
      h('h2', {}, 'Allow this connection?'),
      h('p', {}, `${s.peerName} (${fmtId(s.peerId)}) entered the correct password and wants to ${s.mode === 'files' ? 'transfer files with' : s.mode === 'view' ? 'view' : 'control'} this computer.`),
      h('p', { class: 'muted small' }, 'Declining in ', timerEl, ' s.'),
      h('div', { class: 'modal-actions' },
        h('button', { class: 'btn', onclick: () => finish(false) }, 'Decline'),
        h('button', { class: 'btn primary', onclick: () => finish(true) }, 'Allow'))));
    const iv = setInterval(() => { left -= 1; timerEl.textContent = String(left); if (left <= 0) finish(false); }, 1000);
  });
}
