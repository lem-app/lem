// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A measurement, not a check: skipped unless RT_MEASURE=echo
// (RT_MEASURE=echo scripts/rt-box.sh --shards 1 echo-delivery). How long after a keydown a
// terminal's echo is handled, parsed and drawn, at rest and while output prints, on the frame's
// own path and on others the browser could deliver it by. Each cell writes its raw keys to
// results/echo/<cell>.json and prints one summary line. RT_ECHO_KEYS sets the keys a cell types;
// RT_ECHO_TRACE=<pattern> runs the cells it matches under a Chromium trace, with 40.
//
// What it changes for the run, in the browser only (Playwright routes, never the served files):
// the cursor made steady in term.js; and, for the cells that need them, the terminal page's
// Content-Security-Policy with worker-src 'self' or a connect-src for the probe WebSocket, and a
// worker script served from the frame's origin.

import { chromium, expect, test, type Browser, type Frame, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { RES, activateFrame, open, originOf, resourceFrame, signIn } from '../lib/rt.ts';
import { WORKER_PATH, echoHook, workerSource, type Cfg, type Key, type Path, type Report } from '../lib/echo-probe.ts';

const ON = process.env.RT_MEASURE === 'echo';
// Playwright's own trace takes a snapshot of every frame's DOM after each key: a millisecond of
// main thread, a forced layout, right where the echo is.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
const KEYS = Number(process.env.RT_ECHO_KEYS || 120);
const WS_PORT = 9443;
const WS_URL = `wss://wsprobe.lem.test:${WS_PORT}/echo`;
const OUT = 'results/echo';
// Cells whose name matches are run under a Chromium trace, kept beside their figures.
const TRACE = process.env.RT_ECHO_TRACE ? new RegExp(process.env.RT_ECHO_TRACE) : null;
const TRACE_CATEGORIES = ['-*', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame',
  'toplevel', 'blink.user_timing', 'latencyInfo', 'benchmark', 'cc', 'viz', 'input', 'scheduler', 'renderer.scheduler',
  'disabled-by-default-renderer.scheduler', 'sequence_manager', 'disabled-by-default-devtools.timeline.stack',
  'disabled-by-default-devtools.timeline.invalidationTracking'];
const FRAME_MS = 1000 / 60;

type Load = 'rest' | 'lines100' | 'heavy';
const LOADS: Record<Load, string | null> = { rest: null, lines100: 'stream 1 10', heavy: 'stream 20 10' };

const base: Cfg = { path: 'product', renderer: 'auto', rafLoop: false, keyRaf: false, syncRender: false, elementTiming: true, ws: WS_URL, worker: WORKER_PATH, desync: false, inputApi: false, syncWrite: false, cancelKeypress: false, sabAsync: false, marks: false };

// The probe WebSocket: sends back each message. In the test process, on the box's own certificate.
function echoServer(): Promise<{ close(): void }> {
  const server = createServer({ key: readFileSync('/certs/server.key'), cert: readFileSync('/certs/server.fullchain.crt') }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://lab.lem.test');
    const isolate: Record<string, string> = url.searchParams.get('coi') === '1'
      ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'cross-origin' }
      : url.searchParams.get('dip') === '1'
        ? { 'Document-Isolation-Policy': 'isolate-and-require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' }
        : {};
    if (url.pathname === '/lab') return void res.writeHead(200, { 'Content-Type': 'text/html', ...isolate }).end(labPage(url.searchParams));
    if (url.pathname === '/lab-worker.js') return void res.writeHead(200, { 'Content-Type': 'text/javascript', ...isolate }).end(LAB_WORKER);
    if (url.pathname === '/host') {
      return void res.writeHead(200, { 'Content-Type': 'text/html' }).end(
        `<!DOCTYPE html><title>host</title><body style="margin:0"><iframe sandbox="allow-scripts allow-same-origin" style="border:0;width:800px;height:500px" src="https://lab.lem.test:${WS_PORT}/lab?${url.searchParams}"></iframe>`);
    }
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket: Duplex) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    (socket as unknown as { setNoDelay(v: boolean): void }).setNoDelay(true);
    let buf = Buffer.alloc(0);
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      // Small masked frames only: the probe sends one byte.
      while (buf.length >= 6) {
        const len = buf[1]! & 0x7f;
        if (len > 125 || buf.length < 6 + len) return;
        const mask = buf.subarray(2, 6);
        const body = Buffer.from(buf.subarray(6, 6 + len));
        for (let i = 0; i < len; i++) body[i]! ^= mask[i % 4]!;
        const op = buf[0]! & 0x0f;
        buf = buf.subarray(6 + len);
        if (op === 8) return void socket.end();
        if (op === 1 || op === 2) socket.write(Buffer.concat([Buffer.from([0x80 | op, len]), body]));
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((done) => server.listen(WS_PORT, '127.0.0.1', () => done({ close: () => server.close() })));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The running browser's own command line: the process tree is this box's alone. */
function browserArgs(): string[] {
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    let args: string[] = [];
    try {
      args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    } catch {
      continue;
    }
    if (args.some((a) => a.startsWith('--disable-features=')) && !args.some((a) => a.startsWith('--type='))) return args;
  }
  throw new Error('no browser process found');
}

// The lab: a page of this spec's own, no Lem code, for what the frame cannot be made to show
// (the same code as a top-level page and in a sandboxed frame of another site; shared memory).
// A key is sent over the probe WebSocket and its echo written into the page.
const LAB_WORKER = `
const abs = () => performance.timeOrigin + performance.now();
let ws = null;
let cells = null;
onmessage = (e) => {
  const m = e.data;
  if (m.k !== undefined) return ws.send(new Uint8Array([m.k]));
  if (m.sab) cells = new Int32Array(m.sab);
  ws = new WebSocket(m.ws);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => postMessage({ ready: true });
  ws.onmessage = (ev) => {
    const code = new Uint8Array(ev.data)[0];
    if (cells) {
      Atomics.store(cells, 1, code);
      Atomics.add(cells, 0, 1);
      Atomics.notify(cells, 0);
      if (m.wake) postMessage({ echo: code, t: abs() });
    } else postMessage({ echo: code, t: abs() });
  };
};
`;

function labPage(q: URLSearchParams): string {
  const cfg = { mode: q.get('mode') ?? 'ws-main', dirty: q.get('dirty') === '1', frames: q.get('frames') === '1', ws: WS_URL };
  return `<!DOCTYPE html><meta charset="utf-8"><title>lab</title>
<body style="margin:0;font:14px monospace"><div id="typed" style="height:20px"></div><div id="out" style="height:20px"></div><div id="marks"></div>
<script>
const cfg = ${JSON.stringify(cfg)};
const abs = () => performance.timeOrigin + performance.now();
const E = window.__echo = { keys: [], frames: [], armed: false, ready: false, notes: { isolated: self.crossOriginIsolated === true, top: window.top === window } };
let k = null, etN = 0;
const etKeys = new Map();
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    const key = etKeys.get(e.identifier);
    if (!key) continue;
    key.tPresented = performance.timeOrigin + e.renderTime;
    if (e.presentationTime) key.tPresentation = performance.timeOrigin + e.presentationTime;
  }
}).observe({ type: 'element' });
const out = document.getElementById('out');
const draw = (code, tRecv, ts) => {
  if (k === null || k.code !== code || k.tMsg !== undefined) return;
  const key = k;
  key.tRecv = tRecv;
  key.tMsg = key.tParsed = key.tDom = abs();
  out.textContent = String.fromCharCode(code) + ' ' + E.keys.length;
  const d = document.createElement('div');
  d.setAttribute('elementtiming', 'k' + (++etN));
  d.textContent = String.fromCharCode(48 + (etN % 70));
  etKeys.set('k' + etN, key);
  document.getElementById('marks').replaceChildren(d);
  // Already inside a frame: this one carries it.
  ((then) => (ts === undefined ? requestAnimationFrame(then) : then(ts)))((ts) => {
    key.frameTs = performance.timeOrigin + ts;
    key.tFrame = abs();
    const mc = new MessageChannel();
    mc.port1.onmessage = () => { key.tPainted = abs(); };
    mc.port2.postMessage(0);
  });
};
let send = null;
let cells = null;
if (cfg.mode === 'ws-main') {
  const ws = new WebSocket(cfg.ws);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { E.ready = true; };
  ws.onmessage = (m) => draw(new Uint8Array(m.data)[0], abs());
  send = (c) => ws.send(new Uint8Array([c]));
} else {
  const w = new Worker('/lab-worker.js' + location.search);
  const init = { ws: cfg.ws };
  if (cfg.mode.startsWith('sab')) {
    try {
      init.sab = new SharedArrayBuffer(8);
      cells = new Int32Array(init.sab);
    } catch (e) { E.notes.sab = String(e); }
    init.wake = cfg.mode === 'sab-raf';
  }
  w.onmessage = (e) => {
    if (e.data.ready) E.ready = cells !== null || cfg.mode === 'worker-post';
    else draw(e.data.echo, e.data.t);
  };
  w.postMessage(init);
  send = (c) => w.postMessage({ k: c });
  if (cfg.mode === 'sab-async' && cells) {
    const wait = (seen) => {
      const r = Atomics.waitAsync(cells, 0, seen);
      const next = () => { draw(Atomics.load(cells, 1), abs()); wait(Atomics.load(cells, 0)); };
      if (r.async) r.value.then(next); else next();
    };
    wait(0);
  }
}
let seenInFrame = 0;
if (cfg.frames) {
  const loop = (ts) => {
    // What the worker left is taken at the start of every frame.
    if (cfg.mode === 'sab-raf' && cells && Atomics.load(cells, 0) !== seenInFrame) {
      seenInFrame = Atomics.load(cells, 0);
      draw(Atomics.load(cells, 1), abs(), ts);
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}
const typed = document.getElementById('typed');
window.addEventListener('keydown', (e) => {
  if (!E.armed || e.key.length !== 1) return;
  k = { code: e.key.charCodeAt(0), t0: performance.timeOrigin + e.timeStamp, tH: abs() };
  E.keys.push(k);
  if (cfg.dirty) typed.textContent = 'key ' + E.keys.length;
  const seen = cells ? Atomics.load(cells, 0) : 0;
  send(k.code);
  if (cfg.mode === 'sab-spin' && cells) {
    // The key's own task waits for the echo, 4 ms at most.
    const until = performance.now() + 4;
    while (Atomics.load(cells, 0) === seen && performance.now() < until);
    if (Atomics.load(cells, 0) !== seen) draw(Atomics.load(cells, 1), abs());
    else k.spinMissed = true;
  }
});
E.report = () => ({ keys: E.keys, frames: E.frames, renderer: 'lab', isolated: self.crossOriginIsolated === true, notes: E.notes });
</script>`;
}

async function measureLab(browser: Browser, query: string, framed: boolean): Promise<Report> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`https://${framed ? 'evil.test' : 'lab.lem.test'}:${WS_PORT}/${framed ? 'host' : 'lab'}?${query}`);
    const f = framed ? page.frames().find((x) => x.url().includes('/lab?'))! : page.mainFrame();
    await f.locator('#out').click();
    await expect.poll(() => f.evaluate(() => (window as unknown as { __echo: { ready: boolean } }).__echo.ready), { timeout: 15_000, message: `the lab is not ready: ${query}` }).toBe(true);
    await f.evaluate(() => {
      (window as unknown as { __echo: { armed: boolean } }).__echo.armed = true;
    });
    await sleep(300);
    for (let i = 0; i < KEYS; i++) {
      const key = String.fromCharCode(65 + (i % 26));
      await page.keyboard.down(key);
      await sleep(35 + Math.random() * 30);
      await page.keyboard.up(key);
      await sleep(45 + Math.random() * 50);
    }
    await sleep(300);
    return (await f.evaluate(() => (window as unknown as { __echo: { report(): unknown } }).__echo.report())) as Report;
  } finally {
    await context.close();
  }
}

