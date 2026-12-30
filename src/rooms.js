// Rooms, sessions, reconnection and the per-room tick that broadcasts snapshots.

import { randomBytes } from 'node:crypto';
import { Match, DEFAULT_SIM } from './sim.js';
import { parseClientMessage, errorMessage, PROTOCOL_VERSION, cleanName } from './protocol.js';
import { deriveFriendCode, newPid, validPid } from './identity.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeCode(len = 6) {
  let out = '';
  const bytes = randomBytes(len);
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

function id(prefix) {
  return `${prefix}-${randomBytes(6).toString('hex')}`;
}

export class Room {
  constructor({ code, cfg, log, metrics, teamSize, bots }) {
    this.code = code;
    this.cfg = cfg;
    this.log = log;
    this.metrics = metrics;
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.match = new Match({ ...DEFAULT_SIM, teamSize, bots: bots === true });
    this.match.cfg.teamSize = teamSize;
    this.match.cfg.bots = bots === true;
    this.slots = new Map(); // playerId -> { id, name, resumeToken, conn, disconnectedAt, ready, isBot }
    this.snapshotStride = Math.max(1, Math.round(cfg.tickHz / cfg.snapshotHz));
    this.destroyed = false;
  }

  get humans() {
    return [...this.slots.values()].filter((s) => !s.isBot);
  }

  get connectedHumans() {
    return this.humans.filter((s) => s.conn && s.conn.readyState === 'open');
  }

  addHuman(conn, name, friendCode, mode) {
    const teamSize = this.match.cfg.teamSize;
    if (this.humans.length >= teamSize * 2) return { ok: false, error: 'room_full' };
    const playerId = id('p');
    const resumeToken = randomBytes(16).toString('hex');
    const player = this.match.addPlayer({ id: playerId, name, isBot: false });
    if (!player) return { ok: false, error: 'room_full' };
    this.slots.set(playerId, {
      id: playerId,
      name: name || 'Player',
      mode: mode || null,
      friendCode,
      resumeToken,
      conn,
      disconnectedAt: 0,
      ready: false,
      isBot: false,
    });
    conn.data.playerId = playerId;
    conn.data.roomCode = this.code;
    this.lastActivity = Date.now();
    this.metrics.inc('joins');
    this.log.info('join', { room: this.code, player: playerId, name, team: player.team, slot: player.slot });
    this.broadcast({ t: 'e', ev: 'peer_joined', id: playerId, name, team: player.team, slot: player.slot });
    return { ok: true, playerId, resumeToken, player };
  }

  resume(conn, playerId, resumeToken) {
    const slot = this.slots.get(playerId);
    if (!slot) return { ok: false, error: 'no_such_player' };
    if (slot.resumeToken !== resumeToken) return { ok: false, error: 'bad_resume_token' };
    if (slot.conn && slot.conn.readyState === 'open' && slot.conn !== conn) {
      // Same player on a second device: the newest connection wins.
      slot.conn.close(4001, 'replaced');
    }
    slot.conn = conn;
    slot.disconnectedAt = 0;
    conn.data.playerId = playerId;
    conn.data.roomCode = this.code;
    this.match.setConnected(playerId, true);
    this.lastActivity = Date.now();
    this.metrics.inc('resumptions');
    this.log.info('resume', { room: this.code, player: playerId });
    return { ok: true, slot, player: this.match.players.get(playerId) };
  }

  detach(conn) {
    const playerId = conn.data.playerId;
    if (!playerId) return;
    const slot = this.slots.get(playerId);
    if (!slot || slot.conn !== conn) return;
    slot.conn = null;
    slot.disconnectedAt = Date.now();
    slot.ready = false;
    this.match.setConnected(playerId, false);
    this.lastActivity = Date.now();
    this.log.info('detach', { room: this.code, player: playerId, graceMs: this.cfg.resumeGraceMs });
    this.broadcast({ t: 'e', ev: 'peer_left', id: playerId, name: slot.name, temporary: true });
  }

