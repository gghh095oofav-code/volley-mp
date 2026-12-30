// Authoritative volleyball simulation.
//
// Court geometry, gravity, drag and net height match the client's own numbers
// (BR = .105, NETH = 2.43, G = 9.81, KD = .029, half court 4.5 x 9, net 9.7 wide),
// so the same ball flight the game draws is the one the server decides.
//
// Team 0 defends z > 0, team 1 defends z < 0. Team 0 attacks toward -z.
// Nothing here trusts the client: inputs are movement axes plus one action press,
// and every point is decided by this file.

export const BALL_R = 0.105;
export const NET_H = 2.43;
export const HALF_W = 4.5;
export const HALF_L = 9;
export const NET_HALF_W = 4.85;

export const DEFAULT_SIM = {
  playerSpeed: 5.4,
  playerAccel: 26,
  jumpVelocity: 6.9,
  playerGravity: 18,
  ballGravity: 9.81,
  drag: 0.029,
  reach: 1.05,
  reachAir: 1.2,
  hitCooldown: 0.28,
  maxTouches: 3,
  targetScore: 15,
  hardCap: 21,
  serveTimeout: 8,
  countdown: 3,        // seconds of 3-2-1 before the first serve
  tossDelay: 0.4,      // beat between the countdown ending and the ball leaving the hand
  tossSpeed: 4.2,      // upward velocity of the serve toss, m/s
  tossHandY: 1.35,     // height the ball is held at before the toss
  pointPause: 1.6,
  lobbyPause: 0.9,
  courtHalfWidth: HALF_W,
  courtHalfLength: HALF_L,
  netHeight: NET_H,
  ballRadius: BALL_R,
  teamSize: 2,
  bots: false,
};

const SUBSTEP = 1 / 90;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// Rotation positions, one per player on a side, however many there are. The
// player at position 0 serves; a side-out moves everyone one position on.
function attackSpot(team, pos, teamSize) {
  const s = team === 0 ? 1 : -1;
  const bySize = {
    1: [[0, 3.0]],
    2: [[0, 1.2], [0, 3.0]],
    3: [[-2.2, 1.0], [2.2, 1.4], [0, 3.4]],
    4: [[-2.2, 1.0], [2.2, 1.2], [0, 3.6], [0, 5.4]],
  };
  const spots = bySize[teamSize] || bySize[4];
  const [x, z] = spots[pos % spots.length];
  return [x, z * s];
}

// Where the receiving side stands: nobody at the net. Short players stay in
// front of the deep ones, and the whole line sits behind the attack line.
function receiveSpot(team, slot, teamSize) {
  const s = team === 0 ? 1 : -1;
  const bySize = {
    1: [[0, 5.6]],
    2: [[-2.2, 5.2], [2.2, 5.0]],
    3: [[-2.6, 4.8], [0, 5.8], [2.6, 4.8]],
    4: [[-2.6, 4.6], [2.6, 4.6], [-1.2, 6.6], [1.2, 6.6]],
  };
  const spots = bySize[teamSize] || bySize[4];
  const [x, z] = spots[slot % spots.length];
  return [x, z * s];
}

function homeSpot(team, slot) {
  // Same formation the client uses: two close to the net, two deep.
  const s = team === 0 ? 1 : -1;
  const spots = [[-2, 1], [1.8, 1.2], [-2.2, 6], [2.4, 5.6]];
  const [x, z] = spots[slot % 4];
  return [x, z * s];
}

export class Match {
  constructor(opts = {}) {
    this.cfg = { ...DEFAULT_SIM, ...opts };
    this.players = new Map();
    this.events = [];
    this.tick = 0;
    this.time = 0;
    this.score = [0, 0];
    this.serving = 0;
    this.phase = 'lobby';
    this.phaseT = 0;
    this.touches = [0, 0];
    this.lastTouch = null; // { id, team, kind }
    this.server = null; // player id serving
    this.ball = { x: 0, y: 1.4, z: 0, vx: 0, vy: 0, vz: 0, px: 0, py: 1.4, pz: 0 };
    this.rallyT = 0;
    this.matchId = 0;
    this.finished = false;
    this.clock = opts.clock || (() => Date.now()); // injectable so tests can fast-forward
    this.coinToss = null; // { winner, at } once the first serve is decided
    this.rng = opts.rng || Math.random;
    this.countdown = 0;   // seconds left on the 3-2-1, 0 when not counting
    this.cdEndsAt = 0;    // server epoch ms the countdown ends at
    this.tossing = false; // the serve toss is in the air
    this.tossDelay = 0;   // time left before the ball is thrown
  }

  // ---------------------------------------------------------------- players

