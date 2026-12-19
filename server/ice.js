'use strict';
/**
 * Hands clients the ICE servers (STUN + TURN relay) they need to connect
 * across different private networks. TURN credentials are short-lived and
 * minted per client, so no relay password is ever built into the app.
 *
 * Pick one relay source with environment variables:
 *
 *   Cloudflare TURN (managed, global anycast):
 *     CF_TURN_KEY_ID, CF_TURN_API_TOKEN
 *
 *   coturn with shared secret (use-auth-secret / static-auth-secret):
 *     TURN_SECRET, TURN_URLS=turn:turn.example.com:3478,turns:turn.example.com:5349
 *
 *   Any TURN server with a fixed user:
 *     TURN_URLS, TURN_USERNAME, TURN_PASSWORD
 *
 *   Built-in relay (pure JS, fine for small setups; needs `npm i node-turn`):
 *     TURN_BUILTIN=1, TURN_EXTERNAL_IP=<public IP>, TURN_PORT=3478,
 *     TURN_RELAY_IP=<local IP to bind relay sockets>, TURN_MIN_PORT, TURN_MAX_PORT
 *
 *   STUN_URLS overrides the default public STUN servers.
 *   TURN_TTL is the credential lifetime in seconds (default 86400).
 */
const crypto = require('crypto');

const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

function createIceProvider(env = process.env, log = console.log) {
  const ttl = Math.min(172800, Math.max(600, Number(env.TURN_TTL) || 86400));
  const stun = list(env.STUN_URLS || 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302');
  const stunEntry = stun.length ? [{ urls: stun }] : [];

  // --- Cloudflare ---------------------------------------------------------
  if (env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) {
    let cache = null; // { at, servers }
    const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.CF_TURN_KEY_ID)}/credentials/generate-ice-servers`;
    log('ICE: Cloudflare TURN');
    return {
      mode: 'cloudflare',
      async get() {
        // Reuse one credential set for an hour to stay well under rate limits.
        if (cache && Date.now() - cache.at < 3600_000) return cache.servers;
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ttl }),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = await res.json();
          let servers = Array.isArray(body.iceServers) ? body.iceServers : [body.iceServers];
          // Browsers block port 53; drop such URLs if they ever appear.
          servers = servers.map((s) => ({ ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }));
          cache = { at: Date.now(), servers };
          return servers;
        } catch (e) {
          log('ICE: Cloudflare credential request failed:', e.message);
          return cache ? cache.servers : stunEntry;
        }
      },
      close() {},
    };
  }

  // --- coturn shared secret (TURN REST API) -------------------------------
  if (env.TURN_SECRET && env.TURN_URLS) {
    const urls = list(env.TURN_URLS);
    log('ICE: TURN with shared secret ->', urls.join(' '));
    return {
      mode: 'turn-secret',
      async get(peerId) {
        const username = `${Math.floor(Date.now() / 1000) + ttl}:${peerId || 'rd'}`;
        const credential = crypto.createHmac('sha1', env.TURN_SECRET).update(username).digest('base64');
        return [...stunEntry, { urls, username, credential }];
      },
      close() {},
    };
  }

  // --- static TURN user ---------------------------------------------------
  if (env.TURN_URLS && env.TURN_USERNAME) {
    const urls = list(env.TURN_URLS);
    log('ICE: TURN with fixed user ->', urls.join(' '));
    return {
      mode: 'turn-static',
      async get() { return [...stunEntry, { urls, username: env.TURN_USERNAME, credential: env.TURN_PASSWORD || '' }]; },
      close() {},
    };
  }

  // --- built-in relay (node-turn) -----------------------------------------
  if (env.TURN_BUILTIN === '1') {
    let Turn;
    try { Turn = require('node-turn'); } catch {
      log('ICE: TURN_BUILTIN=1 but node-turn is not installed (npm i node-turn). Running with STUN only.');
      return { mode: 'stun', async get() { return stunEntry; }, close() {} };
    }
    const port = Number(env.TURN_PORT) || 3478;
    const host = env.TURN_EXTERNAL_IP || env.PUBLIC_HOST;
    if (!host) log('ICE: set TURN_EXTERNAL_IP to this server\'s public IP so clients can reach the relay.');
    const opts = {
      authMech: 'long-term',
      credentials: {},
      listeningPort: port,
      realm: env.TURN_REALM || 'relaydesk',
      debugLevel: env.TURN_DEBUG || 'OFF',
      minPort: Number(env.TURN_MIN_PORT) || 49160,
      maxPort: Number(env.TURN_MAX_PORT) || 49200,
    };
    if (env.TURN_RELAY_IP) opts.relayIps = [env.TURN_RELAY_IP];
    if (env.TURN_EXTERNAL_IP) opts.externalIps = env.TURN_EXTERNAL_IP;
    const turn = new Turn(opts);
    turn.start();
    const issued = new Map(); // username -> expiry
    const sweep = setInterval(() => {
      const now = Date.now();
      for (const [u, exp] of issued) if (exp < now) { turn.removeUser(u); issued.delete(u); }
    }, 60_000);
    log(`ICE: built-in TURN relay on UDP/TCP ${port} (advertised as ${host || 'localhost'})`);
    return {
      mode: 'builtin',
      async get(peerId) {
        const username = `${Date.now().toString(36)}-${peerId || 'rd'}`;
        const credential = crypto.randomBytes(18).toString('base64url');
        turn.addUser(username, credential);
        issued.set(username, Date.now() + ttl * 1000);
        const h = host || '127.0.0.1';
        return [...stunEntry, { urls: [`turn:${h}:${port}?transport=udp`, `turn:${h}:${port}?transport=tcp`], username, credential }];
      },
      close() { clearInterval(sweep); try { turn.stop(); } catch { /* ignore */ } },
    };
  }

  log('ICE: STUN only (no TURN relay configured). Computers behind strict NATs may fail to connect.');
  return { mode: 'stun', async get() { return stunEntry; }, close() {} };
}

module.exports = { createIceProvider };