  removeSlot(playerId) {
    const slot = this.slots.get(playerId);
    if (!slot) return;
    this.slots.delete(playerId);
    this.match.removePlayer(playerId);
    this.broadcast({ t: 'e', ev: 'peer_left', id: playerId, name: slot.name, temporary: false });
    this.log.info('slot_removed', { room: this.code, player: playerId });
  }

  setBots(on) {
    this.match.cfg.bots = on === true;
    if (!on) {
      for (const slot of [...this.slots.values()]) if (slot.isBot) this.removeSlot(slot.id);
    }
    this.lastActivity = Date.now();
    this.log.info('bots_toggled', { room: this.code, bots: this.match.cfg.bots });
  }

  setReady(conn, ready) {
    const slot = this.slots.get(conn.data.playerId);
    if (!slot) return;
    slot.ready = ready;
    this.lastActivity = Date.now();
    this.tryStart();
  }

  // Bots fill every empty slot on both sides, so two friends can play 2v2 either
  // on the same side (bots opposite) or against each other (bots filling the rest).
  fillBots() {
    if (!this.match.cfg.bots) return;
    const size = this.match.cfg.teamSize;
    this.botSeq = this.botSeq || 0;
    for (const team of [0, 1]) {
      let count = [...this.match.players.values()].filter((p) => p.team === team).length;
      while (count < size) {
        const id = `bot-${++this.botSeq}`;
        const player = this.match.addPlayer({ id, name: `Bot ${count + 1}`, team, isBot: true });
        if (!player) break;
        this.slots.set(id, {
          id,
          name: player.name,
          resumeToken: '',
          conn: null,
          disconnectedAt: 0,
          ready: true,
          isBot: true,
        });
        count++;
        this.log.info('bot_added', { room: this.code, team, slot: player.slot });
      }
    }
  }

  tryStart() {
    if (this.match.phase !== 'lobby' && this.match.phase !== 'ended') return;
    const connected = this.connectedHumans;
    // Two real players, unless bots are on: then one human plus bots still starts.
    if (connected.length < 2 && !this.match.cfg.bots) return;
    if (!connected.every((s) => s.ready)) return;
    const humans = [0, 0];
    for (const s of connected) {
      const p = this.match.players.get(s.id);
      if (p) humans[p.team]++;
    }
    if (this.match.cfg.bots) {
      // Bots fill whatever the humans leave empty, so two friends can share a side.
      this.fillBots();
      const counts = [0, 0];
      for (const p of this.match.players.values()) counts[p.team]++;
      if (counts[0] < 1 || counts[1] < 1) return;
    } else if (humans[0] < 1 || humans[1] < 1) {
      return;
    }
    if (this.match.phase === 'ended') {
      // Rematch: clear the finished match and start again.
      this.match.phase = 'lobby';
      this.match.finished = false;
    }
    this.match.maybeStart();
    this.metrics.inc('matches_started');
    this.broadcast(this.roomState());
  }

  roomState() {
    return {
      t: 'room',
      code: this.code,
      phase: this.match.phase,
      teamSize: this.match.cfg.teamSize,
      bots: this.match.cfg.bots,
      score: [...this.match.score],
      serving: this.match.serving,
      countdown: this.match.phase === 'countdown' ? Math.max(0, Math.ceil((this.match.cdEndsAt - this.match.clock()) / 1000)) : 0,
      countdownEndsAt: this.match.phase === 'countdown' ? this.match.cdEndsAt : 0,
      coinToss: this.match.coinToss ? { winner: this.match.coinToss.winner, at: this.match.coinToss.at } : null,
      host: (this.humans[0] && this.humans[0].friendCode) || null,
      players: [...this.slots.values()].map((s) => {
        const p = this.match.players.get(s.id);
        return {
          id: s.id,
          code: s.friendCode || null,
          name: s.name || 'Player',
          mode: s.mode || null,
          team: p ? p.team : 0,
          slot: p ? p.slot : 0,
          pos: p ? p.pos : 0,
          connected: s.isBot || !!(s.conn && s.conn.readyState === 'open'),
          ready: s.isBot || s.ready,
          bot: !!s.isBot,
        };
      }),
    };
  }