  addPlayer({ id, name = 'player', team = null, isBot = false, slot = null }) {
    if (this.players.size >= this.cfg.teamSize * 2) return null;
    const counts = [0, 0];
    for (const p of this.players.values()) counts[p.team]++;
    let t = team;
    if (t !== 0 && t !== 1) t = counts[0] <= counts[1] ? 0 : 1;
    if (counts[t] >= this.cfg.teamSize) t = 1 - t;
    if (counts[t] >= this.cfg.teamSize) return null;

    const used = new Set([...this.players.values()].filter((p) => p.team === t).map((p) => p.slot));
    let s = slot;
    if (s === null || used.has(s)) {
      s = 0;
      while (used.has(s) && s < 4) s++;
    }
    // Rotation position: the lowest one free on this side.
    const usedPos = new Set([...this.players.values()].filter((q) => q.team === t).map((q) => q.pos));
    let pos = 0;
    while (usedPos.has(pos) && pos < this.cfg.teamSize) pos++;
    const [x, z] = attackSpot(t, pos, this.cfg.teamSize);
    const p = {
      id,
      name,
      team: t,
      slot: s,
      pos,
      isBot,
      x,
      y: 0,
      z,
      vx: 0,
      vy: 0,
      vz: 0,
      yaw: t === 0 ? Math.PI : 0,
      onGround: true,
      pose: 'idle',
      poseT: 0,
      cooldown: 0,
      input: { mx: 0, mz: 0, j: false, a: null },
      lastSeq: -1,
      hits: 0,
      botTimer: 0,
      botAct: 0,
      connected: true,
    };
    this.players.set(id, p);
    this.emit({ ev: 'join', id, name, team: t, slot: s });
    return p;
  }

  // Move a player to a side while the room is still in the lobby.
  // `slot` is optional: with it the player takes that exact slot, without it the
  // server picks the first free one (the behaviour every existing client gets).
  setTeam(id, team, slot) {
    const p = this.players.get(id);
    if (!p) return { ok: false, error: 'no_such_player' };
    if (team !== 0 && team !== 1) return { ok: false, error: 'bad_team' };
    const taken = new Set(
      [...this.players.values()].filter((q) => q.team === team && q !== p).map((q) => q.slot)
    );
    let want = null;
    if (slot !== undefined && slot !== null) {
      if (!Number.isInteger(slot) || slot < 0 || slot >= this.cfg.teamSize) {
        return { ok: false, error: 'bad_slot' };
      }
      if (taken.has(slot)) return { ok: false, error: 'slot_taken' };
      want = slot;
    }
    if (p.team === team && (want === null || p.slot === want)) return { ok: true };
    const counts = [0, 0];
    for (const q of this.players.values()) if (q !== p) counts[q.team]++;
    if (p.team !== team && counts[team] >= this.cfg.teamSize) return { ok: false, error: 'team_full' };
    p.team = team;
    let chosen = want;
    if (chosen === null) {
      chosen = 0;
      while (taken.has(chosen) && chosen < 4) chosen++;
    }
    const slotOut = chosen;
    p.slot = slotOut;
    const [hx, hz] = homeSpot(team, slotOut);
    p.x = hx;
    p.z = hz;
    p.y = 0;
    p.vx = p.vy = p.vz = 0;
    p.yaw = team === 0 ? Math.PI : 0;
    this.emit({ ev: 'team', id, team, slot: slotOut });
    return { ok: true, team, slot: slotOut };
  }

  removePlayer(id) {
    const p = this.players.get(id);
    if (!p) return;
    this.players.delete(id);
    this.emit({ ev: 'leave', id, name: p.name });
    if (this.server === id) {
      // The serving player is gone, so the toss in the air belongs to nobody.
      // Drop it and hand the serve to the next player on that side (or end the
      // match if the side is empty). Leaving a stale id here used to make every
      // later tick throw, which froze the whole room.
      this.server = null;
      this.tossing = false;
      this.tossDelay = this.cfg.tossDelay;
      if (this.phase === 'serve') this.newServe();
    }
    if (this.phase === 'rally' || this.phase === 'serve' || this.phase === 'countdown') this.checkRoster();
  }

  // A player renamed themselves; the room rebroadcasts and every client relabels.
  setName(id, name) {
    const p = this.players.get(id);
    if (!p || !name || p.name === name) return false;
    p.name = name;
    this.emit({ ev: 'name', id, name });
    return true;
  }

  setConnected(id, connected) {
    const p = this.players.get(id);
    if (p) p.connected = connected;
  }

  setInput(id, input) {
    const p = this.players.get(id);
    if (!p) return false;
    if (typeof input.seq === 'number') {
      if (input.seq <= p.lastSeq) return false; // stale or replayed input
      p.lastSeq = input.seq;
    }
    p.input.mx = input.mx;
    p.input.mz = input.mz;
    p.input.j = input.j === true;
    if (typeof input.ax === 'number') p.input.ax = input.ax;
    if (typeof input.az === 'number') p.input.az = input.az;
    if (input.a) p.input.a = input.a;
    return true;
  }

  humansOn(team) {
    let n = 0;
    for (const p of this.players.values()) if (p.team === team && !p.isBot && p.connected) n++;
    return n;
  }

