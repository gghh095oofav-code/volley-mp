// Live check against the deployed server: slot selection, backward compatibility,
// friend codes and reconnect. Node 20+.
//   node tools/live-slot.js [wss-url]
import { setTimeout as sleep } from 'node:timers/promises';
import { NetClient } from '../client/net-client.js';

const WS = process.argv[2] || 'wss://volley-mp.onrender.com/ws';
let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? ' — ' + detail : '')); }
}
async function waitFor(fn, ms = 12000, every = 60) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(every); }
}
function mk(name) {
  const s = { room: [], errors: [], statuses: [], quality: [], client: null };
  s.client = new NetClient({
    url: WS, name, pid: 'live' + name.toLowerCase() + Math.random().toString(16).slice(2, 8),
    onRoom: (m) => s.room.push(m), onError: (e) => s.errors.push(e),
    onStatus: (st) => s.statuses.push(st), onQuality: (q) => s.quality.push(q),
  });
  s.last = () => s.room[s.room.length - 1];
  s.me = () => { const r = s.last(); return r && r.players ? r.players.find((p) => p.code === s.client.friendCode) : null; };
  s.clear = () => { s.errors.length = 0; };
  return s;
}
const errOf = (s) => s.errors.find((e) => e.code) || null;

const A = mk('Ana'), B = mk('Bo');
await A.client.connect(); await B.client.connect();
const st = (s) => s.statuses.map((x) => (x && x.status) || x);
check('both clients connected and authenticated', st(A).includes('ready') && st(B).includes('ready'), JSON.stringify([st(A), st(B)]));

A.client.createRoom({ teamSize: 2 });
const created = await waitFor(() => A.last() && A.last().code);
check('room created', !!created, JSON.stringify(A.errors));
const code = created ? A.last().code : null;
check('creator got a friend code', /^[A-Z0-9]{6}$/.test(A.client.friendCode || ''), A.client.friendCode);

B.client.joinRoom(code);
const joined = await waitFor(() => B.last() && B.last().players && B.last().players.length === 2);
check('second client joined', !!joined, JSON.stringify(B.errors));
check('friend codes are distinct', A.client.friendCode !== B.client.friendCode);

// 1. exact slot on team 0
A.clear();
A.client.send({ t: 'team', team: 0, slot: 0 });
const a0 = await waitFor(() => A.me() && A.me().team === 0 && A.me().slot === 0);
check('a client can take slot 0 on team 0', !!a0, JSON.stringify(A.last() && A.last().players));

// 2. second exact slot on team 0
B.clear();
B.client.send({ t: 'team', team: 0, slot: 1 });
const b1 = await waitFor(() => B.me() && B.me().team === 0 && B.me().slot === 1);
check('another client can take slot 1 on team 0', !!b1, JSON.stringify(B.last() && B.last().players));

// 3. occupied slot
B.clear();
B.client.send({ t: 'team', team: 0, slot: 0 });
const taken = await waitFor(() => errOf(B));
check('an occupied slot is refused with slot_taken', !!taken && taken.code === 'slot_taken', JSON.stringify(B.errors));

// 4. slot the room does not have
B.clear();
B.client.send({ t: 'team', team: 0, slot: 3 });
const bad = await waitFor(() => errOf(B));
check('a slot the room does not have is refused with bad_slot', !!bad && bad.code === 'bad_slot', JSON.stringify(B.errors));

// 5. old client: no slot at all
B.clear();
B.client.send({ t: 'team', team: 1 });
const bOld = await waitFor(() => B.me() && B.me().team === 1);
check('a client that sends no slot still switches side', !!bOld, JSON.stringify(B.errors));
check('the server picked a free slot for it', !!(bOld && B.me().slot === 0), bOld && String(B.me().slot));

// 6. quality feed
const q = await waitFor(() => B.quality.find((x) => typeof x.rtt === 'number'), 6000);
check('quality feed is live', !!q, JSON.stringify(B.quality.slice(-1)));

// 7. reconnect keeps the seat
const seatBefore = { team: B.me() && B.me().team, slot: B.me() && B.me().slot };
B.statuses.length = 0;
B.client.ws.close();
const back = await waitFor(() => B.me() && B.me().team === seatBefore.team && B.me().slot === seatBefore.slot && B.last().players.length === 2, 20000);
check('a dropped client reconnects into the same slot', !!back, JSON.stringify({ seatBefore, statuses: B.statuses, players: B.last() && B.last().players }));

console.log(`\n${pass} passed, ${fail} failed  (${WS})`);
A.client.leave(); B.client.leave();
await sleep(400);
process.exit(fail ? 1 : 0);