  broadcast(obj) {
    const text = JSON.stringify(obj);
    for (const s of this.humans) {
      const conn = s.conn;
      if (!conn || conn.readyState !== 'open') continue;
      if (!conn.send(text)) this.metrics.inc('snapshots_dropped');
    }
  }

  send(conn, obj) {
    if (conn && conn.readyState === 'open') conn.send(JSON.stringify(obj));
  }

  step(dt) {
    this.match.step(dt);
    const events = this.match.drainEvents();
    if (events.length) {
      for (const e of events) {
        if (e.ev === 'point') this.metrics.inc('points');
        // Score, serving side and rotation positions all change here, so clients
        // get fresh room state rather than a stale one until the next join.
        if (e.ev === 'point' || e.ev === 'rotation') this.broadcast(this.roomState());
        // The toss result belongs in room state too, so every client can show it.
        if (e.ev === 'coin_toss') this.broadcast(this.roomState());
        // A refused action goes back to the player who asked, with the reason.
        if (e.ev === 'action_rejected') {
          const slot = this.slots.get(e.id);
          const conn = slot && slot.conn;
          if (conn && conn.readyState === 'open') {
            this.metrics.inc('actions_rejected');
            // Plain object: this.send() stringifies, so do not pre-encode it.
            this.send(conn, { t: 'error', code: 'bad_action', message: e.reason, action: e.action });
          }
        }
        if (e.ev === 'match_end') {
          this.metrics.inc('matches_finished');
          // A rematch needs everyone to press Ready again.
          for (const slot of this.slots.values()) if (!slot.isBot) slot.ready = false;
          setTimeout(() => this.broadcast(this.roomState()), 0);
        }
      }
      this.broadcast({ t: 'e', ev: 'batch', items: events });
    }
    if (this.match.tick % this.snapshotStride === 0) {
      const snap = JSON.stringify(this.match.snapshot());
      for (const s of this.humans) {
        const conn = s.conn;
        if (!conn || conn.readyState !== 'open') continue;
        if (conn.send(snap)) this.metrics.inc('snapshots_sent');
        else this.metrics.inc('snapshots_dropped');
      }
    }
  }

  // Called by the manager: drop expired slots, destroy idle rooms.
  sweep(now) {
    for (const slot of [...this.slots.values()]) {
      if (slot.conn && slot.conn.readyState === 'open') continue;
      if (!slot.disconnectedAt) continue;
      if (now - slot.disconnectedAt > this.cfg.resumeGraceMs) {
        this.log.info('resume_expired', { room: this.code, player: slot.id, waitedMs: now - slot.disconnectedAt });
        this.metrics.inc('resumptions_failed');
        this.removeSlot(slot.id);
      }
    }
    if (this.connectedHumans.length === 0 && now - this.lastActivity > this.cfg.roomIdleTtlMs) {
      return false; // signal: room is finished
    }
    return true;
  }
}

export class RoomManager {
  constructor({ cfg, log, metrics, auth }) {
    this.cfg = cfg;
    this.log = log;
    this.metrics = metrics;
    this.auth = auth;
    this.rooms = new Map();
    this.joinAttempts = new Map(); // ip -> { count, resetAt }
    // In memory only: friendCode -> { conn, name, room }. Rebuilt as players connect.
    this.presence = new Map();
  }