  botsOn(team) {
    let n = 0;
    for (const p of this.players.values()) if (p.team === team && p.isBot) n++;
    return n;
  }

  checkRoster() {
    for (const team of [0, 1]) {
      if (this.humansOn(team) === 0 && this.botsOn(team) === 0 && this.players.size > 0) {
        // A team lost every human: end the match cleanly instead of playing alone.
        this.finish(1 - team, 'team left');
        return;
      }
    }
  }

  maybeStart() {
    if (this.phase !== 'lobby') return;
    const n = [0, 0];
    for (const p of this.players.values()) if (p.connected || p.isBot) n[p.team]++;
    const min = Math.min(1, this.cfg.teamSize);
    if (n[0] >= min && n[1] >= min) {
      this.matchId++;
      this.score = [0, 0];
      this.serving = 0;
      this.finished = false;
      this.lineUp(); // everyone to their spots; who serves is not decided yet
      this.phase = 'countdown';
      this.coinToss = null;
      this.countdown = this.cfg.countdown;
      this.cdEndsAt = this.clock() + Math.round(this.cfg.countdown * 1000);
      this.tossing = false;
      this.tossDelay = this.cfg.tossDelay;
      this.emit({ ev: 'match_start', matchId: this.matchId, teams: [n[0], n[1]] });
      this.emit({ ev: 'countdown', endsAt: this.cdEndsAt, seconds: this.cfg.countdown });
    }
  }

  // ---------------------------------------------------------------- phases

  newServe() {
    this.phase = 'serve';
    this.phaseT = this.cfg.serveTimeout;
    this.touches = [0, 0];
    this.lastTouch = null;
    this.rallyT = 0;
    const team = this.serving;
    const roster = [...this.players.values()].filter((p) => p.team === team);
    if (roster.length === 0) {
      this.finish(1 - team, 'no players');
      return;
    }
    const server = this.serverOf(team) || roster[0];
    if (!server) {
      this.finish(1 - team, 'no players');
      return;
    }
    this.server = server.id;
    this.tossing = false;
    this.tossDelay = this.cfg.tossDelay;
    for (const p of this.players.values()) {
      // Both formations come from the rotation position, so they follow a
      // side-out: the serving side waits in its attack shape, the receiving side
      // takes its receive formation.
      const [hx, hz] = p.team === team
        ? attackSpot(p.team, p.pos, this.cfg.teamSize)
        : receiveSpot(p.team, p.pos, this.cfg.teamSize);
      p.x = hx;
      p.z = hz;
      p.y = 0;
      p.vx = p.vy = p.vz = 0;
      p.onGround = true;
      p.pose = 'idle';
      p.poseT = 0;
      p.cooldown = 0;
      p.input.a = null;
    }
    this.placeServer();
    this.holdBall();
    this.emit({ ev: 'serve_ready', team, server: server.id });
  }

  // The 3-2-1 before the first serve. Runs on Date.now() so every client counts
  // from the same instant, and it does not touch this.time or phaseT.
  stepCountdown() {
    this.countdown = Math.max(0, (this.cdEndsAt - this.clock()) / 1000);
    if (this.countdown > 0) return;
    // Someone left during the countdown: end it instead of starting a broken match.
    this.checkRoster();
    if (this.phase !== 'countdown') return;
    // The coin toss: decided here, on the server, and published to everyone.
    const winner = this.rng() < 0.5 ? 0 : 1;
    this.serving = winner;
    this.coinToss = { winner, at: this.clock() };
    this.emit({ ev: 'coin_toss', serving: winner, at: this.coinToss.at });
    this.emit({ ev: 'countdown_end', endsAt: this.cdEndsAt });
    this.newServe(); // positions everyone for the winning side's serve
  }

  // Everyone to their home spot, ball parked at the net, no server yet.
  lineUp() {
    for (const p of this.players.values()) {
      const [hx, hz] = attackSpot(p.team, p.pos, this.cfg.teamSize);
      p.x = hx;
      p.z = hz;
      p.y = 0;
      p.vx = p.vy = p.vz = 0;
      p.onGround = true;
      p.pose = 'idle';
      p.poseT = 0;
      p.cooldown = 0;
      p.input.a = null;
    }
    this.server = null;
    this.tossing = false;
    this.tossDelay = this.cfg.tossDelay;
    const b = this.ball;
    b.x = 0;
    b.y = 1.35;
    b.z = 0;
    b.vx = b.vy = b.vz = 0;
    b.px = b.x;
    b.py = b.y;
    b.pz = b.z;
  }

  // Throw the ball up. Both clients see it rise because the ball rides in the
  // snapshots; nothing here depends on a client animating it.
  startToss(server) {
    const b = this.ball;
    const s = server.team === 0 ? 1 : -1;
    b.x = server.x;
    b.z = server.z - 0.45 * s;
    b.y = this.cfg.tossHandY;
    b.vx = 0;
    b.vz = 0;
    b.vy = this.cfg.tossSpeed;
    b.px = b.x;
    b.py = b.y;
    b.pz = b.z;
    this.tossing = true;
    this.emit({ ev: 'toss', by: server.id, team: server.team, slot: server.slot, kind: 'SERVE', at: this.clock() });
  }

