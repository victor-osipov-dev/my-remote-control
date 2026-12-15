#!/usr/bin/env node
'use strict';

/*
 * TailRemote Relay Gateway
 * ------------------------
 * Exposes a stock TailRemote host (Direct Network mode, e.g. http://127.0.0.1:7444)
 * through a public HTTPS domain without a VPN on the viewer device.
 *
 * How it works:
 *   - The host's HTTP API is reached over a private reverse tunnel (SSH -R or similar).
 *   - For every WebRTC session the gateway allocates a pair of public UDP sockets on
 *     the relay server and rewrites the SDP ICE candidates:
 *         browser offer  -> host sees candidate <PUBLIC_IP>:<portA>
 *         host answer    -> browser sees candidate <PUBLIC_IP>:<portB>
 *   - All STUN/DTLS/SRTP/SCTP packets are forwarded transparently between the two
 *     sockets. No WebRTC termination or transcoding happens on the relay.
 *   - The host keeps doing capture, encoding and input injection exactly as in LAN
 *     mode; Tailscale and Direct Network modes are unaffected.
 *
 * Configuration (environment):
 *   LISTEN_HOST       Bind address for HTTP gateway (default 127.0.0.1)
 *   LISTEN_PORT       HTTP gateway port (default 8787)
 *   UPSTREAM_HOST     TailRemote host HTTP address (default 127.0.0.1)
 *   UPSTREAM_PORT     TailRemote host Direct port (default 7444)
 *   PUBLIC_IP         Public IPv4 address of this relay server (required in prod)
 *   RELAY_BIND_IP     UDP bind address (default 0.0.0.0)
 *   RELAY_PORT_START  First UDP port for relay pairs (default 40000)
 *   RELAY_PORT_COUNT  Number of UDP ports available (default 256, 128 pairs)
 *   SESSION_IDLE_MS   Drop an unused allocation after this time (default 300000)
 *   MAX_SESSIONS      Maximum concurrent relay sessions (default 16)
 *   DEBUG             Set to 1 for verbose logging
 */

const http = require('http');
const dgram = require('dgram');

const cfg = {
  listenHost: process.env.LISTEN_HOST || '127.0.0.1',
  listenPort: Number(process.env.LISTEN_PORT || 8787),
  upstreamHost: process.env.UPSTREAM_HOST || '127.0.0.1',
  upstreamPort: Number(process.env.UPSTREAM_PORT || 7444),
  publicIp: process.env.PUBLIC_IP || '',
  relayBindIp: process.env.RELAY_BIND_IP || '0.0.0.0',
  relayPortStart: Number(process.env.RELAY_PORT_START || 40000),
  relayPortCount: Number(process.env.RELAY_PORT_COUNT || 256),
  sessionIdleMs: Number(process.env.SESSION_IDLE_MS || 300000),
  maxSessions: Number(process.env.MAX_SESSIONS || 16),
  debug: process.env.DEBUG === '1',
};

if (!cfg.publicIp) {
  console.error('PUBLIC_IP is required');
  process.exit(1);
}

const log = (...args) => console.log(new Date().toISOString(), ...args);
const dbg = (...args) => { if (cfg.debug) console.log(new Date().toISOString(), '[debug]', ...args); };

// ---------------------------------------------------------------------------
// SDP candidate rewriting
// ---------------------------------------------------------------------------

const RELAY_CANDIDATE_FOUNDATION = 'tailremote-relay1';
const RELAY_CANDIDATE_PRIORITY = 2130706431; // max host candidate priority

function relayCandidateLine(ip, port) {
  return `a=candidate:${RELAY_CANDIDATE_FOUNDATION} 1 udp ${RELAY_CANDIDATE_PRIORITY} ${ip} ${port} typ host generation 0`;
}

/**
 * Replace all ICE candidates in an SDP blob with a single relay candidate in
 * every media section. Keeps ufrag/pwd/fingerprint/setup/codecs untouched.
 */
