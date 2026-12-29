// Checks the adapter mpui.js talks to, against the real server.
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { NetClient } from '../client/net-client.js';

globalThis.SSNetClient = NetClient;
await import('../client/net-adapter.js');

const PORT = 8800 + Math.floor(Math.random() * 90);
const WS = `ws://127.0.0.1:${PORT}/ws`;
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { if (ok) { pass++; console.log('  PASS  ' + n); } else { fail++; console.log('  FAIL  ' + n + (d ? ' — ' + d : '')); } };

const srv = spawn(process.execPath, ['server.js'], { cwd: process.cwd(), env: { ...process.env, PORT: String(PORT), LOG_LEVEL: 'error', SERVER_SECRET: 'adapter-test-secret-0123456789' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) break; } catch {} await sleep(100); }

const events = [];
const A = globalThis.createSSAdapter({ url: WS, name: 'A' });
const B = globalThis.createSSAdapter({ url: WS, name: 'B' });
A.on('room', r => events.push(['room', r]));
A.on('start', d => events.push(['start', d]));
A.on('stats', s => events.push(['stats', s]));
B.on('invite', i => events.push(['invite', i])); // the invite lands on the invitee

const aHello = await A.hello('adapterpidA1234', 'A');
check('hello returns a 6-character friend code', /^[A-Z0-9]{6}$/.test(aHello.code), aHello.code);
const bHello = await B.hello('adapterpidB1234', 'B');
check('second player gets a different code', aHello.code !== bHello.code, `${aHello.code}/${bHello.code}`);

const room = await A.createRoom({ size: 1, bots: false });
check('createRoom returns the mpui room shape', !!room && room.code && room.size === 1 && Array.isArray(room.players), JSON.stringify(room).slice(0, 160));
check('the room marks me by friend code', room.players.some(p => p.id === aHello.code), JSON.stringify(room.players.map(p => p.id)));

const bRoom = await B.joinRoom(room.code);
check('joinRoom returns the same room', bRoom.code === room.code);
check('two players listed', bRoom.players.length === 2, String(bRoom.players.length));

const presence = await A.presence([bHello.code, 'ZZZZZZ']);
check('presence answers in mpui shape', presence.length === 2 && presence[0].online === true && presence[1].online === false, JSON.stringify(presence));

const inviteResult = await A.invite(bHello.code);
check('invite returns "delivered"', inviteResult === 'delivered', String(inviteResult));
const offlineInvite = await A.invite('ZZZZZZ');
check('invite to an unknown code returns invite_offline', offlineInvite === 'invite_offline', String(offlineInvite));
const inviteEvent = events.find(e => e[0] === 'invite');
check('invite event reaches the listener', !!inviteEvent && inviteEvent[1].room === room.code, JSON.stringify(inviteEvent));

await A.setReady(true);
await B.setReady(true);
await A.start();
for (let i = 0; i < 40 && !events.find(e => e[0] === 'start'); i++) await sleep(100);
const startEvent = events.find(e => e[0] === 'start');
check('start arrives as an event with the room', !!startEvent && startEvent[1].room.code === room.code);
const statsEvent = events.find(e => e[0] === 'stats' && typeof e[1].ping === 'number');
check('stats feed ping and loss for the HUD', !!statsEvent, JSON.stringify(statsEvent));

let badCode = null;
try { await A.joinRoom('AAAAAA'); } catch (e) { badCode = e.code; }
check('unknown room rejects with room_not_found', badCode === 'room_not_found', String(badCode));

A.close(); B.close();
srv.kill('SIGTERM');
await sleep(200);
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) console.log(log.slice(-800));
process.exit(fail ? 1 : 0);