  // The ball stays above the server's hand while it rises and falls. If nobody
  // hits it by the time it comes back down, the serve fires on its own, the same
  // way the offline game auto-hits a toss.
  stepToss(dt, server) {
    if (!server) {
      // Nobody is there to strike it: cancel the toss rather than throw.
      this.tossing = false;
      return;
    }
    const b = this.ball;
    const g = this.cfg.ballGravity;
    if (server) {
      const s = server.team === 0 ? 1 : -1;
      b.x = server.x;
      b.z = server.z - 0.45 * s;
    }
    b.vy -= g * dt;
    b.y += b.vy * dt;
    if (b.vy < 0 && b.y <= this.cfg.tossHandY) {
      b.y = this.cfg.tossHandY;
      b.vy = 0;
      this.serve(server, 0);
    }
  }

  // Move every player on a side one rotation position on.
  rotate(team) {
    const roster = [...this.players.values()].filter((p) => p.team === team);
    if (roster.length === 0) return;
    const size = this.cfg.teamSize;
    for (const p of roster) p.pos = (p.pos + 1) % size;
    const order = [...roster].sort((a, b) => a.pos - b.pos).map((p) => p.id);
    this.emit({ ev: 'rotation', team, order });
  }

  // The player at position 0 serves; if that seat is empty, the next one does.
  serverOf(team) {
    const roster = [...this.players.values()].filter((p) => p.team === team);
    if (roster.length === 0) return null;
    roster.sort((a, b) => a.pos - b.pos);
    return roster[0];
  }

  // Put the serving player at the service spot behind his own end line.
  placeServer() {
    const server = this.players.get(this.server);
    if (!server) return;
    const s = server.team === 0 ? 1 : -1;
    server.x = 1.5 * s;
    server.z = (this.cfg.courtHalfLength + 2.5) * s;
    server.y = 0;
    server.vx = server.vy = server.vz = 0;
    server.onGround = true;
  }

  holdBall() {
    const server = this.players.get(this.server);
    const b = this.ball;
    if (!server) return;
    const s = server.team === 0 ? 1 : -1;
    b.x = server.x;
    b.y = 1.35;
    b.z = server.z - 0.45 * s;
    b.vx = b.vy = b.vz = 0;
    b.px = b.x;
    b.py = b.y;
    b.pz = b.z;
  }

  serve(p, aimX, aimZ) {
    if (this.phase !== 'serve' || !p || p.id !== this.server) return false;
    // Defence in depth: if he somehow left the service area, put him back behind
    // the line before the ball is struck.
    if (Math.abs(p.z) < this.cfg.courtHalfLength || Math.abs(p.x) > this.cfg.courtHalfWidth) {
      this.placeServer();
    }
    this.tossing = false;
    const s = p.team === 0 ? 1 : -1;
    const len = clamp(typeof aimZ === 'number' ? aimZ : 0, -1, 1);
    const target = [clamp(aimX * 3.6, -3.6, 3.6), this.cfg.ballRadius, -(6.2 - 2.2 * len) * s];
    this.launch(target, 1.25, p, 'serve');
    this.phase = 'rally';
    this.phaseT = 0;
    this.touches = [0, 0];
    this.lastTouch = { id: p.id, team: p.team, kind: 'serve' };
    this.emit({ ev: 'serve', by: p.id, team: p.team });
    return true;
  }

  finish(winner, why = '') {
    if (this.finished) return;
    this.finished = true;
    this.phase = 'ended';
    this.tossing = false;
    this.phaseT = 0;
    this.emit({ ev: 'match_end', winner, score: [...this.score], reason: why });
  }

  point(team, why) {
    this.score[team]++;
    // Gaining the serve is a side-out: that side rotates one position and the
    // player who arrives at position 0 serves next.
    const sideOut = this.serving !== team;
    this.serving = team;
    if (sideOut) this.rotate(team);
    this.phase = 'point';
    this.phaseT = this.cfg.pointPause;
    this.emit({ ev: 'point', team, score: [...this.score], why });
    const [a, b] = this.score;
    if ((a >= this.cfg.targetScore || b >= this.cfg.targetScore) && Math.abs(a - b) >= 2) {
      this.finish(a > b ? 0 : 1, 'score');
    } else if (a >= this.cfg.hardCap || b >= this.cfg.hardCap) {
      this.finish(a > b ? 0 : 1, 'cap');
    }
  }

  emit(e) {
    this.events.push(e);
    if (this.events.length > 64) this.events.shift();
  }

  drainEvents() {
    const out = this.events;
    this.events = [];
    return out;
  }

  // ---------------------------------------------------------------- ball