function patchSdp(sdp, ip, port) {
  if (typeof sdp !== 'string' || !sdp.length) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = /\r?\n$/.test(sdp);
  const lines = sdp.split(/\r?\n/);
  if (hadTrailingNewline) lines.pop();

  // Drop every existing candidate line (host, srflx, relay, TCP, mDNS...).
  const cleaned = [];
  for (const line of lines) {
    if (/^a=candidate:/i.test(line)) continue;
    cleaned.push(line);
  }

  // Find media sections ("m=" lines) and insert one candidate per section.
  const starts = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (/^m=/.test(cleaned[i])) starts.push(i);
  }
  const out = [];
  if (starts.length === 0) {
    // Session-level SDP (unusual for WebRTC): append candidate at the end.
    out.push(...cleaned, relayCandidateLine(ip, port));
  } else {
    // Preface before first m=.
    out.push(...cleaned.slice(0, starts[0]));
    for (let s = 0; s < starts.length; s++) {
      const start = starts[s];
      const end = s + 1 < starts.length ? starts[s + 1] : cleaned.length;
      const section = cleaned.slice(start, end);
      let insertAt = -1;
      for (let i = 0; i < section.length; i++) {
        if (/^a=end-of-candidates/i.test(section[i])) { insertAt = i; break; }
      }
      if (insertAt < 0) {
        // Insert before a=setup / a=mid if present, otherwise at section end.
        for (let i = 0; i < section.length; i++) {
          if (/^a=(setup|mid):/i.test(section[i])) { insertAt = i; break; }
        }
      }
      if (insertAt < 0) insertAt = section.length;
      const cand = relayCandidateLine(ip, port);
      out.push(...section.slice(0, insertAt), cand, ...section.slice(insertAt));
    }
  }

  let result = out.join(eol);
  if (hadTrailingNewline) result += eol;
  return result;
}

// ---------------------------------------------------------------------------
// UDP relay allocations
// ---------------------------------------------------------------------------

const allocations = new Map();       // sessionID -> RelayAllocation
const usedPorts = new Set();         // numbers currently bound
let nextPortCursor = 0;

class RelayAllocation {
  constructor(portA, portB, sockA, sockB) {
    this.portA = portA; // host-facing
    this.portB = portB; // browser-facing
    this.sockA = sockA;
    this.sockB = sockB;
    this.host = null;    // { address, port }
    this.browser = null; // { address, port }
    this.sessionId = null;
    this.lastActivity = Date.now();
    this.packetsAtoB = 0;
    this.packetsBtoA = 0;
    this.bytesAtoB = 0;
    this.bytesBtoA = 0;
    this.closed = false;
    this.loggedHost = false;
    this.loggedBrowser = false;

    sockA.on('message', (msg, rinfo) => this.onHostMessage(msg, rinfo));
    sockB.on('message', (msg, rinfo) => this.onBrowserMessage(msg, rinfo));
    sockA.on('error', (err) => dbg('sockA error', this.portA, err.message));
    sockB.on('error', (err) => dbg('sockB error', this.portB, err.message));
  }

  onHostMessage(msg, rinfo) {
    if (this.closed) return;
    this.lastActivity = Date.now();
    // The host's STUN checks are the first packets arriving on port A. NAT
    // mapping stays stable for the lifetime of the session; if it changes we
    // follow the latest source.
    if (!this.host || this.host.address !== rinfo.address || this.host.port !== rinfo.port) {
      this.host = { address: rinfo.address, port: rinfo.port };
      if (!this.loggedHost) {
        this.loggedHost = true;
        log(`relay #${this.portA}: host registered from ${rinfo.address}:${rinfo.port}`);
      }
    }
    if (this.browser) {
      this.packetsAtoB++;
      this.bytesAtoB += msg.length;
      this.sockB.send(msg, this.browser.port, this.browser.address, () => {});
    }
  }

