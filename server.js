// Skyline Spike — dedicated authoritative multiplayer server.
//
// One process: HTTP (health, metrics, session tokens, the test client) plus WebSocket
// game traffic on /ws. Match state lives in memory and is owned entirely by this process.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/config.js';
import { createLogger } from './src/log.js';
import { Metrics } from './src/metrics.js';
import { createAuth } from './src/auth.js';
import { attachWebSocket } from './src/ws.js';
import { RoomManager } from './src/rooms.js';
import { PROTOCOL_VERSION } from './src/protocol.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig();
const log = createLogger({ logLevel: cfg.logLevel });
const metrics = new Metrics();
metrics.timings.tickHzTarget = cfg.tickHz;
const auth = createAuth({ secret: cfg.serverSecret, ttlSeconds: cfg.tokenTtlSeconds });
const rooms = new RoomManager({ cfg, log, metrics, auth });

if (auth.ephemeral) {
  log.warn('ephemeral_secret', {
    message: 'SERVER_SECRET is not set; session tokens will not survive a restart',
  });
}

// ------------------------------------------------------------------ HTTP

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function json(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function originAllowed(origin) {
  if (!origin) return true; // WebView file:// and native clients send no Origin
  if (origin === 'null') return true;
  if (cfg.allowedOrigins.includes('*')) return true;
  return cfg.allowedOrigins.includes(origin);
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

function serveStatic(req, res, urlPath) {
  if (!cfg.serveClient) {
    json(res, 404, { error: 'not_found' });
    return;
  }
  const rel = urlPath === '/' ? 'play.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const full = path.join(HERE, 'client', rel);
  if (!full.startsWith(path.join(HERE, 'client'))) {
    json(res, 403, { error: 'forbidden' });
    return;
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
}

// ---------------------------------------------------------------- auto update
// Two fixed paths, no build directories: /update/manifest.json and
// /update/skyline-spike.apk. tools/publish-apk.mjs writes both, replacing the
// single APK each time. The manifest is corrected against the file on disk, so
// the hash it advertises is always the hash of the bytes we serve.
const UPDATE_DIR = process.env.UPDATE_DIR ? path.resolve(process.env.UPDATE_DIR) : path.join(HERE, 'update');
const APK_FILE = 'skyline-spike.apk';
const APK_PATH = path.join(UPDATE_DIR, APK_FILE);
const MANIFEST_PATH = path.join(UPDATE_DIR, 'manifest.json');
let apkCache = { mtimeMs: 0, md5: null, size: null };

function apkFacts() {
  let st;
  try {
    st = fs.statSync(APK_PATH);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (apkCache.mtimeMs !== st.mtimeMs) {
    apkCache = {
      mtimeMs: st.mtimeMs,
      md5: crypto.createHash('md5').update(fs.readFileSync(APK_PATH)).digest('hex'),
      size: st.size,
    };
  }
  return { md5: apkCache.md5, size: apkCache.size, mtimeMs: st.mtimeMs };
}

function updateManifest(origin) {
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  } catch {
    meta = {};
  }
  const apk = apkFacts();
  return {
    versionCode: Number.isFinite(meta.versionCode) ? meta.versionCode : 0,
    versionName: typeof meta.versionName === 'string' ? meta.versionName : '0.0.0',
    apkMd5: apk ? apk.md5 : null,
    apkSize: apk ? apk.size : null,
    note: typeof meta.note === 'string' ? meta.note : '',
    apkUrl: `${origin}/update/${APK_FILE}`,
    updatedAt: apk ? new Date(apk.mtimeMs).toISOString() : null,
    published: !!apk,
  };
}

const server = http.createServer(async (req, res) => {
  metrics.inc('http_requests');
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }

  if (url.pathname === '/health' || url.pathname === '/ready') {
    const snap = metrics.snapshot();
    const ok = true;
    json(res, 200, {
      status: ok ? 'ok' : 'degraded',
      version: PROTOCOL_VERSION,
      uptimeSec: snap.uptimeSec,
      rooms: snap.gauges.rooms,
      players: snap.gauges.players,
      liveMatches: snap.gauges.matches,
      tickHz: cfg.tickHz,
      snapshotHz: cfg.snapshotHz,
      lastTickMs: snap.timings.lastTickMs,
      memoryMb: snap.memoryMb,
    });
    return;
  }

  if (url.pathname === '/metrics') {
    const snap = metrics.snapshot();
    if (url.searchParams.get('format') === 'prometheus') {
      const text = metrics.prometheus();
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      res.end(text);
      return;
    }
    json(res, 200, snap);
    return;
  }

  if (url.pathname === '/auth/session') {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed' }, CORS);
      return;
    }
    if (!originAllowed(req.headers.origin)) {
      json(res, 403, { error: 'origin_not_allowed' }, CORS);
      return;
    }
    let name = 'player';
    try {
      const raw = await readBody(req);
      if (raw) {
        const body = JSON.parse(raw);
        if (body && typeof body.name === 'string') name = body.name.slice(0, 24);
      }
    } catch {
      // A missing or malformed body is fine: the name is cosmetic.
    }
    const issued = auth.issue({ name });
    json(res, 200, { token: issued.token, expiresAt: issued.expiresAt, protocol: PROTOCOL_VERSION }, CORS);
    return;
  }

  if (url.pathname === '/update/manifest.json' || url.pathname === '/update' || url.pathname === '/update/') {
    const origin = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host || 'volley-mp.onrender.com'}`;
    json(res, 200, updateManifest(origin), CORS);
    return;
  }

  if (url.pathname === `/update/${APK_FILE}`) {
    const apk = apkFacts();
    if (!apk) {
      json(res, 404, { error: 'no_build_published', hint: 'run tools/publish-apk.mjs with a built APK' }, CORS);
      return;
    }
    res.writeHead(200, {
      ...CORS,
      'content-type': 'application/vnd.android.package-archive',
      'content-length': apk.size,
      'cache-control': 'no-cache',
      'content-disposition': `attachment; filename="${APK_FILE}"`,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(APK_PATH).pipe(res);
    return;
  }

  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === '/info') {
    json(res, 200, {
      service: 'volley-mp',
      protocol: PROTOCOL_VERSION,
      websocket: '/ws',
      updateManifest: '/update/manifest.json',
      updateApk: `/update/${APK_FILE}`,
      tickHz: cfg.tickHz,
      snapshotHz: cfg.snapshotHz,
      maxRooms: cfg.maxRooms,
      teamSize: cfg.teamSize,
      limits: {
        maxPayloadBytes: cfg.maxPayloadBytes,
        inputRatePerSec: cfg.inputRatePerSec,
        connectionsPerIp: cfg.maxConnectionsPerIp,
      },
    });
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, url.pathname);
    return;
  }

  json(res, 404, { error: 'not_found' });
});

// ------------------------------------------------------------------ WebSocket

const perIp = new Map();
const openConnections = new Set();

attachWebSocket(server, {
  path: '/ws',
  maxPayload: cfg.maxPayloadBytes,
  maxBuffered: cfg.maxBufferedBytes,
  onConnection(conn, req) {
    if (!originAllowed(conn.origin)) {
      log.warn('ws_origin_rejected', { ip: conn.remote, origin: conn.origin });
      conn.close(4003, 'origin not allowed');
      return;
    }
    const ip = conn.remote || 'unknown';
    const count = perIp.get(ip) || 0;
    if (count >= cfg.maxConnectionsPerIp) {
      metrics.inc('rate_limited');
      log.warn('ws_ip_limit', { ip, count });
      conn.close(4004, 'too many connections');
      return;
    }
    perIp.set(ip, count + 1);
    openConnections.add(conn);
    metrics.inc('ws_opened');
    metrics.set('connected', metrics.gauges.connected + 1);
    conn.id = `c-${Math.random().toString(36).slice(2, 10)}`;
    log.info('ws_open', { conn: conn.id, ip });

    conn.on('message', (raw) => {
      try {
        rooms.onMessage(conn, raw);
      } catch (err) {
        log.error('message_handler_error', { conn: conn.id, error: String(err && err.stack ? err.stack : err) });
        conn.close(1011, 'internal error');
      }
    });

    conn.on('close', (code) => {
      openConnections.delete(conn);
      metrics.inc('ws_closed');
      metrics.set('connected', Math.max(0, metrics.gauges.connected - 1));
      const n = (perIp.get(ip) || 1) - 1;
      if (n <= 0) perIp.delete(ip);
      else perIp.set(ip, n);
      log.info('ws_close', { conn: conn.id, ip, code });
      try {
        rooms.onDisconnect(conn);
      } catch (err) {
        log.error('disconnect_handler_error', { conn: conn.id, error: String(err) });
      }
    });

    conn.send(
      JSON.stringify({
        t: 'hello_required',
        protocol: PROTOCOL_VERSION,
        serverTime: Date.now(),
        auth: '/auth/session',
      })
    );
  },
});

// ------------------------------------------------------------------ loop

const dt = 1 / cfg.tickHz;
const intervalMs = 1000 / cfg.tickHz;
let last = process.hrtime.bigint();

function tickOnce() {
  const start = process.hrtime.bigint();
  const now = Date.now();
  try {
    rooms.tick(dt, now);
  } catch (err) {
    log.error('tick_error', { error: String(err && err.stack ? err.stack : err) });
  }
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  metrics.observeTick(ms);
  if (ms > intervalMs * 2.5) {
    metrics.inc('tick_lag_events');
    log.warn('tick_lag', { ms: Math.round(ms * 100) / 100, budgetMs: Math.round(intervalMs * 100) / 100 });
  }
}

const loop = setInterval(() => {
  const now = process.hrtime.bigint();
  const behind = Number(now - last) / 1e6;
  last = now;
  const catchUp = Math.min(4, Math.max(1, Math.round(behind / intervalMs)));
  for (let i = 0; i < catchUp; i++) tickOnce();
}, intervalMs);

// Heartbeat: ping every connection, drop the ones that stopped answering.
const heartbeat = setInterval(() => {
  const now = Date.now();
  for (const conn of openConnections) {
    if (now - conn.lastSeen > cfg.idleTimeoutMs) {
      log.warn('ws_idle_timeout', { conn: conn.id, ip: conn.remote });
      conn.terminate();
      continue;
    }
    conn.ping();
  }
}, cfg.heartbeatMs);

server.listen(cfg.port, cfg.host, () => {
  log.info('server_start', {
    port: cfg.port,
    host: cfg.host,
    tickHz: cfg.tickHz,
    snapshotHz: cfg.snapshotHz,
    maxRooms: cfg.maxRooms,
    teamSize: cfg.teamSize,
  });
});

// Clean shutdown so a deploy does not leave clients hanging on a dead socket.
function shutdown(signal) {
  log.info('shutdown', { signal });
  clearInterval(loop);
  clearInterval(heartbeat);
  server.close(() => {
    log.info('shutdown_complete', {});
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 4000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  log.error('uncaught_exception', { error: String(err && err.stack ? err.stack : err) });
});
process.on('unhandledRejection', (err) => {
  log.error('unhandled_rejection', { error: String(err && err.stack ? err.stack : err) });
});
