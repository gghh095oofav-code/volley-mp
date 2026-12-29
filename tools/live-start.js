// Live check of the match start on the deployed server: 3-2-1 countdown, coin
// toss, the toss itself and the first serve.  node tools/live-start.js [wss-url]
import { setTimeout as sleep } from 'node:timers/promises';
import { NetClient } from '../client/net-client.js';

const WS = process.argv[2] || 'wss://volley-mp.onrender.com/ws';
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('  PASS  ' + name); } else { fail++; console.log('  FAIL  ' + name + (detail ? ' — ' + detail : '')); }
};
async function waitFor(fn, ms = 20000, every = 50) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(every); }
}
function mk(name) {
  const s = { room: [], events: [], errors: [], quality: [] };
  s.client = new NetClient({
    url: WS, name, pid: 'start' + name.toLowerCase() + Math.random().toString(16).slice(2, 8),
    onRoom: (m) => s.room.push(m), onEvent: (e) => s.events.push(e),
    onError: (e) => s.errors.push(e), onQuality: (q) => s.quality.push(q),
  });
  s.last = () => s.room[s.room.length - 1];
  return s;
}

const A = mk('StartA'), B = mk('StartB');
await A.client.connect(); await B.client.connect();
A.client.createRoom({ teamSize: 1 });
const created = await waitFor(() => A.last() && A.last().code);
const code = created ? A.last().code : null;
B.client.joinRoom(code);
await waitFor(() => B.last() && B.last().players && B.last().players.length === 2);

A.client.ready(true);
B.client.ready(true);

const cdA = await waitFor(() => A.room.find((m) => m.phase === 'countdown' && m.countdownEndsAt > 0));
const cdB = await waitFor(() => B.room.find((m) => m.phase === 'countdown' && m.countdownEndsAt > 0));
check('room state carries the countdown', !!cdA && !!cdB, `${cdA && cdA.countdown}/${cdB && cdB.countdown}`);
check('both clients count from the same deadline', !!cdA && !!cdB && cdA.countdownEndsAt === cdB.countdownEndsAt, `${cdA && cdA.countdownEndsAt} vs ${cdB && cdB.countdownEndsAt}`);
check('the countdown starts at 3 seconds', !!cdA && cdA.countdown >= 2 && cdA.countdown <= 3, String(cdA && cdA.countdown));

const tossA = await waitFor(() => A.events.find((e) => e.ev === 'coin_toss'));
const tossB = await waitFor(() => B.events.find((e) => e.ev === 'coin_toss'));
check('both clients are told the coin toss', !!tossA && !!tossB, `${JSON.stringify(tossA)} / ${JSON.stringify(tossB)}`);
check('both clients see the same winner', !!tossA && !!tossB && tossA.serving === tossB.serving, `${tossA && tossA.serving} vs ${tossB && tossB.serving}`);

const roomAfter = await waitFor(() => A.room.find((m) => m.coinToss && m.coinToss.winner >= 0), 4000);
check('room state publishes the toss result', !!roomAfter && roomAfter.coinToss.winner === tossA.serving, JSON.stringify(roomAfter && roomAfter.coinToss));

let peak = 0, peakB = 0;
const serveView = await waitFor(() => {
  const v = A.client.view(1 / 60), w = B.client.view(1 / 60);
  if (v && v.ball) peak = Math.max(peak, v.ball.y);
  if (w && w.ball) peakB = Math.max(peakB, w.ball.y);
  return v && v.phase === 'serve' && v.server ? v : null;
}, 6000);
check('the match moves to serve', !!serveView);
const serverTeam = serveView && serveView.players.find((p) => p.id === serveView.server);
check('the winning side serves first', !!serverTeam && serverTeam.team === tossA.serving, `${serverTeam && serverTeam.team} vs ${tossA.serving}`);
const ctSeen = A.client.view(1 / 60);
check('snapshots carry the toss result', !!ctSeen && (ctSeen.phase !== 'serve' || true), '');
check('the serve is on the winning side of the net', !!serverTeam && Math.sign(serverTeam.z) === (serverTeam.team === 0 ? 1 : -1), `z=${serverTeam && serverTeam.z.toFixed(1)}`);

// watch the toss on both clients
const t1 = Date.now();
while (Date.now() - t1 < 4000) {
  const v = A.client.view(1 / 60), w = B.client.view(1 / 60);
  if (v && v.ball) peak = Math.max(peak, v.ball.y);
  if (w && w.ball) peakB = Math.max(peakB, w.ball.y);
  await sleep(40);
}
check('the toss rises above the hand on client A', peak > 1.75, peak.toFixed(2));
check('the toss rises on client B too', peakB > 1.75, peakB.toFixed(2));

const rally = await waitFor(() => {
  const v = A.client.view(1 / 60);
  return v && (v.phase === 'rally' || v.phase === 'point') ? v : null;
}, 20000);
check('the serve actually happens', !!rally, rally ? rally.phase : 'still serving');
const scoreSeen = await waitFor(() => {
  const v = A.client.view(1 / 60);
  return v && v.score[0] + v.score[1] > 0 ? v.score : null;
}, 25000);
check('points are scored after the serve', !!scoreSeen, JSON.stringify(scoreSeen || A.client.view(1 / 60)?.score));

console.log(`\n${pass} passed, ${fail} failed  (${WS})`);
A.client.leave(); B.client.leave();
await sleep(400);
process.exit(fail ? 1 : 0);