function screen(f: Frame): Promise<string> {
  return f.evaluate(() => {
    const t = (window as unknown as { __echo: { term: { rows: number; buffer: { active: { viewportY: number; getLine(y: number): { translateToString(trim: boolean): string } | undefined } } } | null } }).__echo.term;
    if (t === null) return '';
    const b = t.buffer.active;
    let s = '';
    for (let i = 0; i < t.rows; i++) s += (b.getLine(b.viewportY + i)?.translateToString(true) ?? '') + '\n';
    return s;
  });
}

async function measure(browser: Browser, cfg: Cfg, load: Load, trace: string | null = null): Promise<Report> {
  // The WebSocket probes connect where neither the terminal page's policy nor the dashboard's
  // allows: for those cells alone the context ignores every page's policy. (Rewriting the page's
  // header instead leaves Chromium not knowing the page's own address, and it then refuses the
  // page a connection to this box's loopback.)
  const context = await browser.newContext({ bypassCSP: cfg.path === 'parent-forward' || cfg.path === 'ws-main' });
  try {
    await context.addInitScript({ content: echoHook(cfg) });
    // The cursor made steady, as the frame is about to be: a blinking one is an animation that
    // never ends, which is its own effect on every figure here.
    await context.route('**/__bitbang__/term.js', async (route) => {
      const r = await route.fetch();
      const body = await r.text();
      const steady = body.replace('cursorBlink: true,', 'cursorBlink: false,').replace('term.options.cursorBlink = !on;', '');
      if (steady === body) throw new Error('term.js has no blinking cursor to make steady: the patch is stale');
      await route.fulfill({ response: r, body: steady });
    });
    const needsWorker = cfg.path.includes('worker');

    if (needsWorker) {
      await context.route('**/__bb/term', async (route) => {
        const r = await route.fetch({ headers: { ...route.request().headers(), 'sec-fetch-dest': 'iframe' } });
        const headers = r.headers();
        let csp = headers['content-security-policy'] ?? '';
        csp = csp.replace("worker-src 'none'", "worker-src 'self'");
        // Shared memory, for this document alone: nothing changes for the dashboard that frames it.
        const isolation: Record<string, string> = cfg.path === 'probe-worker-sab' ? { 'document-isolation-policy': 'isolate-and-require-corp' } : {};
        await route.fulfill({ response: r, headers: { ...headers, ...isolation, 'content-security-policy': csp } });
      });
      const workerHeaders: Record<string, string> = { 'content-type': 'text/javascript' };
      if (cfg.path === 'probe-worker-sab') {
        workerHeaders['document-isolation-policy'] = 'isolate-and-require-corp';
        workerHeaders['cross-origin-resource-policy'] = 'same-origin';
      }
      await context.route(`**${WORKER_PATH}`, (route) => route.fulfill({ status: 200, headers: workerHeaders, body: workerSource }));
    }
    const page = await context.newPage();
    await signIn(page);
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    const type = async (line: string, want: string) => {
      await page.keyboard.type(`${line}\r`);
      await expect.poll(() => screen(f), { timeout: 15_000 }).toContain(want);
    };
    await type('more', 'more-output-2');
    if (cfg.path.startsWith('probe-')) await type('echoprobe', 'probe on');
    await expect.poll(() => f.evaluate(() => (window as unknown as { __echo: { ready: boolean; notes: unknown } }).__echo.ready), { timeout: 15_000, message: `the ${cfg.path} path is not ready` }).toBe(true);
    const command = LOADS[load];
    if (command !== null) await type(command, 'out 0');
    await sleep(1500);
    await f.evaluate(() => {
      (window as unknown as { __echo: { armed: boolean } }).__echo.armed = true;
    });
    await sleep(300);
    if (trace !== null) await browser.startTracing(page, { categories: TRACE_CATEGORIES });
    for (let i = 0; i < (trace !== null ? Math.min(KEYS, 40) : KEYS); i++) {
      const key = String.fromCharCode(65 + (i % 26));
      await page.keyboard.down(key);
      await sleep(35 + Math.random() * 30);
      await page.keyboard.up(key);
      await sleep(45 + Math.random() * 50);
    }
    await sleep(300);
    if (trace !== null) {
      mkdirSync(OUT, { recursive: true });
      writeFileSync(`${OUT}/${trace}.trace.json`, await browser.stopTracing());
    }
    const report = await f.evaluate(() => {
      const e = (window as unknown as { __echo: { armed: boolean; report(): unknown } }).__echo;
      e.armed = false;
      return e.report();
    });
    if (command !== null) await page.keyboard.press('Control+c');
    return report as Report;
  } finally {
    await context.close();
  }
}