  createRoom({ teamSize, bots }) {
    if (this.rooms.size >= this.cfg.maxRooms) return null;
    let code = makeCode(6);
    let guard = 0;
    while (this.rooms.has(code) && guard++ < 50) code = makeCode(6);
    if (this.rooms.has(code)) return null;
    const room = new Room({
      code,
      cfg: this.cfg,
      log: this.log,
      metrics: this.metrics,
      teamSize: teamSize || this.cfg.teamSize,
      bots: bots === true,
    });
    this.rooms.set(code, room);
    this.metrics.inc('rooms_created');
    this.metrics.set('rooms', this.rooms.size);
    this.log.info('room_created', { room: code, teamSize: room.match.cfg.teamSize, bots: room.match.cfg.bots });
    return room;
  }

  getRoom(code) {
    return this.rooms.get(code) || null;
  }

  joinAllowed(ip) {
    const now = Date.now();
    let rec = this.joinAttempts.get(ip);
    if (!rec || now > rec.resetAt) {
      rec = { count: 0, resetAt: now + 60000 };
      this.joinAttempts.set(ip, rec);
    }
    rec.count++;
    return rec.count <= this.cfg.maxJoinAttemptsPerMin;
  }

  // ------------------------------------------------------------- messages

  onMessage(conn, raw) {
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      if (parsed.error === 'bad_json') this.metrics.inc('malformed_json');
      this.metrics.inc('protocol_errors');
      conn.data.errors = (conn.data.errors || 0) + 1;
      this.log.warn('protocol_error', { ip: conn.remote, error: parsed.error, count: conn.data.errors });
      conn.send(errorMessage('bad_message', parsed.error));
      if (conn.data.errors >= this.cfg.protocolErrorsBeforeClose) conn.close(4002, 'too many protocol errors');
      return;
    }
    const msg = parsed.msg;

    if (!conn.data.authed) {
      if (msg.t !== 'hello') {
        conn.send(errorMessage('hello_required', 'send hello first'));
        return;
      }
      const res = this.auth.verify(msg.token);
      if (!res.ok) {
        this.metrics.inc('auth_failures');
        this.metrics.inc('hello_fail');
        this.log.warn('hello_fail', { ip: conn.remote, reason: res.reason });
        conn.send(errorMessage('auth_failed', res.reason));
        conn.close(4003, 'auth failed');
        return;
      }
      conn.data.authed = true;
      conn.data.name = cleanName(msg.name) || cleanName(res.name) || 'Player';
      conn.data.mode = msg.mode || null;
      // Identity: the client's stored pid, or a fresh one it should keep.
      const pid = validPid(msg.pid) ? msg.pid : newPid();
      conn.data.pid = pid;
      conn.data.friendCode = deriveFriendCode(this.auth.key, pid);
      this.presence.set(conn.data.friendCode, {
        conn,
        name: conn.data.name,
        room: null,
        since: Date.now(),
      });
      this.metrics.inc('hello_ok');
      conn.send(
        JSON.stringify({
          t: 'welcome',
          protocol: PROTOCOL_VERSION,
          name: conn.data.name,
          pid,
          friendCode: conn.data.friendCode,
          serverTime: Date.now(),
          tickHz: this.cfg.tickHz,
          snapshotHz: this.cfg.snapshotHz,
          teamSize: this.cfg.teamSize,
          maxPlayersPerRoom: this.cfg.maxPlayersPerRoom,
          resumeGraceMs: this.cfg.resumeGraceMs,
          cfg: {
            playerSpeed: DEFAULT_SIM.playerSpeed,
            playerAccel: DEFAULT_SIM.playerAccel,
            jumpVelocity: DEFAULT_SIM.jumpVelocity,
            playerGravity: DEFAULT_SIM.playerGravity,
            ballRadius: DEFAULT_SIM.ballRadius,
            courtHalfWidth: DEFAULT_SIM.courtHalfWidth,
            courtHalfLength: DEFAULT_SIM.courtHalfLength,
            netHeight: DEFAULT_SIM.netHeight,
            reach: DEFAULT_SIM.reach,
          },
        })
      );
      return;
    }

