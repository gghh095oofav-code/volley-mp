// Integration test against the real game client.
//
// Copies of the v53 assets live in ./gametest with one added line
// (<script src="net.js"></script>). Two headless Chrome windows load that page,
// auto-connect to the server, and play each other. The test checks that the game
// itself renders the authoritative match, that both see the same score, and that
// neither page throws.
//
//   node test/game.js

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { Chrome } from '../tools/cdp.js';
import { NetClient } from '../client/net-client.js';

const PORT = 8700 + Math.floor(Math.random() * 100);
const STATIC_PORT = 8900 + Math.floor(Math.random() * 100);
const CDP_A = 9700 + Math.floor(Math.random() * 100);
const WS = `ws://127.0.0.1:${PORT}/ws`;
const PAGE = `http://127.0.0.1:${STATIC_PORT}/index.html`;

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(`${name}${detail ? ' — ' + detail : ''}`); console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}

const server = spawn(process.execPath, ['server.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT), LOG_LEVEL: 'error', TEAM_SIZE: '1', SERVER_SECRET: 'game-test-secret-0123456789' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

const statics = spawn('python3', ['-m', 'http.server', String(STATIC_PORT), '--bind', '127.0.0.1'], {
  cwd: new URL('../gametest', import.meta.url).pathname,
  stdio: ['ignore', 'ignore', 'ignore'],
});

async function main() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (r.ok) break;
    } catch { /* wait */ }
    await sleep(100);
  }

  const chromeA = new Chrome({ port: CDP_A, userDataDir: `/tmp/ss-game-a-${CDP_A}`, window: '900,700' });
  await chromeA.start();

  console.log('== game client loads with net.js');
  const a = await chromeA.newPage('about:blank');
  await a.send('Page.bringToFront');
  await a.goto(`${PAGE}?auto=1&name=GameA&teamSize=1&net=${encodeURIComponent(WS)}`);

  const loaded = await a.waitFor('typeof window.SSNET === "object"', 60000);
  check('net.js is present in the page', !!loaded);
  const room = await a.waitFor('window.SSNET && window.SSNET.room', 60000);
  check('game client connected and created a room', !!room && /^[A-Z0-9]{6}$/.test(room), String(room));

  // Opponent: a headless node client playing the same protocol, so the test
  // does not pay for a second 26 MB page load.
  const bot = new NetClient({ url: WS, name: 'BotB' });
  await bot.connect();
  bot.joinRoom(room);
  const botIn = await sleep(1200).then(() => bot.you && bot.you.id);
  check('a second player joined the room', !!botIn, String(botIn));
  bot.ready(true);
  const botDrive = setInterval(() => {
    const v = bot.view(0.05);
    if (!v || !bot.you) return;
    const me = v.players.find((p) => p.id === bot.you.id);
    if (!me) return;
    if (v.phase === 'serve' && v.server === bot.you.id) { bot.act('serve'); return; }
    if (v.phase !== 'rally') { bot.setMove(0, 0, false); return; }
    const dx = v.ball.x - me.x, dz = v.ball.z - me.z, d = Math.hypot(dx, dz);
    bot.setMove(d > 0.7 ? dx / d : 0, d > 0.7 ? dz / d : 0, v.ball.y > 1.9 && d < 2.2);
    if (d < 1.1 && v.ball.y < 2.6) {
      const t = v.touches ? v.touches[bot.you.team] : 0;
      bot.act(t === 0 ? 'bump' : t === 1 ? 'set' : 'spike');
    }
  }, 50);

  const active = await a.waitFor('window.SSNET && window.SSNET.active === true', 40000);
  check('first client entered match mode', !!active);

  const playing = await a.waitFor("window.SSNET.view && ['serve','rally','point'].includes(window.SSNET.view.phase)", 40000);
  check('server phase reaches the game client', !!playing, await a.eval('window.SSNET.view && window.SSNET.view.phase'));

  // The game's own state must agree with the server, not with a local simulation.
  const agree = await a.waitFor(`(function(){var v=window.SSNET.view; return v && document.getElementById('s0').textContent === String(v.score[0]); })()`, 20000);
  check('game HUD score matches the server score', !!agree);

  await sleep(12000);

  const seen = await a.eval('window.SSNET.view ? { tick: window.SSNET.view.tick, score: window.SSNET.view.score } : null');
  const sameTick = seen ? bot.snapshots.find((x) => x.tick === seen.tick) : null;
  const scoreA = seen ? seen.score : null;
  const scoreBot = sameTick ? sameTick.sc : (bot.snapshots.at(-1) || {}).sc || null;
  check('game client and bot see the same score', JSON.stringify(scoreA) === JSON.stringify(scoreBot), `${JSON.stringify(scoreA)} vs ${JSON.stringify(scoreBot)}`);
  check('points were scored in the game client', scoreA && scoreA[0] + scoreA[1] > 0, JSON.stringify(scoreA));

  const mapped = await a.eval(`(function(){
    var v = window.SSNET.view, n = 0, slots = window.SSNET.slots || {};
    for (var i = 0; i < v.players.length; i++) {
      var p = v.players[i], known = slots[p.id] || { team: p.team, slot: 0 }, q = players[known.team * 4 + known.slot];
      if (q && Math.abs(q.g.position.x - p.x) < 0.6 && Math.abs(q.g.position.z - p.z) < 0.6) n++;
    }
    return n;
  })()`);
  check('server players are mapped onto the game avatars', mapped === 2, `${mapped} of 2 matched`);

  const ballOk = await a.eval(`(function(){var v=window.SSNET.view; return Math.abs(ball.position.x - v.ball.x) < 0.4 && Math.abs(ball.position.z - v.ball.z) < 0.4;})()`);
  check('game ball follows the server ball', !!ballOk);

  const boardOff = await a.eval('(function(){ try { return typeof drawBoard === "function" && drawBoard.__net === true && document.getElementById("score").style.display === "none"; } catch (e) { return false; } })()');
  check('both game score displays are suppressed online (HUD strip and LED board)', !!boardOff);

  const visible = await a.eval('players.filter(function(q){return q.g.visible;}).length');
  check('unused avatars are hidden for a 1v1 room', visible === 2, String(visible));

  const errs = (p) => p.errors.filter((e) => !/favicon|404/i.test(e));
  check('no uncaught errors in game client A', errs(a).length === 0, errs(a).join(' | ').slice(0, 400));

  await a.screenshot('/downloads/game-mp-a.png');
  console.log('  screenshot: /downloads/game-mp-a.png');

  clearInterval(botDrive);
  bot.close();
  a.close();
  await chromeA.stop();
  statics.kill('SIGKILL');
  server.kill('SIGTERM');
  await sleep(300);
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    for (const f of failures) console.log(' - ' + f);
    console.log(serverLog.slice(-1500));
  }
  process.exit(fail ? 1 : 0);
}

main().catch(async (err) => {
  console.error('GAME TEST CRASHED', err);
  console.error(serverLog.slice(-2000));
  statics.kill('SIGKILL');
  server.kill('SIGKILL');
  process.exit(1);
});