const pct = (v: number[], p: number) => {
  if (v.length === 0) return NaN;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};
const three = (v: number[]) => (v.length === 0 ? '      -      ' : `${pct(v, 50).toFixed(1)}/${pct(v, 95).toFixed(1)}/${pct(v, 99).toFixed(1)}`);

interface Summary {
  cell: string;
  n: number;
  lost: number;
  handler: string;
  msg: string;
  parsed: string;
  dom: string;
  painted: string;
  presented: string;
  frames: Record<string, number>;
  load1: string;
}

/** Frames counted on the 60 Hz grid the frame's timestamp sits on: 0 when the frame that carried
 * the glyph had begun before the key (the key made a frame already on its way), 1 the first
 * frame to begin after the key, 2 and more the ones after. */
function frameOf(k: Key): number | null {
  if (k.frameTs === undefined) return null;
  return k.frameTs <= k.t0 ? 0 : Math.floor((k.frameTs - k.t0) / FRAME_MS) + 1;
}

function summarize(cell: string, r: Report): Summary {
  const d = (pick: (k: Key) => number | undefined) => r.keys.map((k) => (pick(k) === undefined ? NaN : pick(k)! - k.t0)).filter((x) => !Number.isNaN(x));
  const frames: Record<string, number> = { same: 0, next: 0, later: 0, none: 0 };
  for (const k of r.keys) {
    const n = frameOf(k);
    frames[n === null ? 'none' : n === 0 ? 'same' : n === 1 ? 'next' : 'later']!++;
  }
  return {
    cell,
    n: r.keys.length,
    lost: r.keys.filter((k) => k.tDom === undefined).length,
    handler: three(d((k) => k.tH)),
    msg: three(d((k) => k.tMsg ?? k.tRecv)),
    parsed: three(d((k) => k.tParsed)),
    dom: three(d((k) => k.tDom)),
    painted: three(d((k) => k.tPainted)),
    presented: three(d((k) => k.tPresentation ?? k.tPresented)),
    frames,
    load1: readFileSync('/proc/loadavg', 'utf8').split(' ')[0]!,
  };
}