  // Solve a launch velocity that puts the ball on `target` after `time` seconds,
  // correcting for drag with two numeric passes.
  launch(target, time, player, kind) {
    const b = this.ball;
    const dx = target[0] - b.x;
    const dy = target[1] - b.y;
    const dz = target[2] - b.z;
    const g = this.cfg.ballGravity;
    let vx = dx / time;
    let vz = dz / time;
    let vy = (dy + 0.5 * g * time * time) / time;
    for (let pass = 0; pass < 2; pass++) {
      const sim = { x: b.x, y: b.y, z: b.z, vx, vy, vz };
      const n = Math.max(1, Math.round(time / SUBSTEP));
      const h = time / n;
      for (let i = 0; i < n; i++) integrate(sim, h, g, this.cfg.drag);
      vx += (target[0] - sim.x) / time * 0.9;
      vy += (target[1] - sim.y) / time * 0.9;
      vz += (target[2] - sim.z) / time * 0.9;
    }
    b.vx = vx;
    b.vy = vy;
    b.vz = vz;
    if (player) player.pose = 'swing';
    if (player) player.poseT = 0.32;
    this.emit({ ev: 'hit', by: player ? player.id : null, team: player ? player.team : null, kind });
  }

  // ---------------------------------------------------------------- hitting

  // Rules for the named actions. Returns null when the action is legal, or the
  // reason it is not, so the client can show it instead of guessing.
  actionReject(p, act) {
    const t = this.touches[p.team];
    const b = this.ball;
    const front = Math.abs(p.z) < 4.5;
    switch (act) {
      case 'serve':
        if (p.id !== this.server) return 'only the serving player can serve';
        if (Math.abs(p.z) < this.cfg.courtHalfLength) return 'serve from behind the end line';
        if (Math.abs(p.x) > this.cfg.courtHalfWidth) return 'serve from inside the court width';
        return null;
      case 'set':
        return t === 1 ? null : `set is the second touch, this is touch ${t + 1}`;
      case 'spike':
        if (t === 2) return null;
        if (b.y > this.cfg.netHeight && front) return null;
        return `spike needs the third touch or a ball above the tape in the front court, this is touch ${t + 1}`;
      case 'block':
        if (Math.abs(p.z) > 2.2) return 'block only works at the net';
        if (this.lastTouch && this.lastTouch.team === p.team) return 'nothing to block, the ball is not coming from them';
        if (b.y < this.cfg.netHeight * 0.6) return 'block needs the ball above the tape';
        return null;
      case 'tip':
      case 'dig':
      case 'bump':
        return null;
      default:
        return 'unknown action';
    }
  }

  rejectAction(p, act, reason) {
    this.emit({ ev: 'action_rejected', id: p.id, action: act, reason });
  }

  canHit(p) {
    if (p.cooldown > 0) return false;
    if (this.lastTouch && this.lastTouch.id === p.id) return false;
    if (this.touches[p.team] >= this.cfg.maxTouches) return false;
    return true;
  }

  inReach(p) {
    const b = this.ball;
    const reach = p.onGround ? this.cfg.reach : this.cfg.reachAir;
    const cx = p.x;
    const cy = p.y + 1.15;
    const cz = p.z;
    const d = Math.hypot(b.x - cx, b.y - cy, b.z - cz);
    if (d > reach) return false;
    if (b.y > p.y + 2.6) return false;
    return true;
  }

  onSide(p) {
    const b = this.ball;
    if (p.team === 0) return b.z >= -0.35;
    return b.z <= 0.35;
  }

  // A named action with two aim axes: aimX is lateral, aimZ is length
  // (-1 short .. 1 deep). Every action places its own target from both.
  doHit(p, kind, aimX, aimZ) {
    const s = p.team === 0 ? 1 : -1;
    const b = this.ball;
    const aim = clamp(aimX, -1, 1);
    const len = clamp(typeof aimZ === 'number' ? aimZ : 0, -1, 1);
    let target;
    let time;
    let out = kind === 'dig' ? 'bump' : kind;
    switch (kind) {
      case 'dig':
      case 'bump':
        // First touch: length lifts it deeper or drops it short of the net.
        target = [aim * 1.8, 3.0, (3.1 - 1.1 * len) * s];
        time = 1.15;
        break;
      case 'set':
        // Short set lands tight to the net, deep set lands near the attack line.
        target = [aim * 2.6, 3.15, (1.15 - 1.0 * len) * s];
        time = 0.9 - 0.08 * len;
        break;
      case 'spike':
        // len +1 sends it deep, -1 drops it just over the net.
        target = [aim * 3.4, this.cfg.ballRadius, -(3.4 + 1.6 * len) * s];
        time = 0.62 - 0.08 * len;
        break;
      case 'tip':
        target = [aim * 2.0, this.cfg.ballRadius, -(1.5 + 0.7 * len) * s];
        time = 0.95;
        break;
      case 'block':
        target = [aim * 1.6, this.cfg.ballRadius, -(2.2 + 0.8 * len) * s];
        time = 0.7;
        break;
      default:
        target = [aim * 1.8, 3.0, (3.1 - 1.1 * len) * s];
        time = 1.15;
        out = 'bump';
    }
    // A spike from your own backcourt is just a hard drive; keep it legal.
    if (out === 'spike' && Math.abs(p.z) > 5.5) {
      target = [aim * 3.0, this.cfg.ballRadius, -(5.0 + 1.5 * len) * s];
      time = 0.8;
    }
    if (out === 'spike' && b.y < 1.4) {
      out = 'bump';
      target = [aim * 1.8, 3.0, (3.1 - 1.1 * len) * s];
      time = 1.15;
    }
    this.touches[p.team]++;
    this.lastTouch = { id: p.id, team: p.team, kind: out };
    p.cooldown = this.cfg.hitCooldown;
    p.hits++;
    if (out === 'block') p.pose = 'block';
    this.launch(target, time, p, out);
    return out;
  }

