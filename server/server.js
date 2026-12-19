'use strict';
/**
 * RelayDesk signaling server.
 *
 * It only brokers IDs and relays small signaling messages (auth challenge,
 * SDP offers/answers, ICE candidates). Screen, input, chat and file data flow
 * peer-to-peer over an encrypted WebRTC connection and never touch this server.
 *
 * Run standalone:  node server/server.js   (PORT, HOST env vars optional)
 * Or embedded by the desktop app (Settings → "Run built-in server").
 */
const http = require('http');
const { WebSocketServer } = require('ws');
const { createIceProvider } = require('./ice');

function startServer({ port = 8787, host = '0.0.0.0', log = console.log, env = process.env } = {}) {
  const peers = new Map(); // id -> { ws, name }
  const ice = createIceProvider(env, log);

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ service: 'relaydesk-signal', online: peers.size, relay: ice.mode }));
  });

  const wss = new WebSocketServer({ server, maxPayload: 512 * 1024 });

  const send = (ws, msg) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  };

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.peerId = null;
    ws.tokens = 400;
    ws.lastRefill = Date.now();
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (raw) => {
      // Token-bucket rate limit: ~200 messages/s sustained per socket.
      const now = Date.now();
      ws.tokens = Math.min(400, ws.tokens + (now - ws.lastRefill) * 0.2);
      ws.lastRefill = now;
      if (ws.tokens < 1) return;
      ws.tokens -= 1;

      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'register': {
          const id = String(msg.id || '');
          if (!/^[1-9]\d{8}$/.test(id)) return send(ws, { type: 'register-failed', reason: 'invalid-id' });
          const existing = peers.get(id);
          if (existing && existing.ws !== ws && existing.ws.readyState === 1) {
            return send(ws, { type: 'register-failed', reason: 'id-taken' });
          }
          if (ws.peerId && ws.peerId !== id) peers.delete(ws.peerId);
          ws.peerId = id;
          peers.set(id, { ws, name: String(msg.name || '').slice(0, 64) });
          ice.get(id).then((iceServers) => send(ws, { type: 'registered', id, iceServers, relay: ice.mode }));
          return undefined;
        }
        case 'ice': {
          // Fresh relay credentials, requested before each session.
          if (!ws.peerId) return;
          ice.get(ws.peerId).then((iceServers) => send(ws, { type: 'ice', iceServers, relay: ice.mode }));
          return;
        }
        case 'relay': {
          if (!ws.peerId) return;
          const to = String(msg.to || '');
          const target = peers.get(to);
          const sessionId = msg.payload && msg.payload.sessionId;
          if (!target || target.ws.readyState !== 1) {
            return send(ws, { type: 'relay-error', to, reason: 'offline', sessionId });
          }
          // "from" is stamped by the server, so peers cannot spoof another ID.
          return send(target.ws, {
            type: 'relay',
            from: ws.peerId,
            fromName: (peers.get(ws.peerId) || {}).name || '',
            payload: msg.payload,
          });
        }
        case 'presence': {
          const ids = Array.isArray(msg.ids) ? msg.ids.slice(0, 500) : [];
          const online = {};
          for (const id of ids) {
            const p = peers.get(String(id));
            online[id] = !!(p && p.ws.readyState === 1);
          }
          return send(ws, { type: 'presence', online });
        }
        case 'ping':
          return send(ws, { type: 'pong', t: msg.t });
        default:
      }
    });

    ws.on('close', () => {
      const p = ws.peerId && peers.get(ws.peerId);
      if (p && p.ws === ws) peers.delete(ws.peerId);
    });
    ws.on('error', () => {});
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, 30000);

  return new Promise((resolve, reject) => {
    server.once('error', (err) => { clearInterval(heartbeat); ice.close(); reject(err); });
    server.listen(port, host, () => {
      log(`RelayDesk signaling server listening on ws://${host}:${port}`);
      resolve({
        port,
        close: () => { clearInterval(heartbeat); ice.close(); wss.close(); server.close(); },
      });
    });
  });
}

module.exports = { startServer };

if (require.main === module) {
  startServer({
    port: Number(process.env.PORT) || 8787,
    host: process.env.HOST || '0.0.0.0',
  }).catch((err) => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
}