function record(cell: string, r: Report, extra: Record<string, unknown> = {}): void {
  mkdirSync(OUT, { recursive: true });
  const s = summarize(cell, r);
  writeFileSync(`${OUT}/${cell}.json`, JSON.stringify({ summary: s, ...extra, report: r }));
  console.log(`ECHO ${JSON.stringify({ ...s, renderer: r.renderer, notes: r.notes, ...extra })}`);
}

interface Variant {
  name: string;
  cfg: Partial<Cfg>;
  loads?: Load[];
  /** Chromium features turned off for this cell's browser. */
  off?: string[];
}

const ALL: Load[] = ['rest', 'lines100', 'heavy'];
const VARIANTS: Variant[] = [
  { name: 'product', cfg: {} },
  { name: 'product-no-element-timing', cfg: { elementTiming: false } },
  { name: 'product-raf-loop', cfg: { rafLoop: true }, loads: ['rest'] },
  { name: 'product-raf-at-key', cfg: { keyRaf: true }, loads: ['rest'] },
  { name: 'product-sync-render', cfg: { syncRender: true } },
  { name: 'product-cancel-keypress', cfg: { cancelKeypress: true } },
  { name: 'product-cancel-keypress-sync-write', cfg: { cancelKeypress: true, syncWrite: true } },
  { name: 'product-input-api', cfg: { inputApi: true } },
  { name: 'product-input-api-sync-render', cfg: { inputApi: true, syncRender: true }, loads: ['rest', 'lines100'] },
  { name: 'product-webgl', cfg: { renderer: 'webgl' } },
  { name: 'product-input-api-sync-write', cfg: { inputApi: true, syncWrite: true } },
  { name: 'local', cfg: { path: 'local' } },
  { name: 'local-sync-write', cfg: { path: 'local', syncWrite: true } },
  { name: 'parent-forward-sync-write', cfg: { path: 'parent-forward', syncWrite: true } },
  { name: 'probe-worker-post-sync-write', cfg: { path: 'probe-worker-post', syncWrite: true }, loads: ['lines100', 'heavy'] },
  { name: 'product-input-api-nodefer', cfg: { inputApi: true }, off: ['DeferRendererTasksAfterInput'] },
  { name: 'product-input-api-sync-write-nodefer', cfg: { inputApi: true, syncWrite: true }, off: ['DeferRendererTasksAfterInput'] },
  { name: 'probe-main', cfg: { path: 'probe-main' } },
  { name: 'probe-worker-post', cfg: { path: 'probe-worker-post' } },
  { name: 'probe-worker-port', cfg: { path: 'probe-worker-port' } },
  { name: 'probe-worker-canvas', cfg: { path: 'probe-worker-canvas' } },
  { name: 'probe-worker-canvas-desync', cfg: { path: 'probe-worker-canvas', desync: true } },
  { name: 'probe-worker-sab', cfg: { path: 'probe-worker-sab', syncWrite: true, syncRender: true } },
  { name: 'probe-worker-sab-async', cfg: { path: 'probe-worker-sab', sabAsync: true, syncWrite: true } },
  { name: 'parent-forward', cfg: { path: 'parent-forward' } },
  { name: 'ws-main', cfg: { path: 'ws-main' } },
  { name: 'product-nodefer', cfg: {}, off: ['DeferRendererTasksAfterInput'] },
  { name: 'product-nodefer-noprio', cfg: {}, off: ['DeferRendererTasksAfterInput', 'PrioritizeCompositingAfterInput'] },
  { name: 'product-raf-loop-nodefer', cfg: { rafLoop: true }, loads: ['rest'], off: ['DeferRendererTasksAfterInput'] },
  { name: 'product-noprio', cfg: {}, loads: ['rest', 'lines100'], off: ['PrioritizeCompositingAfterInput'] },
  { name: 'product-raf-loop-noprio', cfg: { rafLoop: true }, loads: ['rest'], off: ['PrioritizeCompositingAfterInput'] },
];