    switch (msg.t) {
      case 'hello':
        return; // already authenticated
      case 'create': {
        if (!this.joinAllowed(conn.remote)) {
          this.metrics.inc('rate_limited');
          conn.send(errorMessage('rate_limited', 'too many room attempts, wait a minute'));
          return;
        }
        const room = this.createRoom({ teamSize: msg.teamSize, bots: msg.bots });
        if (!room) {
          conn.send(errorMessage('no_capacity', 'server is full, try again shortly'));
          return;
        }
        this.#enter(conn, room, conn.data.name);
        return;
      }
      case 'join': {
        if (!this.joinAllowed(conn.remote)) {
          this.metrics.inc('rate_limited');
          conn.send(errorMessage('rate_limited', 'too many join attempts, wait a minute'));
          return;
        }
        const room = this.getRoom(msg.code);
        if (!room) {
          this.metrics.inc('joins_rejected');
          conn.send(errorMessage('no_such_room', 'that room code is not open'));
          return;
        }
        this.#enter(conn, room, conn.data.name);
        return;
      }
      case 'resume': {
        const room = this.getRoom(msg.code);
        if (!room) {
          conn.send(errorMessage('no_such_room', 'that room closed'));
          return;
        }
        const res = room.resume(conn, msg.playerId, msg.resumeToken);
        if (!res.ok) {
          conn.send(errorMessage(res.error, 'could not resume that session'));
          return;
        }
        conn.data.room = room;
        const p2 = this.presence.get(conn.data.friendCode);
        if (p2) p2.room = room.code;
        room.send(conn, { t: 'resumed', code: room.code, you: { id: msg.playerId, team: res.player.team, slot: res.player.slot }, resumeToken: msg.resumeToken });
        room.send(conn, room.roomState());
        room.send(conn, { t: 'state', match: room.match.snapshot() });
        return;
      }
      case 'ready': {
        const room = conn.data.room;
        if (!room) return;
        room.setReady(conn, msg.ready);
        return;
      }
      case 'profile': {
        if (msg.name !== undefined) conn.data.name = cleanName(msg.name) || conn.data.name;
        if (msg.mode !== undefined) conn.data.mode = msg.mode || null;
        const room = conn.data.room;
        if (room) {
          const slot = room.slots.get(conn.data.playerId);
          if (slot) {
            if (msg.name !== undefined) slot.name = conn.data.name;
            slot.mode = conn.data.mode;
          }
          if (conn.data.playerId) room.match.setName(conn.data.playerId, conn.data.name);
          room.broadcast(room.roomState());
        }
        conn.send(JSON.stringify({ t: 'profile', name: conn.data.name, mode: conn.data.mode }));
        return;
      }
      case 'bots': {
        const room = conn.data.room;
        if (!room) return;
        if (room.match.phase !== 'lobby' && room.match.phase !== 'ended') {
          conn.send(errorMessage('match_running', 'bots are locked once the match starts'));
          return;
        }
        const host = room.humans[0];
        if (!host || host.friendCode !== conn.data.friendCode) {
          conn.send(errorMessage('not_host', 'only the host can change bots'));
          return;
        }
        room.setBots(msg.on);
        room.broadcast(room.roomState());
        return;
      }
      case 'team': {
        const room = conn.data.room;
        if (!room) return;
        if (room.match.phase !== 'lobby' && room.match.phase !== 'ended') {
          conn.send(errorMessage('match_running', 'teams are locked once the match starts'));
          return;
        }
        const res = room.match.setTeam(conn.data.playerId, msg.team, msg.slot);
        if (!res.ok) {
          const text = res.error === 'slot_taken' ? 'that slot is already taken' : res.error === 'bad_slot' ? 'that slot does not exist in this room' : 'that team is full';
          conn.send(errorMessage(res.error, text));
          return;
        }
        room.broadcast(room.roomState());
        return;
      }
      case 'i': {
        // Rate limit first: an unjoined socket that floods inputs is still a flood.
        if (!this.#bucket(conn, msg)) return;
        const room = conn.data.room;
        if (!room) return;
        this.metrics.inc('inputs');
        room.match.setInput(conn.data.playerId, msg);
        return;
      }
      case 'ping': {
        conn.send(JSON.stringify({ t: 'pong', ts: msg.ts, serverTime: Date.now() }));
        return;
      }
      case 'presence': {
        if (!this.#rate(conn, 'presence', this.cfg.presencePerMin)) {
          conn.send(errorMessage('rate_limited', 'presence checks are limited to ' + this.cfg.presencePerMin + ' a minute'));
          return;
        }
        const results = msg.codes.map((code) => {
          const p = this.presence.get(code);
          if (!p) return { code, online: false };
          const room = p.room ? this.rooms.get(p.room) : null;
          const live = room && (room.match.phase === 'rally' || room.match.phase === 'serve' || room.match.phase === 'countdown');
          return { code, online: true, name: p.name, room: p.room || null, inMatch: !!live };
        });
        conn.send(JSON.stringify({ t: 'presence', results }));
        return;
      }
      case 'invite': {
        if (!this.#rate(conn, 'invite', this.cfg.invitePerMin)) {
          conn.send(errorMessage('rate_limited', 'invites are limited to ' + this.cfg.invitePerMin + ' a minute'));
          return;
        }
        const room = conn.data.room;
        if (!room) {
          conn.send(errorMessage('not_in_room', 'create or join a room before inviting'));
          return;
        }
        if (msg.code === conn.data.friendCode) {
          conn.send(errorMessage('invite_self', 'that is your own code'));
          return;
        }
        const target = this.presence.get(msg.code);
        if (!target || !target.conn || target.conn.readyState !== 'open') {
          conn.send(errorMessage('invite_offline', 'that friend is not online right now'));
          return;
        }
        const theirRoom = target.room ? this.rooms.get(target.room) : null;
        if (theirRoom && (theirRoom.match.phase === 'rally' || theirRoom.match.phase === 'serve' || theirRoom.match.phase === 'countdown')) {
          conn.send(errorMessage('invite_busy', 'that friend is in a match right now'));
          return;
        }
        target.conn.send(JSON.stringify({
          t: 'e',
          ev: 'invite',
          from: { code: conn.data.friendCode, name: conn.data.name },
          room: room.code,
        }));
        conn.send(JSON.stringify({ t: 'invited', code: msg.code, room: room.code }));
        this.metrics.inc('invites');
        this.log.info('invite', { room: room.code, from: conn.data.friendCode, to: msg.code });
        return;
      }
      case 'chat': {
        const room = conn.data.room;
        if (!room) return;
        room.broadcast({ t: 'e', ev: 'chat', id: conn.data.playerId, name: conn.data.name, text: msg.text });
        return;
      }
      case 'leave': {
        this.leave(conn);
        return;
      }
      default:
        return;
    }
  }

