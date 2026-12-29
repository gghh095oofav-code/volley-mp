// Live check that bots actually play: two humans plus bots on the deployed
// server, then every bot's displacement is measured from the snapshots.
//   node tools/live-bots.js [wss-url] [teamSize]
import { setTimeout as sleep } from 'node:timers/promises';
import { NetClient } from '../client/net-client.js';

const WS = process.argv[2] || 'wss://volley-mp.onrender.com/ws';
const TEAM_SIZE = Number.parseInt(process.argv[3] || '2', 10);
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { if (ok) { pass++; console.log('  PASS  ' + n); } else { fail++; console.log('  FAIL  ' + n + (d ? ' — ' + d : '')); } };
async function waitFor(fn, ms = 20000, every = 50) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(every); }
}
function mk(name) {
  const s = { room: [], events: [], errors: [] };
  s.client = new NetClient({
    url: WS, name, pid: 'bots' + name.toLowerCase() + Math.random().toString(16).slice(2, 8),
    onRoom: (m) => s.room.push(m), onEvent: (e) => s.events.push(e), onError: (e) => s.errors.push(e),
  });
  s.last = () => s.room[s.room.length - 1];
  return s;
}

const A = mk('BotA'), B = mk('BotB');
await A.client.connect(); await B.client.connect();
A.client.createRoom({ teamSize: TEAM_SIZE, bots: true });
const created = await waitFor(() => A.last() && A.last().code);
const code = created ? A.last().code : null;
B.client.joinRoom(code);
await waitFor(() => B.last() && B.last().players && B.last().players.length >= 2);
A.client.ready(true);
B.client.ready(true);
await waitFor(() => A.events.find((e) => e.ev === 'match_start'), 15000);
// Bots are added when the match starts, so read them from the room state after it.
const withBots = await waitFor(() => A.room.find((m) => m.players && m.players.some((p) => p.bot)), 15000);
const botIds = withBots ? withBots.players.filter((p) => p.bot).map((p) => p.id) : [];
check(`${TEAM_SIZE}v${TEAM_SIZE} room lists bots`, botIds.length > 0, JSON.stringify(withBots && withBots.players.map((p) => ({ id: p.id, bot: p.bot, team: p.team, slot: p.slot }))));
await waitFor(() => {
  const v = A.client.view(1 / 60);
  return v && v.phase === 'rally' ? v : null;
}, 25000);

const track = new Map(botIds.map((id) => [id, { start: null, last: null, max: 0, path: 0 }]));
const t0 = Date.now();
while (Date.now() - t0 < 25000) {
  const v = A.client.view(1 / 60);
  if (v) {
    for (const p of v.players) {
      const t = track.get(p.id);
      if (!t) continue;
      if (!t.start) t.start = { x: p.x, z: p.z };
      if (t.last) t.path += Math.hypot(p.x - t.last.x, p.z - t.last.z);
      t.last = { x: p.x, z: p.z };
      const d = Math.hypot(p.x - t.start.x, p.z - t.start.z);
      if (d > t.max) t.max = d;
    }
  }
  await sleep(60);
}
for (const [id, t] of track) {
  const fmt = (v) => (v == null ? 'n/a' : v.toFixed(2));
  console.log(`  ${id}: start (${fmt(t.start && t.start.x)}, ${fmt(t.start && t.start.z)}) -> now (${fmt(t.last && t.last.x)}, ${fmt(t.last && t.last.z)})  max ${fmt(t.max)} m, path ${fmt(t.path)} m`);
}
const rows = [...track.values()];
check('every bot moved', rows.every((t) => t.max > 1.5), JSON.stringify(rows.map((t) => +t.max.toFixed(2))));
check('every bot kept moving', rows.every((t) => t.path > 3), JSON.stringify(rows.map((t) => +t.path.toFixed(2))));
const va = A.client.view(1 / 60), vb = B.client.view(1 / 60);
const byId = (v) => new Map((v ? v.players : []).filter((p) => botIds.includes(p.id)).map((p) => [p.id, p]));
const ma = byId(va), mb = byId(vb);
let worst = 0;
for (const [id, p] of ma) {
  const q = mb.get(id);
  if (!q) { worst = 99; break; }
  worst = Math.max(worst, Math.hypot(p.x - q.x, p.z - q.z));
}
check('both clients see the bots in the same places', worst < 0.35, `worst gap ${worst.toFixed(2)} m`);

console.log(`\n${pass} passed, ${fail} failed  (${WS}, ${TEAM_SIZE}v${TEAM_SIZE})`);
A.client.leave(); B.client.leave();
await sleep(400);
process.exit(fail ? 1 : 0);