  // ---------------------------------------------------------------- step

  step(dt) {
    this.tick++;
    // The 3-2-1 runs on the wall clock and never advances the match clock.
    if (this.phase === 'countdown') { this.stepCountdown(); return; }
    this.time += dt;

    if (this.phase === 'lobby') return;
    if (this.phase === 'ended') return;

    for (const p of this.players.values()) {
      if (p.isBot) this.botThink(p, dt);
    }

    // Movement first, so a hit this tick uses where the player actually is.
    for (const p of this.players.values()) {
      // The server stays behind the end line until the ball is struck, so a serve
      // can never be taken from the middle of the court.
      if (this.phase === 'serve' && p.id === this.server) {
        p.input.mx = 0;
        p.input.mz = 0;
        p.input.j = false;
      }
      if (!p.connected && !p.isBot) {
        p.input.mx = 0;
        p.input.mz = 0;
        p.input.j = false;
      }
      this.stepPlayer(p, dt);
      if (p.cooldown > 0) p.cooldown = Math.max(0, p.cooldown - dt);
      if (p.poseT > 0) {
        p.poseT = Math.max(0, p.poseT - dt);
        if (p.poseT === 0) p.pose = 'idle';
      }
    }

    // Actions. The client asks for a named action; the server rules on it. An
    // illegal action is refused with a reason and changes nothing: the ball, the
    // touch count and the cooldown are all untouched.
    for (const p of this.players.values()) {
      const act = p.input.a;
      if (!act) continue;
      p.input.a = null;
      if (this.phase === 'serve') {
        if (act === 'serve') {
          const whyServe = this.actionReject(p, act);
          if (whyServe) this.rejectAction(p, act, whyServe);
          else this.serve(p, p.input.mx, p.input.az);
        } else {
          this.rejectAction(p, act, 'the ball is not in play yet, only serve works');
        }
        continue;
      }
      if (this.phase !== 'rally') continue;
      // Out of reach is timing, not legality: the press simply does not land.
      if (!this.inReach(p) || !this.onSide(p) || !this.canHit(p)) continue;
      const why = this.actionReject(p, act);
      if (why) {
        this.rejectAction(p, act, why);
        continue;
      }
      this.doHit(p, act, p.input.mx, p.input.az);
    }

    if (this.phase === 'serve') {
      this.phaseT -= dt;
      const server = this.players.get(this.server);
      if (!server) {
        // The serving player left and nothing re-seated him: start the serve over.
        this.tossing = false;
        this.newServe();
        return;
      }
      if (!this.tossing) {
        this.tossDelay -= dt;
        this.holdBall();
        if (this.tossDelay <= 0 && server) this.startToss(server);
      } else {
        this.stepToss(dt, server);
      }
      if (this.phase === 'serve' && this.phaseT <= 0 && server && (server.isBot || !server.connected)) {
        this.serve(server, 0);
      }
      return;
    }

    if (this.phase === 'point') {
      this.phaseT -= dt;
      this.stepBall(dt);
      if (this.phaseT <= 0) {
        if (!this.finished) this.newServe();
      }
      return;
    }

    if (this.phase === 'rally') {
      this.rallyT += dt;
      this.stepBall(dt);
      if (this.rallyT > 45) this.point(1 - this.serving, 'stalled rally');
    }
  }