  #enter(conn, room, name) {
    if (conn.data.room && conn.data.room !== room) this.leave(conn);
    // A room must not gain a player mid-rally: teams and slots are locked while
    // the match is running. Resuming your own slot is a different path and still works.
    if (room.match.phase === 'rally' || room.match.phase === 'serve' || room.match.phase === 'countdown') {
      this.metrics.inc('joins_rejected');
      conn.send(errorMessage('match_running', 'that match has already started'));
      return;
    }
    const res = room.addHuman(conn, name, conn.data.friendCode, conn.data.mode);
    if (!res.ok) {
      this.metrics.inc('joins_rejected');
      conn.send(errorMessage(res.error, 'that room is full'));
      return;
    }
    conn.data.room = room;
    const presence = this.presence.get(conn.data.friendCode);
    if (presence) presence.room = room.code;
    room.send(conn, {
      t: 'joined',
      code: room.code,
      you: { id: res.playerId, team: res.player.team, slot: res.player.slot },
      friendCode: conn.data.friendCode,
      resumeToken: res.resumeToken,
      teamSize: room.match.cfg.teamSize,
      bots: room.match.cfg.bots,
    });
    room.send(conn, room.roomState());
    room.send(conn, { t: 'state', match: room.match.snapshot() });
    room.broadcast(room.roomState());
  }

  #bucket(conn) {
    // Token bucket per connection: a phone sending 20 inputs a second sits far
    // under the cap; a scripted flood is cut off and counted.
    const now = Date.now();
    let b = conn.data.bucket;
    if (!b) {
      b = conn.data.bucket = { tokens: this.cfg.inputBurst, at: now };
    }
    const elapsed = (now - b.at) / 1000;
    b.at = now;
    b.tokens = Math.min(this.cfg.inputBurst, b.tokens + elapsed * this.cfg.inputRatePerSec);
    if (b.tokens < 1) {
      this.metrics.inc('rate_limited');
      if (!conn.data.warnedRate) {
        conn.data.warnedRate = true;
        conn.send(errorMessage('rate_limited', 'slow down'));
      }
      return false;
    }
    b.tokens -= 1;
    return true;
  }

  leave(conn) {
    const room = conn.data.room;
    if (!room) return;
    const playerId = conn.data.playerId;
    room.detach(conn);
    if (playerId) room.removeSlot(playerId);
    conn.data.room = null;
    conn.data.playerId = null;
    const presence = this.presence.get(conn.data.friendCode);
    if (presence && presence.conn === conn) presence.room = null;
    conn.send(JSON.stringify({ t: 'left' }));
  }

  onDisconnect(conn) {
    const room = conn.data.room;
    if (room) room.detach(conn);
    const code = conn.data.friendCode;
    if (code) {
      const p = this.presence.get(code);
      if (p && p.conn === conn) this.presence.delete(code);
    }
  }

  // Small per-connection sliding window for the chatty request types.
  #rate(conn, kind, perMin) {
    const now = Date.now();
    conn.data.rates = conn.data.rates || {};
    let r = conn.data.rates[kind];
    if (!r || now - r.start > 60000) {
      r = { start: now, count: 0 };
      conn.data.rates[kind] = r;
    }
    r.count++;
    return r.count <= perMin;
  }

  tick(dt, now) {
    let players = 0;
    let matches = 0;
    for (const [code, room] of this.rooms) {
      // One room's failure must never starve the other rooms: a throw here used
      // to abort the whole loop, so every match on the server stopped getting
      // snapshots while its sim kept running. Count it, log it, and close a room
      // that keeps failing instead of letting it run blind.
      try {
        room.step(dt);
      } catch (err) {
        this.metrics.inc('room_errors');
        room.errors = (room.errors || 0) + 1;
        if (room.errors <= 3 || room.errors % 200 === 0) {
          this.log.error('room_step_error', { room: code, count: room.errors, error: String(err && err.stack ? err.stack : err) });
        }
        if (room.errors > 200) {
          this.log.error('room_closed_after_errors', { room: code, count: room.errors });
          for (const slot of room.slots.values()) {
            const conn = slot.conn;
            if (conn && conn.readyState === 'open') {
              try { room.send(conn, { t: 'error', code: 'room_failed', message: 'this room hit a server error, open a new one' }); } catch { /* going away */ }
            }
          }
          this.rooms.delete(code);
          this.metrics.inc('rooms_closed');
          continue;
        }
        continue;
      }
      room.errors = 0;
      players += room.connectedHumans.length;
      if (room.match.phase === 'rally' || room.match.phase === 'serve' || room.match.phase === 'countdown') matches++;
      if (room.match.tick % Math.round(this.cfg.tickHz) === 0) {
        const alive = room.sweep(now);
        if (!alive) {
          this.rooms.delete(code);
          this.metrics.inc('rooms_closed');
          this.log.info('room_closed', { room: code });
        }
      }
    }
    this.metrics.set('rooms', this.rooms.size);
    this.metrics.set('players', players);
    this.metrics.set('matches', matches);
  }
}