  onBrowserMessage(msg, rinfo) {
    if (this.closed) return;
    this.lastActivity = Date.now();
    if (!this.browser || this.browser.address !== rinfo.address || this.browser.port !== rinfo.port) {
      this.browser = { address: rinfo.address, port: rinfo.port };
      if (!this.loggedBrowser) {
        this.loggedBrowser = true;
        log(`relay #${this.portA}: viewer registered from ${rinfo.address}:${rinfo.port}`);
      }
    }
    if (this.host) {
      this.packetsBtoA++;
      this.bytesBtoA += msg.length;
      this.sockA.send(msg, this.host.port, this.host.address, () => {});
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    usedPorts.delete(this.portA);
    usedPorts.delete(this.portB);
    if (this.sessionId && allocations.get(this.sessionId) === this) {
      allocations.delete(this.sessionId);
    }
    try { this.sockA.close(); } catch {}
    try { this.sockB.close(); } catch {}
    dbg(`relay #${this.portA}/#${this.portB} closed (A->B ${this.packetsAtoB} pkts, B->A ${this.packetsBtoA} pkts)`);
  }
}

function bindUdp(port) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: false });
    const onError = (err) => {
      sock.removeListener('listening', onListening);
      try { sock.close(); } catch {}
      reject(err);
    };
    const onListening = () => {
      sock.removeListener('error', onError);
      resolve(sock);
    };
    sock.once('error', onError);
    sock.once('listening', onListening);
    sock.bind(port, cfg.relayBindIp);
  });
}

async function allocateRelay() {
  if (allocations.size >= cfg.maxSessions) {
    throw new Error('relay session limit reached');
  }
  const pairCount = Math.floor(cfg.relayPortCount / 2);
  if (pairCount < 1) throw new Error('RELAY_PORT_COUNT must be at least 2');
  for (let attempt = 0; attempt < pairCount; attempt++) {
    const idx = (nextPortCursor + attempt) % pairCount;
    const portA = cfg.relayPortStart + idx * 2;
    const portB = portA + 1;
    if (usedPorts.has(portA) || usedPorts.has(portB)) continue;
    if (portB > 65535) continue;
    usedPorts.add(portA);
    usedPorts.add(portB);
    let sockA = null;
    let sockB = null;
    try {
      sockA = await bindUdp(portA);
      sockB = await bindUdp(portB);
    } catch (err) {
      if (sockA) { try { sockA.close(); } catch {} }
      if (sockB) { try { sockB.close(); } catch {} }
      usedPorts.delete(portA);
      usedPorts.delete(portB);
      continue;
    }
    nextPortCursor = (idx + 1) % pairCount;
    const alloc = new RelayAllocation(portA, portB, sockA, sockB);
    log(`relay allocated: host port ${portA}, viewer port ${portB}`);
    return alloc;
  }
  throw new Error('no free UDP relay ports');
}

// Expire idle sessions (for example if a browser tab vanished without DELETE).
setInterval(() => {
  const now = Date.now();
  for (const alloc of [...allocations.values()]) {
    if (now - alloc.lastActivity > cfg.sessionIdleMs) {
      log(`relay #${alloc.portA}: idle for ${Math.round((now - alloc.lastActivity) / 1000)}s, closing`);
      alloc.close();
    }
  }
}, 30000).unref();

// ---------------------------------------------------------------------------
// HTTP proxying with SDP patching
// ---------------------------------------------------------------------------

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function filterHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function forwardRequest(method, path, headers, bodyBuffer) {
  return new Promise((resolve, reject) => {
    const outHeaders = filterHeaders(headers);
    outHeaders['host'] = headers['host'];
    if (bodyBuffer) outHeaders['content-length'] = String(bodyBuffer.length);
    else delete outHeaders['content-length'];
    const upstream = http.request({
      host: cfg.upstreamHost,
      port: cfg.upstreamPort,
      method,
      path,
      headers: outHeaders,
      timeout: 0,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      });
      res.on('error', reject);
    });
    upstream.on('error', reject);
    upstream.on('timeout', () => { upstream.destroy(new Error('upstream timeout')); });
    if (bodyBuffer) upstream.end(bodyBuffer);
    else upstream.end();
  });
}