  stepPlayer(p, dt) {
    const inp = p.input;
    let tx = inp.mx;
    let tz = inp.mz;
    const mag = Math.hypot(tx, tz);
    if (mag > 1) {
      tx /= mag;
      tz /= mag;
    }
    const desiredVx = tx * this.cfg.playerSpeed;
    const desiredVz = tz * this.cfg.playerSpeed;
    const ax = desiredVx - p.vx;
    const az = desiredVz - p.vz;
    const d = Math.hypot(ax, az);
    const maxStep = this.cfg.playerAccel * dt;
    if (d > maxStep && d > 0) {
      p.vx += (ax / d) * maxStep;
      p.vz += (az / d) * maxStep;
    } else {
      p.vx = desiredVx;
      p.vz = desiredVz;
    }

    if (inp.j && p.onGround) {
      p.vy = this.cfg.jumpVelocity;
      p.onGround = false;
      p.pose = 'jump';
    }
    if (!p.onGround) {
      p.vy -= this.cfg.playerGravity * dt;
      p.y += p.vy * dt;
      if (p.y <= 0) {
        p.y = 0;
        p.vy = 0;
        p.onGround = true;
        p.pose = 'idle';
      }
    }

    p.x = clamp(p.x + p.vx * dt, -5.6, 5.6);
    const s = p.team === 0 ? 1 : -1;
    p.z = s * clamp(s * (p.z + p.vz * dt), 0.35, 12.5);

    const speed = Math.hypot(p.vx, p.vz);
    if (p.poseT === 0) {
      if (!p.onGround) p.pose = 'jump';
      else p.pose = speed > 0.6 ? 'run' : 'idle';
    }
    if (speed > 0.3) p.yaw = Math.atan2(p.vx, p.vz);
  }