test.describe('echo delivery (a measurement)', () => {
  test.skip(!ON, 'a measurement: RT_MEASURE=echo runs it');
  test.describe.configure({ timeout: 180_000 });

  let ws: { close(): void } | null = null;
  test.beforeAll(async () => {
    // Only a box has the names the probe socket is served under.
    if (ON) ws = await echoServer().catch(() => null);
  });
  test.afterAll(() => ws?.close());

  // mode: how the echo reaches the page; dirty: the keydown handler changes the page, so a frame
  // is due after the key; frames: an animation-frame loop that never ends.
  const LAB: { name: string; query: string; framed: boolean }[] = [];
  for (const framed of [false, true]) {
    for (const mode of ['ws-main', 'worker-post']) {
      for (const [tag, q] of [['quiet', ''], ['dirty', '&dirty=1'], ['frames', '&frames=1'], ['dirty-frames', '&dirty=1&frames=1']] as const) {
        LAB.push({ name: `lab-${framed ? 'framed' : 'top'}-${mode}-${tag}`, query: `mode=${mode}${q}`, framed });
      }
    }
  }
  for (const mode of ['sab-async', 'sab-spin']) {
    for (const [tag, q] of [['dirty', '&dirty=1'], ['dirty-frames', '&dirty=1&frames=1']] as const) {
      LAB.push({ name: `lab-top-${mode}-${tag}`, query: `mode=${mode}&coi=1${q}`, framed: false });
    }
  }
  for (const [tag, q] of [['quiet', ''], ['dirty', '&dirty=1'], ['dirty-frames', '&dirty=1&frames=1']] as const) {
    LAB.push({ name: `lab-top-sab-raf-${tag}`, query: `mode=sab-raf&coi=1${q}`, framed: false });
    LAB.push({ name: `lab-framed-sab-raf-${tag}`, query: `mode=sab-raf&dip=1${q}`, framed: true });
  }
  for (const l of LAB) {
    test(l.name, async ({ browser, browserName }) => {
      record(`${browserName}-${l.name}`, await measureLab(browser, l.query, l.framed));
    });
  }

  for (const v of VARIANTS) {
    for (const load of v.loads ?? ALL) {
      test(`${v.name}, ${load}`, async ({ browser, browserName }) => {
        const cell = `${browserName}-${v.name}-${load}`;
        const trace = TRACE !== null && TRACE.test(cell) ? cell : null;
        const cfg = { ...base, ...v.cfg, marks: trace !== null } as Cfg & { path: Path };
        if (v.off === undefined) {
          record(cell, await measure(browser, cfg, load, trace));
          return;
        }
        test.skip(browserName !== 'chromium', 'a Chromium feature switch');
        // Chromium keeps only the last --disable-features, so this one repeats the browser's own.
        const args = browserArgs();
        const kept = args.filter((a) => a.startsWith('--disable-features=')).pop()?.slice('--disable-features='.length) ?? '';
        const own = await chromium.launch({
          args: ['--disable-features=WebRtcHideLocalIpsWithMdns,' + [kept, ...v.off].filter(Boolean).join(',')],
        });
        try {
          record(cell, await measure(own, cfg, load, trace), { off: v.off });
        } finally {
          await own.close();
        }
      });
    }
  }
});