function sendJsonResponse(res, status, headers, json, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(json), 'utf8');
  const outHeaders = filterHeaders(headers);
  delete outHeaders['content-length'];
  delete outHeaders['content-encoding'];
  Object.assign(outHeaders, extraHeaders, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
  });
  if (!res.headersSent) {
    res.writeHead(status, outHeaders);
    res.end(body);
  }
}

function parseJson(buffer) {
  try { return JSON.parse(buffer.toString('utf8')); } catch { return null; }
}

function sendError(res, status, message) {
  if (res.headersSent) { res.end(); return; }
  const body = Buffer.from(JSON.stringify({ error: message }));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length });
  res.end(body);
}

function sessionIdFromPath(urlPath) {
  const m = /^\/api\/sessions\/([^/?#]+)/.exec(urlPath);
  return m ? decodeURIComponent(m[1]) : null;
}

function pathOnly(urlPath) {
  const q = urlPath.indexOf('?');
  return q >= 0 ? urlPath.slice(0, q) : urlPath;
}

// Start at a random UDP port pair so allocations are less predictable.
const pairCountInit = Math.max(1, Math.floor(cfg.relayPortCount / 2));
nextPortCursor = Math.floor(Math.random() * pairCountInit);

const server = http.createServer(async (req, res) => {
  const urlPath = req.url || '/';
  const pathname = pathOnly(urlPath);
  const method = (req.method || 'GET').toUpperCase();

  try {
    // ---- POST /api/offer : new WebRTC session -----------------------------
    if (method === 'POST' && pathname === '/api/offer') {
      const raw = await readBody(req);
      const offer = parseJson(raw);
      if (!offer || typeof offer !== 'object' || typeof offer.sdp !== 'string') {
        // Let the host produce its normal validation error.
        const up = await forwardRequest(method, urlPath, req.headers, raw);
        return sendRawCollected(res, up);
      }
      let alloc;
      try {
        alloc = await allocateRelay();
      } catch (err) {
        return sendError(res, 503, `Relay capacity exhausted: ${err.message}`);
      }
      const originalSdp = offer.sdp;
      offer.sdp = patchSdp(originalSdp, cfg.publicIp, alloc.portA);
      const patchedBody = Buffer.from(JSON.stringify(offer), 'utf8');
      let up;
      try {
        up = await forwardRequest(method, urlPath, req.headers, patchedBody);
      } catch (err) {
        alloc.close();
        return sendError(res, 502, `Host unreachable: ${err.message}`);
      }
      const answer = parseJson(up.body);
      if (up.status >= 200 && up.status < 300 && answer && typeof answer === 'object' &&
          typeof answer.sdp === 'string' && typeof answer.sessionID === 'string') {
        answer.sdp = patchSdp(answer.sdp, cfg.publicIp, alloc.portB);
        const old = allocations.get(answer.sessionID);
        if (old && old !== alloc) old.close();
        alloc.sessionId = answer.sessionID;
        allocations.set(answer.sessionID, alloc);
        log(`session ${answer.sessionID}: host ${cfg.publicIp}:${alloc.portA} <-> viewer ${cfg.publicIp}:${alloc.portB}`);
        return sendJsonResponse(res, up.status, up.headers, answer);
      }
      alloc.close();
      return sendRawCollected(res, up);
    }

    // ---- POST /api/sessions/{id}/audio : late audio renegotiation ---------
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/audio$/.test(pathname)) {
      const sid = sessionIdFromPath(pathname);
      const raw = await readBody(req);
      const payload = parseJson(raw);
      const alloc = allocations.get(sid);
      if (!alloc || !payload || typeof payload !== 'object' || typeof payload.sdp !== 'string') {
        const up = await forwardRequest(method, urlPath, req.headers, raw);
        return sendRawCollected(res, up);
      }
      payload.sdp = patchSdp(payload.sdp, cfg.publicIp, alloc.portA);
      const patchedBody = Buffer.from(JSON.stringify(payload), 'utf8');
      let up;
      try {
        up = await forwardRequest(method, urlPath, req.headers, patchedBody);
      } catch (err) {
        return sendError(res, 502, `Host unreachable: ${err.message}`);
      }
      const answer = parseJson(up.body);
      if (up.status >= 200 && up.status < 300 && answer && typeof answer === 'object' &&
          typeof answer.sdp === 'string') {
        answer.sdp = patchSdp(answer.sdp, cfg.publicIp, alloc.portB);
        return sendJsonResponse(res, up.status, up.headers, answer);
      }
      return sendRawCollected(res, up);
    }

    // ---- Streaming proxy for every other endpoint -------------------------
    const upReq = http.request({
      host: cfg.upstreamHost,
      port: cfg.upstreamPort,
      method,
      path: urlPath,
      headers: (() => {
        const h = filterHeaders(req.headers);
        h['host'] = req.headers['host'];
        return h;
      })(),
    }, (upRes) => {
      if (res.writableEnded || res.destroyed) return;
      const headers = filterHeaders(upRes.headers);
      res.writeHead(upRes.statusCode || 502, headers);
      upRes.pipe(res);
      upRes.on('error', () => { try { res.end(); } catch {} });
    });
    upReq.on('error', (err) => {
      if (!res.headersSent) sendError(res, 502, `Host unreachable: ${err.message}`);
      else try { res.end(); } catch {}
    });
    req.on('aborted', () => upReq.destroy());
    req.pipe(upReq);

    if (method === 'DELETE' && /^\/api\/sessions\/[^/]+$/.test(pathname)) {
      res.once('finish', () => {
        const sid = sessionIdFromPath(pathname);
        const alloc = sid && allocations.get(sid);
        if (alloc) {
          // Grace delay so final packets from the browser/host are not cut off.
          setTimeout(() => { if (allocations.get(sid) === alloc) alloc.close(); }, 3000);
        }
      });
    }
  } catch (err) {
    log('request error:', err.message);
    if (!res.headersSent) sendError(res, 500, err.message);
    else try { res.end(); } catch {}
  }
});

function sendRawCollected(res, up) {
  const headers = filterHeaders(up.headers);
  headers['content-length'] = String(up.body.length);
  delete headers['content-encoding'];
  res.writeHead(up.status, headers);
  res.end(up.body);
}

// Local-only diagnostics endpoint (not proxied to the host).
const diagServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, allocations: allocations.size, uptime: process.uptime() }));
    return;
  }
  res.writeHead(404);
  res.end();
});
if (process.env.DIAG_PORT) {
  diagServer.listen(Number(process.env.DIAG_PORT), '127.0.0.1', () => {
    log(`diagnostics on 127.0.0.1:${process.env.DIAG_PORT}`);
  });
}

server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
});

server.listen(cfg.listenPort, cfg.listenHost, () => {
  log(`TailRemote Relay Gateway listening on http://${cfg.listenHost}:${cfg.listenPort}`);
  log(`upstream host http://${cfg.upstreamHost}:${cfg.upstreamPort}`);
  log(`public relay candidate ${cfg.publicIp}, UDP ${cfg.relayPortStart}-${cfg.relayPortStart + cfg.relayPortCount - 1} on ${cfg.relayBindIp}`);
});

process.on('SIGINT', () => { for (const a of allocations.values()) a.close(); process.exit(0); });
process.on('SIGTERM', () => { for (const a of allocations.values()) a.close(); process.exit(0); });

module.exports = { patchSdp, allocateRelay, cfg };
