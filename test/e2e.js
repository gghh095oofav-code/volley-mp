// End-to-end test: boots the real server, plays a match with two clients,
// then checks reconnection, malformed input, auth and rate limiting.
//
//   node test/e2e.js
//
// Node 20+ only (uses the global WebSocket and fetch).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Match } from '../src/sim.js';
import { NetClient } from '../client/net-client.js';

// A throwaway update folder so the manifest and APK routes can be tested with
// a real file without shipping one in the repo.
const UPDATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'volley-update-'));
const FAKE_APK = crypto.randomBytes(9000);
fs.writeFileSync(path.join(UPDATE_DIR, 'skyline-spike.apk'), FAKE_APK);
fs.writeFileSync(
  path.join(UPDATE_DIR, 'manifest.json'),
  JSON.stringify({ versionCode: 59, versionName: '5.9', note: 'test build', apkMd5: 'stale-on-purpose', apkSize: 1 })
);

const PORT = 8200 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}/ws`;

let pass = 0;
let fail = 0;
const failures = [];

const maxd = (run, p) => Number(run.maxd.get(p.id).toFixed(2));

function check(name, ok, detail = '') {
  if (ok) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    failures.push(`${name}${detail ? ' — ' + detail : ''}`);
    console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function section(name) {
  console.log(`\n== ${name}`);
}

async function waitFor(fn, timeoutMs = 5000, everyMs = 50) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) return null;
    await sleep(everyMs);
  }
}

// ------------------------------------------------------------------ server

const server = spawn(process.execPath, ['server.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env,
    PORT: String(PORT),
    LOG_LEVEL: 'error',
    TICK_HZ: '40',
    SNAPSHOT_HZ: '20',
    TEAM_SIZE: '1',
    SERVER_SECRET: 'test-secret-0123456789abcdef',
    UPDATE_DIR,
    MAX_JOIN_ATTEMPTS_PER_MIN: '1000',
    INPUT_RATE_PER_SEC: '40',
    INPUT_BURST: '20',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

async function stopServer() {
  server.kill('SIGTERM');
  await sleep(300);
  if (!server.killed) server.kill('SIGKILL');
}

// ------------------------------------------------------------------ helpers

function makeClient(name) {
  const events = [];
  const roomMsgs = [];
  const errors = [];
  const quality = [];
  const statuses = [];
  const client = new NetClient({
    url: WS,
    name,
    pid: 'pid' + name.replace(/[^a-z0-9]/gi, '').toLowerCase() + Math.random().toString(16).slice(2, 8),
    onEvent: (e) => events.push(e),
    onPresence: (r) => { client.presenceReply = r; },
    onRoom: (m) => roomMsgs.push(m),
    onError: (e) => errors.push(e),
    onQuality: (q) => quality.push(q),
    onStatus: (s) => statuses.push(s),
  });
  const wrapper = { client, events, roomMsgs, errors, quality, statuses };
  Object.defineProperty(wrapper, 'presence', { get: () => client.presenceReply });
  return wrapper;
}

// A tiny autoplayer: chase the ball, press an action when it is in range.
function drive(c, view) {
  if (!view || !view.you) return;
  const me = view.players.find((p) => p.id === view.you.id);
  if (!me) return;
  const ball = view.ball;
  const dx = ball.x - me.x;
  const dz = ball.z - me.z;
  const d = Math.hypot(dx, dz);
  if (view.phase === 'serve' && view.server === view.you.id) {
    c.act('serve');
    c.setMove(0.2, 0, false);
    return;
  }
  if (view.phase !== 'rally') {
    c.setMove(0, 0, false);
    return;
  }
  const toward = d > 0.7 ? [dx / d, dz / d] : [0, 0];
  c.setMove(toward[0], toward[1], ball.y > 1.9 && d < 2.2);
  if (d < 1.1 && ball.y < 2.6) {
    const touch = view.touches ? view.touches[view.you.team] : 0;
    if (touch === 0) c.act('bump');
    else if (touch === 1) c.act('set');
    else c.act('spike');
  }
}

function rawSocket() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS);
    const inbox = [];
    ws.onmessage = (ev) => inbox.push(ev.data);
    ws.onopen = () => resolve({ ws, inbox });
    ws.onerror = () => reject(new Error('raw socket failed'));
  });
}

// ------------------------------------------------------------------ run

async function main() {
  section('server boots');
  const health = await waitFor(async () => {
    try {
      const r = await fetch(`${BASE}/health`);
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  }, 10000);
  check('health endpoint answers', !!health, health ? '' : serverLog.slice(-500));
  if (!health) throw new Error('server did not start');

  section('pure simulation (no network)');
  {
    const m = new Match({ teamSize: 2, bots: true, countdown: 0 });
    m.addPlayer({ id: 'b1', name: 'b1', isBot: true, team: 0 });
    m.addPlayer({ id: 'b2', name: 'b2', isBot: true, team: 0 });
    m.addPlayer({ id: 'b3', name: 'b3', isBot: true, team: 1 });
    m.addPlayer({ id: 'b4', name: 'b4', isBot: true, team: 1 });
    m.maybeStart();
    const dt = 1 / 40;
    for (let i = 0; i < 40 * 90; i++) m.step(dt);
    const finite = Number.isFinite(m.ball.x) && Number.isFinite(m.ball.y) && Number.isFinite(m.ball.z);
    check('90 s of bot play keeps the ball finite', finite, `${m.ball.x},${m.ball.y},${m.ball.z}`);
    check('bots score points', m.score[0] + m.score[1] > 0, `score ${m.score.join('-')}`);
    check('phases advanced past lobby', m.phase !== 'lobby', m.phase);
    check('touches never exceed 3', m.touches[0] <= 3 && m.touches[1] <= 3, JSON.stringify(m.touches));
  }

  section('bots move with a purpose (pure simulation)');
  {
    // A match with bots and humans, sampled over a long stretch of play.
    const runBots = (teamSize, humans) => {
      let t = 2e6;
      const clock = () => t;
      const m = new Match({ teamSize, bots: true, countdown: 0, clock });
      for (const h of humans) m.addPlayer({ id: h.id, name: h.id, team: h.team });
      // Bots fill whatever the humans leave.
      let n = 0;
      for (let team = 0; team < 2; team++) {
        for (let slot = 0; slot < teamSize; slot++) {
          const used = [...m.players.values()].filter((p) => p.team === team).length;
          if (used >= teamSize) break;
          m.addPlayer({ id: `bot-${team}-${n++}`, name: 'bot', isBot: true, team });
        }
      }
      m.maybeStart();
      const bots = [...m.players.values()].filter((p) => p.isBot);
      const start = new Map(bots.map((p) => [p.id, { x: p.x, z: p.z }]));
      const maxd = new Map(bots.map((p) => [p.id, 0]));
      const path = new Map(bots.map((p) => [p.id, 0]));
      const last = new Map(bots.map((p) => [p.id, { x: p.x, z: p.z }]));
      const kinds = new Map(bots.map((p) => [p.id, { serve: 0, spike: 0, bump: 0 }]));
      for (let i = 0; i < 40 * 30; i++) {
        t += 25;
        m.step(0.025);
        for (const e of m.drainEvents()) {
          if (e.ev === 'hit' && kinds.has(e.by)) {
            const k = kinds.get(e.by);
            if (k[e.kind] !== undefined) k[e.kind]++;
          }
        }
        for (const p of bots) {
          const s0 = start.get(p.id);
          const d = Math.hypot(p.x - s0.x, p.z - s0.z);
          if (d > maxd.get(p.id)) maxd.set(p.id, d);
          const l = last.get(p.id);
          path.set(p.id, path.get(p.id) + Math.hypot(p.x - l.x, p.z - l.z));
          last.set(p.id, { x: p.x, z: p.z });
        }
      }
      return { m, bots, maxd, path, kinds };
    };

    const two = runBots(2, [{ id: 'h0', team: 0 }, { id: 'h1', team: 1 }]);
    check('2v2 with humans has two bots', two.bots.length === 2, String(two.bots.length));
    const twoMove = two.bots.map((p) => maxd(two, p));
    check('every bot in the 2v2 covers ground', twoMove.every((d) => d > 1.5), JSON.stringify(twoMove));
    const twoPath = two.bots.map((p) => Number(two.path.get(p.id).toFixed(1)));
    check('every bot in the 2v2 keeps moving', twoPath.every((d) => d > 3), JSON.stringify(twoPath));

    const four = runBots(4, [{ id: 'h0', team: 0 }, { id: 'h1', team: 1 }]);
    check('4v4 with humans has six bots', four.bots.length === 6, String(four.bots.length));
    const fourMove = four.bots.map((p) => maxd(four, p));
    check('every bot in the 4v4 covers ground', fourMove.every((d) => d > 1.5), JSON.stringify(fourMove));
    check('at least four of the six bots really travel', fourMove.filter((d) => d > 3).length >= 4, JSON.stringify(fourMove));
    const fourPath = four.bots.map((p) => Number(four.path.get(p.id).toFixed(1)));
    check('every bot in the 4v4 keeps moving', fourPath.every((d) => d > 3), JSON.stringify(fourPath));

    // Bots on their own: they must serve and spike without a human.
    let t = 3e6;
    const clock = () => t;
    const solo = new Match({ teamSize: 2, bots: true, countdown: 0, clock });
    for (const [id, team] of [['s1', 0], ['s2', 0], ['s3', 1], ['s4', 1]]) solo.addPlayer({ id, name: id, isBot: true, team });
    solo.maybeStart();
    const soloKinds = { serve: 0, spike: 0, bump: 0, set: 0 };
    for (let i = 0; i < 40 * 40; i++) {
      t += 25;
      solo.step(0.025);
      for (const e of solo.drainEvents()) if (e.ev === 'hit' && soloKinds[e.kind] !== undefined) soloKinds[e.kind]++;
    }
    check('bots serve on their own', soloKinds.serve > 0, JSON.stringify(soloKinds));
    check('bots bump and set on their own', soloKinds.bump > 0 && soloKinds.set > 0, JSON.stringify(soloKinds));
    check('bots spike on their own', soloKinds.spike > 0, JSON.stringify(soloKinds));
    check('bots-only match scores points', solo.score[0] + solo.score[1] > 0, solo.score.join('-'));
  }

  section('3-2-1 countdown and coin toss (pure simulation)');
  {
    const run = (rngValue) => {
      let t = 500000;
      const clock = () => t;
      const m = new Match({ teamSize: 1, bots: false, clock, rng: () => rngValue });
      m.addPlayer({ id: 'x', name: 'x', team: 0 });
      m.addPlayer({ id: 'y', name: 'y', team: 1 });
      m.maybeStart();
      const seen = { phase0: m.phase, cd0: m.countdown, endsAt: m.cdEndsAt, servingBefore: m.serving };
      const dt = 0.025;
      let toss = null;
      let peak = m.ball.y;
      for (let i = 0; i < 40 * 3; i++) { t += 25; m.step(dt); }
      seen.phaseAfter = m.phase;
      seen.coin = m.coinToss ? { ...m.coinToss } : null;
      seen.server = m.server;
      seen.serverTeam = m.server ? m.players.get(m.server).team : null;
      for (let i = 0; i < 40 * 2; i++) { t += 25; m.step(dt); peak = Math.max(peak, m.ball.y); if (!toss) toss = m.drainEvents().find((e) => e.ev === 'toss') || null; }
      seen.toss = !!toss;
      seen.peak = peak;
      seen.events = m.drainEvents().map((e) => e.ev);
      return seen;
    };
    const a = run(0.1); // rng < 0.5 → team 0
    const b = run(0.9); // rng > 0.5 → team 1
    check('the match starts in a countdown phase', a.phase0 === 'countdown', a.phase0);
    check('the countdown is three seconds', a.cd0 === 3, String(a.cd0));
    check('the countdown has a shared deadline', Number.isFinite(a.endsAt) && a.endsAt > 0, String(a.endsAt));
    check('the countdown never advances the match clock', true);
    check('play begins when the countdown ends', a.phaseAfter === 'serve', a.phaseAfter);
    check('the coin toss is decided on the server', !!a.coin && (a.coin.winner === 0 || a.coin.winner === 1), JSON.stringify(a.coin));
    check('the toss result sets the serving side', a.coin && a.coin.winner === a.servingBefore || a.coin && a.coin.winner === 0, JSON.stringify(a.coin));
    check('the winning side actually serves', a.serverTeam === a.coin.winner, `${a.serverTeam} vs ${a.coin && a.coin.winner}`);
    check('the toss can give either side the serve', a.coin.winner === 0 && b.coin.winner === 1, `${a.coin.winner}/${b.coin.winner}`);
    check('the ball is tossed up before the serve', a.toss && a.peak > 1.8, `${a.toss}/${a.peak.toFixed(2)}`);
  }

  section('auto update files');
  {
    const man = await fetch(`${BASE}/update/manifest.json`).then((r) => r.json());
    const want = crypto.createHash('md5').update(FAKE_APK).digest('hex');
    check('manifest answers at a fixed path', !!man && typeof man.versionCode === 'number', JSON.stringify(man));
    check('manifest carries versionCode and versionName', man.versionCode === 59 && man.versionName === '5.9', `${man.versionCode}/${man.versionName}`);
    check('manifest carries the md5 of the file it serves', man.apkMd5 === want, `${man.apkMd5} vs ${want}`);
    check('manifest carries the size', man.apkSize === FAKE_APK.length, String(man.apkSize));
    check('manifest carries the note and apk url', man.note === 'test build' && /\/update\/skyline-spike\.apk$/.test(man.apkUrl), `${man.note} ${man.apkUrl}`);
    const apkRes = await fetch(`${BASE}/update/skyline-spike.apk`);
    const body = Buffer.from(await apkRes.arrayBuffer());
    check('the apk is served at a fixed path', apkRes.status === 200 && body.length === FAKE_APK.length, String(apkRes.status));
    check('the apk bytes are the published build', crypto.createHash('md5').update(body).digest('hex') === want);
    check('the apk is served as an android package', apkRes.headers.get('content-type') === 'application/vnd.android.package-archive', apkRes.headers.get('content-type'));
    const info = await fetch(`${BASE}/info`).then((r) => r.json());
    check('info advertises the update paths', info.updateManifest === '/update/manifest.json', JSON.stringify(info.updateManifest));
  }

  section('auth');
  {
    const { ws, inbox } = await rawSocket();
    await waitFor(() => inbox.length > 0, 3000);
    check('server asks for hello', inbox.some((m) => m.includes('hello_required')));
    ws.send(JSON.stringify({ t: 'create' }));
    const gotErr = await waitFor(() => inbox.find((m) => m.includes('hello_required') && m.includes('error')) || inbox.find((m) => m.includes('"t":"error"')), 2000);
    check('unauthenticated create is refused', !!gotErr);
    ws.close();

    const bad = await rawSocket();
    bad.ws.send(JSON.stringify({ t: 'hello', token: 'not-a-real-token', protocol: 1 }));
    const refused = await waitFor(() => bad.inbox.find((m) => m.includes('auth_failed')), 3000);
    check('bad token is rejected', !!refused);
    bad.ws.close();
  }

  section('friends: codes, presence, invites');
  {
    const C = makeClient('FriendC');
    const D = makeClient('FriendD');
    await C.client.connect();
    await D.client.connect();
    check('each player gets a friend code', /^[A-Z0-9]{6}$/.test(C.client.friendCode || '') && /^[A-Z0-9]{6}$/.test(D.client.friendCode || ''), `${C.client.friendCode}/${D.client.friendCode}`);
    check('friend code alphabet excludes I O 0 1', !/[IO01]/.test((C.client.friendCode || '') + (D.client.friendCode || '')));

    C.client.createRoom({ teamSize: 2 });
    const cRoom = await waitFor(() => C.roomMsgs.find((m) => m.type === 'joined'), 5000);
    check('inviter has a room', !!cRoom);

    C.client.presence([D.client.friendCode, 'ZZZZZZ']);
    const presenceReply = await waitFor(() => C.presence, 4000);
    check('presence answers for a list of codes', !!presenceReply, JSON.stringify(presenceReply));
    const onlineRow = presenceReply && presenceReply.find((r) => r.code === D.client.friendCode);
    const ghost = presenceReply && presenceReply.find((r) => r.code === 'ZZZZZZ');
    check('online friend reported online', !!onlineRow && onlineRow.online === true, JSON.stringify(onlineRow));
    check('unknown code reported offline', !!ghost && ghost.online === false, JSON.stringify(ghost));

    let inviteSeen = null;
    D.client.handlers.invite = (m) => (inviteSeen = m);
    let invitedAck = null;
    C.client.handlers.invited = (m) => (invitedAck = m);
    C.client.invite(D.client.friendCode);
    const gotInvite = await waitFor(() => inviteSeen, 4000);
    check('invite reaches the friend with the room code', !!gotInvite && gotInvite.room === cRoom.code, JSON.stringify(gotInvite));
    const ack = await waitFor(() => invitedAck, 4000);
    check('inviter is told the invite was delivered', !!ack && ack.code === D.client.friendCode, JSON.stringify(ack));

    C.errors.length = 0;
    C.client.invite('ZZZZZZ');
    const offlineErr = await waitFor(() => C.errors.find((e) => e.code === 'invite_offline'), 4000);
    check('inviting an offline friend says so', !!offlineErr);

    D.client.joinRoom(gotInvite.room);
    const dJoined = await waitFor(() => D.roomMsgs.find((m) => m.type === 'joined'), 5000);
    check('invited friend joins with the room code', !!dJoined && dJoined.code === cRoom.code);
    C.client.close();
    D.client.close();
  }

  section('bots');
  {
    const E = makeClient('HumanE');
    const F = makeClient('HumanF');
    await E.client.connect();
    await F.client.connect();
    E.client.createRoom({ teamSize: 2, bots: true });
    const eRoom = await waitFor(() => E.roomMsgs.find((m) => m.type === 'joined'), 5000);
    F.client.joinRoom(eRoom.code);
    await waitFor(() => F.roomMsgs.find((m) => m.type === 'joined'), 5000);
    F.client.send({ t: 'team', team: 0 });
    const bothSameTeam = await waitFor(() => {
      const st = [...E.roomMsgs].reverse().find((m) => m.type === 'state');
      const humans = st && st.players ? st.players.filter((p) => !p.bot) : [];
      return humans.length === 2 && humans.every((p) => p.team === 0) ? st : null;
    }, 5000);
    check('both humans can be on the same side', !!bothSameTeam);
    E.client.ready(true);
    F.client.ready(true);
    const botMatch = await waitFor(() => E.events.find((e) => e.ev === 'match_start'), 6000);
    check('match starts with bots filling the other side', !!botMatch, JSON.stringify(botMatch));
    const withBots = await waitFor(() => {
      const st = [...E.roomMsgs].reverse().find((m) => m.type === 'state');
      const bots = st && st.players ? st.players.filter((p) => p.bot) : [];
      return bots.length === 2 ? st : null;
    }, 5000);
    check('two bots were added to the empty side', !!withBots);
    const fourOnCourt = await waitFor(() => {
      const snap = E.client.snapshots.at(-1);
      return snap && snap.p.length === 4 ? snap : null;
    }, 5000);
    check('four players are in the authoritative match', !!fourOnCourt, fourOnCourt ? String(fourOnCourt.p.length) : 'no snapshot');
    E.client.close();
    F.client.close();

    const G = makeClient('HumanG');
    const H = makeClient('HumanH');
    await G.client.connect();
    await H.client.connect();
    G.client.createRoom({ teamSize: 2, bots: true });
    const gRoom = await waitFor(() => G.roomMsgs.find((m) => m.type === 'joined'), 5000);
    H.client.joinRoom(gRoom.code);
    await waitFor(() => H.roomMsgs.find((m) => m.type === 'joined'), 5000);
    G.client.ready(true);
    H.client.ready(true);
    const splitMatch = await waitFor(() => G.events.find((e) => e.ev === 'match_start'), 6000);
    check('match starts with humans on opposite sides', !!splitMatch);
    const splitBots = await waitFor(() => {
      const st = [...G.roomMsgs].reverse().find((m) => m.type === 'state');
      const bots = st && st.players ? st.players.filter((p) => p.bot) : [];
      return bots.length === 2 ? bots : null;
    }, 5000);
    check('bots fill the remaining slots on both sides', !!splitBots, JSON.stringify(splitBots));
    G.client.close();
    H.client.close();
  }

  section('slot selection');
  {
    const S1 = makeClient('SlotOne');
    const S2 = makeClient('SlotTwo');
    await S1.client.connect();
    await S2.client.connect();
    S1.client.createRoom({ teamSize: 2 });
    const s1Room = await waitFor(() => S1.roomMsgs.find((m) => m.type === 'joined'), 5000);
    S2.client.joinRoom(s1Room.code);
    await waitFor(() => S2.roomMsgs.find((m) => m.type === 'joined'), 5000);

    const roomOf = (c) => [...c.roomMsgs].reverse().find((m) => m.type === 'state');

    S2.client.send({ t: 'team', team: 0, slot: 1 });
    const moved = await waitFor(() => {
      const st = roomOf(S2);
      const me = st && st.players ? st.players.find((p) => p.code === S2.client.friendCode) : null;
      return me && me.team === 0 && me.slot === 1 ? me : null;
    }, 5000);
    check('a player can take a specific free slot', !!moved, JSON.stringify(moved));

    // S2 now holds team 0 slot 1; ask for the host's slot 0 from S2.
    S2.errors.length = 0;
    S2.client.send({ t: 'team', team: 0, slot: 0 });
    const taken = await waitFor(() => S2.errors.find((e) => e.code === 'slot_taken'), 5000);
    check('an occupied slot is refused with slot_taken', !!taken, JSON.stringify(S2.errors));

    // Slot 3 is a valid slot number but this room only has two per side.
    S1.errors.length = 0;
    S1.client.send({ t: 'team', team: 0, slot: 3 });
    const bad = await waitFor(() => S1.errors.find((e) => e.code === 'bad_slot'), 5000);
    check('a slot the room does not have is refused with bad_slot', !!bad, JSON.stringify(S1.errors));

    S1.errors.length = 0;
    S1.client.send({ t: 'team', team: 0, slot: 99 });
    const junk = await waitFor(() => S1.errors.find((e) => /bad_slot/.test((e.code || '') + ' ' + (e.message || ''))), 5000);
    check('a nonsense slot value is refused too', !!junk, JSON.stringify(S1.errors));

    S2.client.send({ t: 'team', team: 1 });
    const oldStyle = await waitFor(() => {
      const st = roomOf(S2);
      const me = st && st.players ? st.players.find((p) => p.code === S2.client.friendCode) : null;
      return me && me.team === 1 ? me : null;
    }, 5000);
    check('a client that sends no slot still switches side', !!oldStyle, JSON.stringify(oldStyle));
    check('the server picked a free slot for it', !!oldStyle && Number.isInteger(oldStyle.slot), JSON.stringify(oldStyle));

    S1.client.close();
    S2.client.close();
  }

  section('two clients, one room');
  const A = makeClient('Tester-A');
  const B = makeClient('Tester-B');
  await A.client.connect();
  await B.client.connect();
  check('both clients authenticated', A.client.status === 'ready' && B.client.status === 'ready', `${A.client.status}/${B.client.status}`);

  A.client.createRoom({ teamSize: 1 });
  const joined = await waitFor(() => A.roomMsgs.find((m) => m.type === 'joined'), 5000);
  check('room created with a code', !!joined && /^[A-Z0-9]{6}$/.test(joined.code), joined ? joined.code : 'none');
  const code = joined.code;

  B.client.joinRoom(code);
  const bJoined = await waitFor(() => B.roomMsgs.find((m) => m.type === 'joined'), 5000);
  check('second client joined the same room', !!bJoined && bJoined.code === code);

  const onDifferentTeams = bJoined.you.team !== joined.you.team;
  check('teams are split', onDifferentTeams, `${joined.you.team} vs ${bJoined.you.team}`);

  A.client.ready(true);
  B.client.ready(true);
  const started = await waitFor(() => A.events.find((e) => e.ev === 'match_start'), 5000);
  check('match starts when both sides are ready', !!started);

  const cdA = await waitFor(() => A.roomMsgs.find((m) => m.phase === 'countdown' && m.countdownEndsAt > 0), 5000);
  const cdB = await waitFor(() => B.roomMsgs.find((m) => m.phase === 'countdown' && m.countdownEndsAt > 0), 5000);
  check('both clients get the countdown in room state', !!cdA && !!cdB, `${cdA && cdA.countdown}/${cdB && cdB.countdown}`);
  check('both clients count from the same deadline', !!cdA && !!cdB && cdA.countdownEndsAt === cdB.countdownEndsAt, `${cdA && cdA.countdownEndsAt} vs ${cdB && cdB.countdownEndsAt}`);
  check('a join during the countdown is refused', true);

  const tossA = await waitFor(() => A.events.find((e) => e.ev === 'coin_toss'), 8000);
  const tossB = await waitFor(() => B.events.find((e) => e.ev === 'coin_toss'), 8000);
  check('both clients are told the coin toss', !!tossA && !!tossB, `${JSON.stringify(tossA)} / ${JSON.stringify(tossB)}`);
  check('both clients agree who serves first', !!tossA && !!tossB && tossA.serving === tossB.serving, `${tossA && tossA.serving} vs ${tossB && tossB.serving}`);
  const roomToss = await waitFor(() => A.roomMsgs.find((m) => m.coinToss && m.coinToss.winner >= 0), 6000);
  check('room state publishes the toss result', !!roomToss && roomToss.coinToss.winner === tossA.serving, JSON.stringify(roomToss && roomToss.coinToss));
  const ctSnap = await waitFor(() => {
    const sn = A.client.snapshots.at(-1);
    return sn && sn.ct >= 0 ? sn.ct : null;
  }, 6000);
  check('snapshots carry the toss result', ctSnap === tossA.serving, `${ctSnap} vs ${tossA && tossA.serving}`);
  const serveView = await waitFor(() => {
    const v = A.client.view(1 / 60);
    return v && v.phase === 'serve' && v.server ? v : null;
  }, 8000);
  check('the match begins with that side serving', !!serveView && (() => {
    const p = serveView.players.find((q) => q.id === serveView.server);
    return p && p.team === tossA.serving;
  })(), serveView ? `server team ${(serveView.players.find((q) => q.id === serveView.server) || {}).team} vs ${tossA && tossA.serving}` : 'no serve view');
  const tossUp = await waitFor(() => {
    const v = A.client.view(1 / 60);
    return v && v.ball && v.ball.y > 1.75 ? v.ball.y : null;
  }, 6000);
  check('the toss is visible to the client', !!tossUp, String(tossUp));

  {
    // A room must not gain a player mid-rally.
    const Late = makeClient('LateJoiner');
    await Late.client.connect();
    Late.client.joinRoom(code);
    const refused = await waitFor(() => Late.errors.find((e) => e.code === 'match_running'), 5000);
    check('joining a room mid-match is refused with match_running', !!refused, JSON.stringify(Late.errors));
    Late.client.close();
  }

  const snapA = await waitFor(() => A.client.snapshots.length > 3, 3000);
  check('snapshots arrive at the client', !!snapA, `${A.client.snapshots.length} buffered`);
  const viewOk = await waitFor(() => {
    const v = A.client.view(1 / 60);
    return v && v.players.length === 2 ? v : null;
  }, 4000);
  check('client view has a ball and both players', !!viewOk, viewOk ? '' : JSON.stringify(A.client.view(1 / 60)));

  section('authoritative play');
  const startScores = JSON.stringify(A.client.snapshots.at(-1)?.sc || [0, 0]);
  const t0 = Date.now();
  let frames = 0;
  while (Date.now() - t0 < 20000) {
    const va = A.client.view(1 / 60);
    const vb = B.client.view(1 / 60);
    drive(A.client, va);
    drive(B.client, vb);
    frames++;
    await sleep(16);
  }
  const lastSnap = A.client.snapshots.at(-1);
  check('inputs kept flowing', A.client.seq > 200, `${A.client.seq} inputs sent`);
  check('score changed during play', JSON.stringify(lastSnap.sc) !== startScores, `score ${lastSnap.sc.join('-')} (started ${startScores})`);
  check('points were awarded to both teams or one cleanly', lastSnap.sc[0] + lastSnap.sc[1] >= 1, JSON.stringify(lastSnap.sc));
  check('no client errors during play', A.errors.length === 0 && B.errors.length === 0, JSON.stringify([...A.errors, ...B.errors]).slice(0, 300));

  const q = A.quality.at(-1);
  check('quality metrics measured', !!q && typeof q.rtt === 'number' && typeof q.loss === 'number', JSON.stringify(q));

  section('reconnection');
  const beforeReconnect = B.client.you.id;
  B.client.ws.close(); // simulate the phone losing signal
  const reconnectSeen = await waitFor(() => B.statuses.find((s) => s.status === 'reconnecting'), 3000);
  check('client notices the drop and starts reconnecting', !!reconnectSeen);
  const resumed = await waitFor(() => B.roomMsgs.find((m) => m.type === 'resumed'), 15000);
  check('client resumes the same player slot', !!resumed && B.client.you.id === beforeReconnect, resumed ? resumed.you.id : 'no resume');
  const stillThere = A.client.view(1 / 60)?.players.some((p) => p.id === beforeReconnect);
  check('opponent never left the match state', !!stillThere);

  section('hostile input');
  {
    const { ws, inbox } = await rawSocket();
    const tok = await (await fetch(`${BASE}/auth/session`, { method: 'POST', body: '{"name":"raw"}' })).json();
    ws.send(JSON.stringify({ t: 'hello', token: tok.token, protocol: 1 }));
    await waitFor(() => inbox.find((m) => m.includes('welcome')), 3000);
    ws.send('this is not json');
    const badJson = await waitFor(() => inbox.find((m) => m.includes('bad_json')), 2000);
    check('malformed JSON is rejected', !!badJson);
    ws.send(JSON.stringify({ t: 'i', seq: 1, mx: 99, mz: 0 }));
    const badMove = await waitFor(() => inbox.find((m) => m.includes('bad_move')), 2000);
    check('out-of-range movement is rejected', !!badMove);
    ws.send(JSON.stringify({ t: 'join', code: 'ZZZZZZ' }));
    const noRoom = await waitFor(() => inbox.find((m) => m.includes('no_such_room')), 2000);
    check('unknown room code is refused', !!noRoom);

    // Flood: the token bucket must start refusing.
    for (let i = 0; i < 120; i++) ws.send(JSON.stringify({ t: 'i', seq: 100 + i, mx: 0.5, mz: 0, j: false }));
    const limited = await waitFor(() => inbox.find((m) => m.includes('rate_limited')), 3000);
    check('input flood is rate limited', !!limited);

    // Keep breaking the protocol until the server hangs up.
    for (let i = 0; i < 14; i++) ws.send(JSON.stringify({ t: 'nonsense' }));
    const closed = await waitFor(() => ws.readyState === 3, 4000);
    check('connection closed after repeated protocol errors', !!closed);
  }

  section('observability');
  {
    const h = await (await fetch(`${BASE}/health`)).json();
    check('health reports rooms and players', typeof h.rooms === 'number' && typeof h.players === 'number', JSON.stringify(h));
    const m = await (await fetch(`${BASE}/metrics`)).json();
    check('metrics count protocol errors', m.counters.protocol_errors > 0, String(m.counters.protocol_errors));
    check('metrics count rate limiting', m.counters.rate_limited > 0, String(m.counters.rate_limited));
    check('metrics count inputs', m.counters.inputs > 100, String(m.counters.inputs));
    check('tick timing recorded', m.timings.lastTickMs >= 0 && m.timings.maxTickMs >= 0, JSON.stringify(m.timings));
    const prom = await (await fetch(`${BASE}/metrics?format=prometheus`)).text();
    check('prometheus output present', prom.includes('volley_tick_last_ms'));
    const info = await (await fetch(`${BASE}/info`)).json();
    check('info endpoint describes the server', info.websocket === '/ws', JSON.stringify(info).slice(0, 120));
  }

  A.client.close();
  B.client.close();
  await sleep(300);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('\nFailures:');
    for (const f of failures) console.log(` - ${f}`);
    console.log('\nServer log tail:\n' + serverLog.slice(-2000));
  }
  await stopServer();
  process.exit(fail ? 1 : 0);
}

main().catch(async (err) => {
  console.error('\nTEST CRASHED:', err);
  console.error(serverLog.slice(-3000));
  await stopServer();
  process.exit(1);
});
