// Tiny Chrome DevTools Protocol client, no dependencies.
// Enough to open pages, run JS in them, read the console and take screenshots.

import { setTimeout as sleep } from 'node:timers/promises';

export class Chrome {
  constructor({ port = 9333, userDataDir = '/tmp/chrome-ss', window = '900,700' } = {}) {
    this.port = port;
    this.userDataDir = userDataDir;
    this.window = window;
    this.proc = null;
    this.seq = 0;
    this.pending = new Map();
    this.consoleLines = [];
    this.errors = [];
  }

  async start() {
    const { spawn } = await import('node:child_process');
    this.proc = spawn('google-chrome', [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--enable-unsafe-swiftshader',
      '--use-gl=swiftshader',
      '--hide-scrollbars',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      `--remote-debugging-port=${this.port}`,
      `--user-data-dir=${this.userDataDir}`,
      `--window-size=${this.window}`,
      'about:blank',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', () => {});
    this.proc.stdout.on('data', () => {});
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/json/version`);
        if (r.ok) return await r.json();
      } catch {
        /* not up yet */
      }
      await sleep(100);
    }
    throw new Error('chrome did not start');
  }

  async newPage(url) {
    const res = await fetch(`http://127.0.0.1:${this.port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    if (!res.ok) throw new Error(`new page failed: ${res.status}`);
    const info = await res.json();
    const page = new Page(this, info.webSocketDebuggerUrl, info.id);
    await page.connect();
    return page;
  }

  async stop() {
    if (this.proc) {
      this.proc.kill('SIGKILL');
      this.proc = null;
    }
  }
}

export class Page {
  constructor(chrome, wsUrl, id) {
    this.chrome = chrome;
    this.wsUrl = wsUrl;
    this.id = id;
    this.ws = null;
    this.pending = new Map();
    this.seq = 0;
    this.console = [];
    this.errors = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.onopen = () => {
        this.send('Runtime.enable').catch(() => {});
        this.send('Page.enable').catch(() => {});
        this.send('Log.enable').catch(() => {});
        resolve();
      };
      ws.onerror = () => reject(new Error('cdp connect failed'));
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
          return;
        }
        if (msg.method === 'Runtime.consoleAPICalled') {
          const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
          this.console.push(`${msg.params.type}: ${text}`);
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params.exceptionDetails;
          this.errors.push(d.exception?.description || d.text);
        }
        if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
          this.errors.push(msg.params.entry.text);
        }
      };
    });
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`cdp timeout: ${method}`));
        }
      }, 20000);
    });
  }

  async goto(url) {
    await this.send('Page.navigate', { url });
    await sleep(400);
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text + ' ' + (res.exceptionDetails.exception?.description || ''));
    return res.result.value;
  }

  async waitFor(expression, timeoutMs = 15000, everyMs = 200) {
    const start = Date.now();
    for (;;) {
      try {
        const v = await this.eval(expression);
        if (v) return v;
      } catch {
        /* page may still be loading */
      }
      if (Date.now() - start > timeoutMs) return null;
      await sleep(everyMs);
    }
  }

  async screenshot(path) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, Buffer.from(res.data, 'base64'));
    return path;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}
