/* generated from net-client.js by tools/build-global.mjs — do not edit by hand */
(function () {
'use strict';
// Skyline Spike multiplayer client SDK.
// Framework-free ES module: works in the Android WebView, in a desktop browser,
// and in Node 20+ (which has global fetch and WebSocket), which is what the tests use.
//
// What it does for you:
//   * gets a signed session token over HTTP, then opens the WebSocket
//   * sends inputs at a fixed rate with sequence numbers
//   * buffers snapshots and hands you an interpolated view ~100 ms in the past
//   * predicts your own player locally and reconciles softly against the server
//   * measures RTT, jitter and packet loss for the connection-quality indicator
//   * reconnects with backoff and resumes the same player slot

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;

class NetClient {
  constructor(options = {}) {
    this.url = options.url || defaultUrl();
    this.name = options.name || 'player';
    this.inputHz = options.inputHz || 20;
    this.interpDelayMs = options.interpDelayMs || 110;
    this.handlers = {
      status: options.onStatus || (() => {}),
      event: options.onEvent || (() => {}),
      room: options.onRoom || (() => {}),
      welcome: options.onWelcome || (() => {}),
      presence: options.onPresence || (() => {}),
      invite: options.onInvite || (() => {}),
      invited: options.onInvited || (() => {}),
      quality: options.onQuality || (() => {}),
      error: options.onError || (() => {}),
    };
    this.ws = null;
    this.status = 'idle';
    this.token = null;
    this.pid = options.pid || loadPid();
    this.friendCode = null;
    this.you = null;
    this.room = null;
    this.resumeToken = null;
    this.snapshots = [];
    this.cfg = null;
    this.seq = 0;
    this.pendingAction = null;
    this.inputTimer = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.closedByUser = false;
    this.rtt = 0;
    this.jitter = 0;
    this.lastRtt = 0;
    this.loss = 0;
    this.received = 0;
    this.expectedTicks = 0;
    this.lastTick = -1;
    this.offset = 0; // serverTime - localTime
    this.offsetReady = false;
    this.local = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, onGround: true };
    this.localTarget = null;
    this.lastAck = -1;
    this.pingSent = new Map();
    this.log = [];
  }

  // ---------------------------------------------------------------- connection

  async connect() {
    this.closedByUser = false;
    this.setStatus('connecting');
    await this.fetchToken();
    await this.openSocket();
  }

  async fetchToken() {
    const u = new URL(this.url);
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = '/auth/session';
    u.search = '';
    u.hash = '';
    const url = u.toString();
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ name: this.name }),
    });
    if (!res.ok) throw new Error(`auth failed: HTTP ${res.status}`);
    const body = await res.json();
    this.token = body.token;
    return this.token;
  }

  openSocket() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const failTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('socket timeout'));
        }
      }, 20000);

      ws.onopen = () => {
        this.setStatus('authenticating');
        ws.send(JSON.stringify({ t: 'hello', token: this.token, name: this.name, pid: this.pid, protocol: 1 }));
      };

      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.t === 'welcome') {
          if (msg.pid && msg.pid !== this.pid) { this.pid = msg.pid; savePid(msg.pid); }
          if (msg.friendCode) this.friendCode = msg.friendCode;
          this.cfg = msg.cfg;
          this.stride = Math.max(1, Math.round((msg.tickHz || 40) / (msg.snapshotHz || 20)));
          this.serverTime = msg.serverTime;
          this.handlers.welcome(msg);
          this.setStatus('ready');
          this.startLoops();
          if (this.room && this.you && this.resumeToken) {
            this.send({ t: 'resume', code: this.room, playerId: this.you.id, resumeToken: this.resumeToken });
          }
          if (!settled) {
            settled = true;
            clearTimeout(failTimer);
            resolve(msg);
          }
          return;
        }
        this.onMessage(msg);
      };

      ws.onclose = (ev) => {
        this.stopLoops();
        if (this.closedByUser) {
          this.setStatus('closed');
          return;
        }
        this.setStatus('reconnecting', { code: ev.code, reason: ev.reason });
        this.scheduleReconnect();
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(failTimer);
          reject(new Error('socket error'));
        }
      };
    });
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    const attempt = Math.min(this.reconnectAttempt++, 6);
    const base = Math.min(8000, 500 * 2 ** attempt);
    const wait = Math.round(base * (0.7 + Math.random() * 0.6));
    this.setStatus('reconnecting', { inMs: wait, attempt: this.reconnectAttempt });
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        await this.connect();
      } catch {
        this.scheduleReconnect();
      }
    }, wait);
  }

  // ---------------------------------------------------------------- messaging

  send(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  onMessage(msg) {
    switch (msg.t) {
      case 'joined': {
        if (msg.friendCode) this.friendCode = msg.friendCode;
        this.room = msg.code;
        this.you = msg.you;
        this.resumeToken = msg.resumeToken;
        this.handlers.room({ type: 'joined', ...msg });
        return;
      }
      case 'resumed': {
        this.room = msg.code;
        this.you = msg.you;
        this.handlers.room({ type: 'resumed', ...msg });
        return;
      }
      case 'room': {
        this.handlers.room({ type: 'state', ...msg });
        return;
      }
      case 'state': {
        this.applySnapshot(msg.match);
        return;
      }
      case 's': {
        this.applySnapshot(msg);
        return;
      }
      case 'e': {
        if (msg.ev === 'batch' && Array.isArray(msg.items)) {
          for (const item of msg.items) this.handlers.event(item);
        } else {
          if (msg.ev === 'invite') this.handlers.invite(msg);
          this.handlers.event(msg);
        }
        return;
      }
      case 'presence': {
        this.handlers.presence(msg.results || []);
        return;
      }
      case 'invited': {
        this.handlers.invited(msg);
        return;
      }
      case 'pong': {
        const sent = this.pingSent.get(msg.ts);
        if (sent !== undefined) {
          const rtt = Date.now() - sent;
          this.pingSent.delete(msg.ts);
          this.lastRtt = this.rtt;
          this.rtt = this.rtt ? lerp(this.rtt, rtt, 0.3) : rtt;
          this.jitter = this.jitter ? lerp(this.jitter, Math.abs(this.rtt - this.lastRtt), 0.2) : 0;
          const offset = msg.serverTime - (sent + rtt / 2);
          this.offset = this.offsetReady ? lerp(this.offset, offset, 0.2) : offset;
          this.offsetReady = true;
          this.emitQuality();
        }
        return;
      }
      case 'error': {
        this.handlers.error(msg);
        return;
      }
      case 'left': {
        this.room = null;
        this.you = null;
        this.handlers.room({ type: 'left' });
        return;
      }
      default:
        return;
    }
  }

  applySnapshot(snap) {
    if (!snap || !Array.isArray(snap.p)) return;
    const now = Date.now();
    this.received++;
    // Snapshots are sent every `stride` ticks, so a healthy delta equals the stride.
    // Anything beyond that is a genuinely missing snapshot.
    const stride = this.stride || 2;
    if (this.lastTick >= 0 && snap.tick > this.lastTick) {
      const delta = snap.tick - this.lastTick;
      const missed = Math.max(0, Math.round(delta / stride) - 1);
      this.expectedTicks += missed;
      const total = this.received + this.expectedTicks;
      this.loss = total > 0 ? this.expectedTicks / total : 0;
    }
    this.lastTick = snap.tick;
    if (!this.offsetReady) {
      this.offset = snap.ts - now;
      this.offsetReady = true;
    }
    snap.localRecv = now;
    this.snapshots.push(snap);
    if (this.snapshots.length > 40) this.snapshots.shift();
    this.reconcile(snap);
    this.emitQuality();
  }

  emitQuality() {
    this.handlers.quality({
      rtt: Math.round(this.rtt),
      jitter: Math.round(this.jitter),
      loss: Math.round(this.loss * 1000) / 10,
      bars: qualityBars(this.rtt, this.loss),
    });
  }

  // ---------------------------------------------------------------- actions

  createRoom(opts = {}) {
    this.send({ t: 'create', teamSize: opts.teamSize, bots: opts.bots === true });
  }

  joinRoom(code) {
    this.send({ t: 'join', code: String(code).toUpperCase().trim() });
  }

  ready(yes = true) {
    this.send({ t: 'ready', ready: yes });
  }

  leave() {
    this.send({ t: 'leave' });
    this.room = null;
    this.you = null;
  }

  chat(text) {
    this.send({ t: 'chat', text });
  }

  // Which of these friend codes are online, and where.
  presence(codes) {
    this.send({ t: 'presence', codes: codes.slice(0, 50) });
  }

  // Invite a friend into the room this client is in.
  invite(code) {
    this.send({ t: 'invite', code: String(code).toUpperCase().trim() });
  }

  // One action per press: bump, set, spike, tip, block, serve.
  act(name) {
    this.pendingAction = name;
  }

  // ---------------------------------------------------------------- loops

  startLoops() {
    this.stopLoops();
    const period = Math.round(1000 / this.inputHz);
    this.inputTimer = setInterval(() => this.sendInputTick(), period);
    this.pingTimer = setInterval(() => {
      const ts = Date.now();
      this.pingSent.set(ts, ts);
      if (this.pingSent.size > 12) {
        const oldest = this.pingSent.keys().next().value;
        this.pingSent.delete(oldest);
      }
      this.send({ t: 'ping', ts });
    }, 1000);
  }

  stopLoops() {
    if (this.inputTimer) clearInterval(this.inputTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.inputTimer = null;
    this.pingTimer = null;
  }

  setMove(mx, mz, jump) {
    this.move = { mx: clamp(mx, -1, 1), mz: clamp(mz, -1, 1), jump: jump === true };
  }

  sendInputTick() {
    if (!this.move) this.move = { mx: 0, mz: 0, jump: false };
    const msg = { t: 'i', seq: ++this.seq, mx: this.move.mx, mz: this.move.mz, j: this.move.jump };
    if (this.pendingAction) {
      msg.a = this.pendingAction;
      this.pendingAction = null;
    }
    this.send(msg);
  }

  // ---------------------------------------------------------------- view

  serverNow() {
    return Date.now() + this.offset;
  }

  // Interpolated view at (server now - interp delay). The local player is replaced
  // by the predicted position so your own movement answers the stick immediately.
  view(dtSeconds = 0) {
    const renderTime = this.serverNow() - this.interpDelayMs;
    const snaps = this.snapshots;
    if (snaps.length === 0) return null;
    let a = snaps[0];
    let b = snaps[snaps.length - 1];
    for (let i = snaps.length - 1; i >= 0; i--) {
      if (snaps[i].ts <= renderTime) {
        a = snaps[i];
        b = snaps[i + 1] || snaps[i];
        break;
      }
    }
    const span = b.ts - a.ts;
    const t = span > 0 ? clamp((renderTime - a.ts) / span, 0, 1) : 1;
    const byId = new Map();
    for (const p of b.p) byId.set(p[0], p);
    const players = [];
    for (const p of a.p) {
      const q = byId.get(p[0]) || p;
      players.push({
        id: p[0],
        x: lerp(p[1], q[1], t),
        y: lerp(p[2], q[2], t),
        z: lerp(p[3], q[3], t),
        team: p[4],
        pose: q[5],
        yaw: lerpAngle(p[6], q[6], t),
        connected: p[7] === 1,
      });
    }
    // While the 3-2-1 runs the server holds everyone still; predicting movement
    // would slide the local player forward and snap back.
    if (b.ph !== 'countdown') this.predict(dtSeconds, b);
    if (this.you) {
      const mine = players.find((p) => p.id === this.you.id);
      if (mine) {
        mine.x = this.local.x;
        mine.y = this.local.y;
        mine.z = this.local.z;
        mine.predicted = true;
      }
    }
    const ballA = a.b;
    const ballB = b.b;
    return {
      tick: b.tick,
      ts: b.ts,
      phase: b.ph,
      countdown: b.cd || 0,
      countdownEndsAt: b.cdEndsAt || 0,
      score: b.sc,
      serving: b.sv,
      server: b.srv,
      touches: b.tc,
      ball: { x: lerp(ballA[0], ballB[0], t), y: lerp(ballA[1], ballB[1], t), z: lerp(ballA[2], ballB[2], t), vx: b.bv[0], vy: b.bv[1], vz: b.bv[2] },
      players,
      you: this.you,
    };
  }

  // Client-side prediction of your own player, using the server's own constants.
  predict(dt, latest) {
    const cfg = this.cfg;
    if (!cfg || !this.you) return;
    const mine = latest ? latest.p.find((p) => p[0] === this.you.id) : null;
    const target = mine ? { x: mine[1], y: mine[2], z: mine[3] } : null;
    this.localTarget = target;
    if (!dt) return;
    const move = this.move || { mx: 0, mz: 0, jump: false };
    let tx = move.mx;
    let tz = move.mz;
    const mag = Math.hypot(tx, tz);
    if (mag > 1) {
      tx /= mag;
      tz /= mag;
    }
    const desiredVx = tx * cfg.playerSpeed;
    const desiredVz = tz * cfg.playerSpeed;
    const ax = desiredVx - this.local.vx;
    const az = desiredVz - this.local.vz;
    const d = Math.hypot(ax, az);
    const maxStep = cfg.playerAccel * dt;
    if (d > maxStep && d > 0) {
      this.local.vx += (ax / d) * maxStep;
      this.local.vz += (az / d) * maxStep;
    } else {
      this.local.vx = desiredVx;
      this.local.vz = desiredVz;
    }
    if (move.jump && this.local.onGround) {
      this.local.vy = cfg.jumpVelocity;
      this.local.onGround = false;
    }
    if (!this.local.onGround) {
      this.local.vy -= cfg.playerGravity * dt;
      this.local.y += this.local.vy * dt;
      if (this.local.y <= 0) {
        this.local.y = 0;
        this.local.vy = 0;
        this.local.onGround = true;
      }
    }
    const team = this.you.team;
    const s = team === 0 ? 1 : -1;
    this.local.x = clamp(this.local.x + this.local.vx * dt, -5.6, 5.6);
    this.local.z = s * clamp(s * (this.local.z + this.local.vz * dt), 0.35, 12.5);
  }

  // Soft reconciliation: snap when the server disagrees by a lot, otherwise glide.
  reconcile(snap) {
    if (!this.you) return;
    const mine = snap.p.find((p) => p[0] === this.you.id);
    if (!mine) return;
    const err = Math.hypot(mine[1] - this.local.x, mine[3] - this.local.z);
    if (err > 1.2 || !this.localInit) {
      this.local.x = mine[1];
      this.local.y = mine[2];
      this.local.z = mine[3];
      this.local.vx = 0;
      this.local.vz = 0;
      this.local.onGround = mine[2] <= 0.01;
      this.localInit = true;
    } else {
      this.local.x = lerp(this.local.x, mine[1], 0.12);
      this.local.z = lerp(this.local.z, mine[3], 0.12);
      this.local.y = lerp(this.local.y, mine[2], 0.35);
    }
  }

  setStatus(status, detail = {}) {
    this.status = status;
    this.handlers.status({ status, ...detail });
  }

  close() {
    this.closedByUser = true;
    this.stopLoops();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.ws) this.ws.close(1000, 'bye');
  }
}

function randomPid() {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// The pid is the player's identity for friend codes: keep it on the device.
function loadPid() {
  try {
    const existing = localStorage.getItem('ss-pid');
    if (existing) return existing;
    const fresh = randomPid();
    localStorage.setItem('ss-pid', fresh);
    return fresh;
  } catch {
    return randomPid();
  }
}

function savePid(pid) {
  try {
    localStorage.setItem('ss-pid', pid);
  } catch {
    /* private mode or Node */
  }
}

function qualityBars(rtt, loss) {
  if (loss > 0.15 || rtt > 400) return 0;
  if (loss > 0.08 || rtt > 250) return 1;
  if (loss > 0.03 || rtt > 150) return 2;
  if (rtt > 80) return 3;
  return 4;
}

function lerpAngle(a, b, t) {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

function defaultUrl() {
  if (typeof location === 'undefined') return 'ws://127.0.0.1:8080/ws';
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

window.SSNetClient = NetClient;
window.SSNetQualityBars = qualityBars;
window.SSNetDefaultUrl = defaultUrl;
})();
