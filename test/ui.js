// Renders his mpui.js in a real browser and drives the lobby, so a UI bug like
// "[object HTMLButtonElement]" cannot reach a build again.
//
//   node test/ui.js

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { Chrome } from '../tools/cdp.js';

const PORT = 8750 + Math.floor(Math.random() * 90);
const STATIC_PORT = 8950 + Math.floor(Math.random() * 40);
const CDP = 9750 + Math.floor(Math.random() * 90);
const PAGE = `http://127.0.0.1:${STATIC_PORT}/index.html`;
const WS = `ws://127.0.0.1:${PORT}/ws`;

let pass = 0, fail = 0;
const check = (n, ok, d = '') => { if (ok) { pass++; console.log('  PASS  ' + n); } else { fail++; console.log('  FAIL  ' + n + (d ? ' — ' + d : '')); } };

const server = spawn(process.execPath, ['server.js'], {
  cwd: process.cwd(),
  env: { ...process.env, PORT: String(PORT), LOG_LEVEL: 'error', SERVER_SECRET: 'ui-test-secret-0123456789ab' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));
const statics = spawn('python3', ['-m', 'http.server', String(STATIC_PORT), '--bind', '127.0.0.1'], {
  cwd: new URL('../gametest', import.meta.url).pathname, stdio: ['ignore', 'ignore', 'ignore'],
});

async function main() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) break; } catch {}
    await sleep(100);
  }
  const chrome = new Chrome({ port: CDP, userDataDir: `/tmp/ss-ui-${CDP}`, window: '900,700' });
  await chrome.start();
  const p = await chrome.newPage('about:blank');
  await p.send('Page.bringToFront');
  await p.goto(`${PAGE}?net=${encodeURIComponent(WS)}`);

  const ready = await p.waitFor('!!document.getElementById("mpBtn")', 60000);
  check('Play online button appears in the menu', !!ready);

  await p.eval('document.getElementById("mpBtn").click()');
  const lobbyText = await p.waitFor('(function(){var el=document.getElementById("mp"); return el && !el.hidden ? el.innerText : null;})()', 20000);
  check('his lobby opens', !!lobbyText);
  check('no stringified elements in the lobby', !!lobbyText && !/\[object HTML/.test(lobbyText), String(lobbyText).slice(0, 160));
  check('2v2 and 4v4 buttons render as text', !!lobbyText && /2V2/i.test(lobbyText) && /4V4/i.test(lobbyText), String(lobbyText).slice(0, 120));
  await p.screenshot('/downloads/ui-lobby.png');

  const clickText = (t) => `(function(){var b=[...document.querySelectorAll('#mp button')].find(function(x){return x.textContent.trim()===${JSON.stringify(t)};}); if(!b) return false; b.click(); return true;})()`;
  check('can click Play online', await p.eval(clickText('Play online')));
  await sleep(600);
  const createText = await p.waitFor('(function(){var el=document.getElementById("mp"); return /create room/i.test(el.innerText) ? el.innerText : null;})()', 10000);
  check('create room screen renders', !!createText);
  check('create room screen shows the size buttons as text', !!createText && !/\[object HTML/.test(createText) && /4V4/i.test(createText), String(createText).slice(0, 140));

  check('4v4 can be selected', await p.eval(clickText('4v4')));
  await sleep(300);
  check('Create room is clickable', await p.eval(clickText('Create room')));

  const code = await p.waitFor('(function(){var el=document.querySelector("#mp .code"); return el && /^[A-Z0-9]{6}$/.test(el.textContent.trim()) ? el.textContent.trim() : null;})()', 20000);
  const roomText = await p.eval('document.getElementById("mp").innerText');
  const toastText = await p.eval('document.getElementById("mp-toast").textContent');
  check('a room opens with a 6-character code', !!code, `${code} | toast: ${toastText} | ${String(roomText).slice(0, 160)}`);
  check('the room is 4v4 as chosen, not silently 2v2', !!roomText && /4V4/i.test(roomText), String(roomText || '').slice(0, 120));
  check('room screen has no stringified elements', !!roomText && !/\[object HTML/.test(roomText));
  await p.screenshot('/downloads/ui-room.png');

  const errs = p.errors.filter((e) => !/favicon|404/i.test(e));
  check('no uncaught errors while driving the UI', errs.length === 0, errs.join(' | ').slice(0, 300));

  p.close();
  await chrome.stop();
  statics.kill('SIGKILL');
  server.kill('SIGTERM');
  await sleep(300);
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log(serverLog.slice(-800));
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error('UI TEST CRASHED', e); console.error(serverLog.slice(-1200)); statics.kill('SIGKILL'); server.kill('SIGKILL'); process.exit(1); });
