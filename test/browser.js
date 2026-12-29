// Browser test: two real Chrome pages play each other through the real server.
// Verifies rendering, that both clients agree on the authoritative score, and
// that neither page throws.
//
//   node test/browser.js

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { Chrome } from '../tools/cdp.js';

const PORT = 8400 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP_PORT = 9500 + Math.floor(Math.random() * 200);

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(`${name}${detail ? ' — ' + detail : ''}`); console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}

const server = spawn(process.execPath, ['server.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT), LOG_LEVEL: 'error', TEAM_SIZE: '1', SERVER_SECRET: 'browser-test-secret-0123456789' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

async function main() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) break;
    } catch { /* wait */ }
    await sleep(100);
  }

  // Two separate browser processes: Chrome throttles a background tab, so two
  // tabs in one browser would not both render or send input.
  const chrome = new Chrome({ port: CDP_PORT, userDataDir: `/tmp/ss-chrome-a-${CDP_PORT}`, window: '960,720' });
  await chrome.start();
  const chrome2 = new Chrome({ port: CDP_PORT + 1, userDataDir: `/tmp/ss-chrome-b-${CDP_PORT}`, window: '960,720' });
  await chrome2.start();

  console.log('== two browser clients');
  const a = await chrome.newPage('about:blank');
  await a.send('Page.bringToFront');
  await a.goto(`${BASE}/play.html?auto=1&name=Alpha&teamSize=1`);
  const room = await a.waitFor('window.__ss && window.__ss.room', 20000);
  check('first page created a room', !!room && /^[A-Z0-9]{6}$/.test(room), String(room));

  const b = await chrome2.newPage('about:blank');
  await b.send('Page.bringToFront');
  await b.goto(`${BASE}/play.html?auto=1&name=Beta&room=${room}`);
  const joined = await b.waitFor('window.__ss && window.__ss.room', 20000);
  check('second page joined the same room', joined === room, String(joined));

  const twoPlayers = await a.waitFor('window.__ss.players === 2', 20000);
  check('first page sees both players', !!twoPlayers);

  const playing = await a.waitFor("['serve','rally','point'].includes(window.__ss.phase)", 20000);
  check('match started in the browser', !!playing, await a.eval('window.__ss.phase'));

  await sleep(15000);

  const scoreA = await a.eval('window.__ss.score');
  const scoreB = await b.eval('window.__ss.score');
  const q = await a.eval('window.__ss.quality');
  check('score is identical on both clients (authoritative)', JSON.stringify(scoreA) === JSON.stringify(scoreB), `${JSON.stringify(scoreA)} vs ${JSON.stringify(scoreB)}`);
  check('points were scored', scoreA && scoreA[0] + scoreA[1] > 0, JSON.stringify(scoreA));
  check('quality feed is populated', !!q && typeof q.rtt === 'number', JSON.stringify(q));
  const realErrors = (page) => page.errors.filter((e) => !/favicon|status of 404/i.test(e));
  check('no uncaught errors on page A', realErrors(a).length === 0, realErrors(a).join(' | ').slice(0, 300));
  check('no uncaught errors on page B', realErrors(b).length === 0, realErrors(b).join(' | ').slice(0, 300));

  await a.screenshot('/downloads/mp-client-a.png');
  await b.screenshot('/downloads/mp-client-b.png');
  console.log('  screenshots: /downloads/mp-client-a.png, /downloads/mp-client-b.png');

  a.close();
  b.close();
  await chrome.stop();
  await chrome2.stop();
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
  console.error('BROWSER TEST CRASHED', err);
  console.error(serverLog.slice(-2000));
  server.kill('SIGKILL');
  process.exit(1);
});