  stepBall(dt) {
    const b = this.ball;
    const g = this.cfg.ballGravity;
    const n = Math.max(1, Math.ceil(dt / SUBSTEP));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      b.px = b.x;
      b.py = b.y;
      b.pz = b.z;
      integrate(b, h, g, this.cfg.drag);
      this.collideNet(b);
      if (b.y <= this.cfg.ballRadius) {
        this.land(b);
        return;
      }
      if (Math.abs(b.x) > 8.1) {
        b.x = Math.sign(b.x) * 8.1;
        b.vx *= -0.4;
      }
      if (b.z > 15.2 || b.z < -13.7) {
        b.z = clamp(b.z, -13.7, 15.2);
        b.vz *= -0.4;
      }
    }
  }

  collideNet(b) {
    const crossed = (b.pz > 0 && b.z <= 0) || (b.pz < 0 && b.z >= 0);
    if (!crossed) return;
    if (Math.abs(b.x) > NET_HALF_W) return;
    if (b.y > NET_H + this.cfg.ballRadius * 0.5) {
      // Clean pass over the tape: the receiving side starts its three touches.
      this.touches = [0, 0];
      if (this.lastTouch) this.touches[this.lastTouch.team] = 1;
      return;
    }
    // Into the net: kill most of the momentum, keep it on the side it came from.
    b.z = b.pz;
    b.vz *= -0.25;
    b.vx *= 0.5;
    b.vy *= 0.5;
    this.emit({ ev: 'net' });
  }

  land(b) {
    b.y = this.cfg.ballRadius;
    b.vy = 0;
    if (this.phase !== 'rally') {
      // Loose ball during a point pause: bounce it out of the way.
      b.vx *= 0.4;
      b.vz *= 0.4;
      b.vy = 0;
      return;
    }
    const inBounds =
      Math.abs(b.x) <= this.cfg.courtHalfWidth + this.cfg.ballRadius &&
      Math.abs(b.z) <= this.cfg.courtHalfLength + this.cfg.ballRadius;
    if (inBounds) {
      const side = b.z > 0 ? 0 : 1;
      this.point(1 - side, side === 0 ? 'landed in' : 'landed in');
    } else {
      const against = this.lastTouch ? this.lastTouch.team : this.serving;
      this.point(1 - against, 'out');
    }
  }

  // ---------------------------------------------------------------- bots

  // Every bot gets a job every tick: chase the ball, cover behind the chaser, or
  // take the block/cover spot while the ball is on the other side. Nobody idles.
  botThink(p, dt) {
    p.botTimer -= dt;
    const b = this.ball;
    const s = p.team === 0 ? 1 : -1; // team 0 defends z > 0
    const onOurHalf = (z) => (s > 0 ? z > -0.2 : z < 0.2);

    if (this.phase === 'serve') {
      if (p.id === this.server) {
        // Wait for the toss to be in the air, then hit it.
        if (this.tossing && p.botTimer <= 0) {
          p.input.a = 'serve';
          p.input.mx = clamp((Math.random() * 2 - 1) * 0.6, -1, 1);
          p.botTimer = 0.3;
        }
        return;
      }
      const server = this.players.get(this.server);
      const side = p.slot % 2 === 0 ? 1 : -1;
      const tx = server ? clamp(server.x * 0.5 + 1.6 * side, -3.6, 3.6) : 0;
      this.botMoveTo(p, tx, clamp(2.8 * s, -9, 9), 0.7);
      return;
    }

    if (this.phase !== 'rally') {
      const [hx, hz] = homeSpot(p.team, p.slot);
      this.botMoveTo(p, hx, hz, 0.55);
      return;
    }

    const pred = this.predictLanding(1.8);
    const team = [...this.players.values()].filter((q) => q.team === p.team);
    const dist = (q) => (pred ? Math.hypot(pred.x - q.x, pred.z - q.z) : Math.hypot(b.x - q.x, b.z - q.z));
    const chaser = team.reduce((best, q) => (dist(q) < dist(best) ? q : best), team[0]);
    const iAmChaser = chaser ? chaser.id === p.id : true;
    const ours = onOurHalf(pred ? pred.z : b.z);

    let tx;
    let tz;
    let speed;
    if (ours) {
      const bx = pred ? pred.x : b.x;
      const bz = pred ? pred.z : b.z;
      if (iAmChaser) {
        tx = bx;
        tz = bz;
        speed = 0.95;
      } else if (this.touches[p.team] >= 1) {
        // Second or third touch coming: take the attack zone near the net.
        tx = clamp(bx * 0.4, -2.4, 2.4);
        tz = 2.0 * s;
        speed = 0.8;
      } else {
        // Cover the space behind the player taking the first ball.
        tx = bx * 0.5 + (bx >= 0 ? -2.2 : 2.2);
        tz = bz + 2.4 * s;
        speed = 0.7;
      }
    } else {
      // The ball is theirs: front slot blocks at the net, deep slot covers the back.
      const front = p.slot === 0 || p.slot === 1;
      tx = clamp(b.x * 0.45, -3.2, 3.2);
      tz = (front ? 1.6 : 5.2) * s;
      speed = 0.7;
    }
    tx = clamp(tx, -4.2, 4.2);
    tz = s > 0 ? clamp(tz, 0.6, 9.5) : clamp(tz, -9.5, -0.6);
    this.botMoveTo(p, tx, tz, speed);

    if (this.inReach(p) && this.canHit(p) && this.onSide(p) && p.botTimer <= 0) {
      const t = this.touches[p.team];
      let kind = 'bump';
      if (t === 1) kind = 'set';
      else if (t === 2) kind = b.y > 1.5 && Math.abs(p.z) < 4.5 ? 'spike' : 'bump';
      if (kind === 'spike') p.input.j = true;
      p.input.a = kind;
      p.input.mx = clamp((Math.random() * 2 - 1) * 0.6, -1, 1);
      p.botTimer = 0.25 + Math.random() * 0.2;
    }
  }

  // Point a bot at a spot on the floor.
  botMoveTo(p, tx, tz, speed) {
    const dx = tx - p.x;
    const dz = tz - p.z;
    const d = Math.hypot(dx, dz);
    if (d < 0.25) {
      p.input.mx = 0;
      p.input.mz = 0;
      return;
    }
    p.input.mx = clamp(dx / d, -1, 1) * speed;
    p.input.mz = clamp(dz / d, -1, 1) * speed;
  }

  predictLanding(maxT = 1.4) {
    const b = this.ball;
    if (b.vy > 0.5) return null; // still rising, no landing point yet
    const sim = { x: b.x, y: b.y, z: b.z, vx: b.vx, vy: b.vy, vz: b.vz };
    let t = 0;
    while (t < maxT) {
      integrate(sim, SUBSTEP, this.cfg.ballGravity, this.cfg.drag);
      t += SUBSTEP;
      if (sim.y <= this.cfg.ballRadius) return { x: sim.x, z: sim.z, t };
      if (Math.abs(sim.z) > 14) return null;
    }
    return null;
  }

  // ---------------------------------------------------------------- output

  snapshot() {
    const ps = [];
    for (const p of this.players.values()) {
      ps.push([
        p.id,
        round(p.x),
        round(p.y),
        round(p.z),
        p.team,
        p.pose,
        round(p.yaw),
        p.connected ? 1 : 0,
        p.slot,
        p.pos,
      ]);
    }
    return {
      t: 's',
      tick: this.tick,
      ts: Date.now(),
      ph: this.phase,
      sc: [...this.score],
      sv: this.serving,
      tc: [...this.touches],
      srv: this.server,
      cd: this.phase === 'countdown' ? Math.max(0, Math.ceil((this.cdEndsAt - this.clock()) / 1000)) : 0,
      cdEndsAt: this.phase === 'countdown' ? this.cdEndsAt : 0,
      ct: this.coinToss ? this.coinToss.winner : -1,
      b: [round(this.ball.x), round(this.ball.y), round(this.ball.z)],
      bv: [round(this.ball.vx), round(this.ball.vy), round(this.ball.vz)],
      p: ps,
      ack: Object.fromEntries([...this.players.values()].map((p) => [p.id, p.lastSeq])),
    };
  }
}

function round(v) {
  return Math.round(v * 1000) / 1000;
}

function integrate(o, h, g, drag) {
  const speed = Math.hypot(o.vx, o.vy, o.vz);
  const k = drag * speed;
  o.vx -= o.vx * k * h;
  o.vy -= (g + o.vy * k) * h;
  o.vz -= o.vz * k * h;
  o.x += o.vx * h;
  o.y += o.vy * h;
  o.z += o.vz * h;
}
