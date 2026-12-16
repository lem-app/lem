// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a terminal costs and how fast it is, end to end, taken only through
// what a person has: the dashboard, the terminal's frame, and a program in
// the terminal (e2e/termload). Nothing here names what keeps the terminal on
// the machine, so the figures of two terminal servers are taken the same way.
// Run by scripts/term-bench.sh; each figure's clock is named in the report.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { expect, test, type BrowserContext, type Frame, type Page } from '@playwright/test';
import {
  activateFrame, ask, closeTab, createTerminal, go, machineId, open, openButton, relayOnly, resourceFrame, signIn, sleep, tab, type Res,
} from '../lib/lem.ts';
import { armKey, expectRows, hasTerm, hookBench, keyTimes, rows, shown, waitFor, watchAsks, wire, type KeyTimes, type Shown, type Wire } from './hook.ts';

// The same bounds scripts/term-bench.sh refuses by before anything is built;
// here for a run started another way. Above them a run takes hours, fills the
// machine's memory with terminals, or waits out the control plane's limits.
const num = (name: string, d: number, least: number, most: number, whole = true): number => {
  const v = process.env[name];
  if (v === undefined || v === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n) || n < least || n > most || (whole && !Number.isInteger(n))) throw new Error(`${name} is ${least} to ${most}, not ${v}`);
  return n;
};
const SECTIONS = ['key', 'query', 'throughput', 'cost', 'attach', 'memory'] as const;
type Section = (typeof SECTIONS)[number];
const only = (process.env.TERM_BENCH_ONLY ?? '').split(/[\s,]+/).filter((s) => s !== '');
for (const s of only) if (!(SECTIONS as readonly string[]).includes(s)) throw new Error(`TERM_BENCH_ONLY: ${s} is not one of ${SECTIONS.join(', ')}`);
const wanted = (s: Section): boolean => only.length === 0 || only.includes(s);
const PATH = process.env.TERM_BENCH_PATH === 'relay' ? 'relay' : 'direct';
const KEYS = num('TERM_BENCH_KEYS', 300, 1, 5000);
const QUERIES = num('TERM_BENCH_QUERIES', 500, 1, 20_000);
const MB = num('TERM_BENCH_MB', 16, 0.1, 256, false);
const RUNS = num('TERM_BENCH_RUNS', 5, 1, 50);
// Milliseconds each way added to the relayed path, as over a distant relay: the terminal is then
// machine c's, which the browser reaches only through the relay, behind its router that holds
// every packet so long (e2e/config/nat.sh delay). 0 is machine a, and no delay.
const DELAY = num('TERM_BENCH_DELAY', 0, 0, 200);
const ATTACHES = num('TERM_BENCH_ATTACHES', 4, 1, 20);
// Two at least: the history is printed in terminals no browser is on, and one terminal has none.
const TERMINALS = num('TERM_BENCH_TERMINALS', 50, 2, 200);
const HISTORY = 10_000;
const SCROLLBACK = 5000;
/** Lines a second of the steady background output. */
const STEADY = 100;

const OUT = new URL('../results/term-bench/', import.meta.url);

interface Sum {
  n: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
  sd: number;
}

/** Nearest rank, as e2e/termload does: a percentile is a value that was measured. */
function summarize(v: number[]): Sum {
  const s = [...v].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return { n: 0, min: NaN, p50: NaN, p95: NaN, p99: NaN, max: NaN, mean: NaN, sd: NaN };
  const pct = (p: number) => s[Math.max(0, Math.ceil(p * n) - 1)] ?? NaN;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) * (b - mean), 0) / n);
  return { n, min: s[0] ?? NaN, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: s[n - 1] ?? NaN, mean, sd };
}

const load = (): string => readFileSync('/proc/loadavg', 'utf8').trim().split(' ').slice(0, 3).join(' ');

interface Group {
  n: number;
  cpu_ms: number;
  rss_kb: number;
  pss_kb: number;
}
interface Stat {
  at_ms: number;
  g: Record<string, Group>;
}
interface Printed {
  kind: string;
  bytes: number;
  lines: number;
  writes: number;
  start_ms: number;
  end_ms: number;
}

/** The machine's processes that are neither the terminal server nor the engine: the harness's own and what the shells run. */
const NOT_LEM = /^(bash|sh|sleep|top|cat|termload|docker-init|tini|lem-e2e-userd|testapp)( |$)/;

interface T {
  context: BrowserContext;
  page: Page;
  r: Res;
  f: Frame;
  prompt: string;
}

/** An answer from the page that never comes must end a section, not the run. */
function within<V>(p: Promise<V>, ms: number, what: string): Promise<V> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<V>((_, no) => {
    timer = setTimeout(() => no(new Error(`${what}: nothing within ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

// The control plane's own limits on new connections, which a measurement must
// stay under as a person does: 90 relay credentials a user in ten minutes,
// 30 connections a user a minute, and 12 to one resource in five minutes.
const LIMITS = [
  { key: (_: string) => 'mints', most: 70, ms: 600_000 },
  { key: (_: string) => 'user', most: 24, ms: 60_000 },
  { key: (id: string) => id, most: 11, ms: 300_000 },
];
const starts = new Map<string, number[]>();
async function budget(resource = ''): Promise<void> {
  for (const l of LIMITS) {
    if (l.key(resource) === '') continue;
    const at = starts.get(l.key(resource)) ?? [];
    starts.set(l.key(resource), at);
    while (at.length > 0 && Date.now() - (at[0] ?? 0) > l.ms) at.shift();
    if (at.length >= l.most) {
      await sleep((at[0] ?? 0) + l.ms - Date.now() + 1000);
      at.shift();
    }
  }
  for (const l of LIMITS) if (l.key(resource) !== '') starts.get(l.key(resource))?.push(Date.now());
}

async function focus(page: Page, f: Frame): Promise<void> {
  const focused = () => f.evaluate(() => document.hasFocus() && document.activeElement?.classList.contains('xterm-helper-textarea') === true);
  await expect
    .poll(
      async () => {
        if (await focused()) return true;
        await activateFrame(page, f);
        await f.locator('.xterm').click();
        // The dashboard can take the keys back just after a click.
        await page.waitForTimeout(300);
        return focused();
      },
      { timeout: 30_000, intervals: [100, 250, 500], message: 'the terminal frame to take the focus, and keep it' },
    )
    .toBe(true);
}

async function type(t: T, text: string): Promise<void> {
  await focus(t.page, t.f);
  await t.page.keyboard.type(text);
}

let seq = 0;
const nextId = (): string => `r${++seq}x`;

/** A result is one line of base64 between marks; it may wrap, and a wrap adds nothing to the rows' text. */
async function result<R>(f: Frame, id: string, timeout = 120_000): Promise<R> {
  const re = new RegExp(`TB${id}:([A-Za-z0-9_-]+):BT`);
  const deadline = Date.now() + timeout;
  for (;;) {
    const m = re.exec((await rows(f)).join(''));
    if (m?.[1] !== undefined) {
      const r = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')) as R & { error?: string };
      if (typeof r.error === 'string') throw new Error(`termload: ${r.error}`);
      return r;
    }
    if (Date.now() > deadline) throw new Error(`no result ${id} within ${timeout} ms; the screen:\n${(await rows(f)).join('\n')}`);
    await sleep(50);
  }
}

async function run<R>(t: T, cmd: string, timeout = 120_000): Promise<R> {
  const id = nextId();
  await type(t, `${cmd} -id ${id}\r`);
  return result<R>(t.f, id, timeout);
}

/** The shell's own clear-screen key: the screen is then the prompt alone, with no command left on it. */
async function clear(t: T): Promise<void> {
  await focus(t.page, t.f);
  await t.page.keyboard.press('Control+l');
  await expect.poll(async () => (await rows(t.f)).filter((r) => r !== ''), { timeout: 15_000 }).toEqual([t.prompt.trimEnd()]);
}

async function prompt(t: T, text: string): Promise<void> {
  t.prompt = text;
  await type(t, `export PS1='${text}'\r`);
  await clear(t);
}

async function frameOf(page: Page, r: Res): Promise<Frame> {
  await expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 60_000 });
  const f = await resourceFrame(page, r);
  await expect.poll(() => hasTerm(f), { timeout: 30_000 }).toBe(true);
  return f;
}

async function newTerminal(context: BrowserContext, page: Page, machine: string, text: string): Promise<T> {
  await budget();
  const r = await createTerminal(page, machine);
  await budget(r.id);
  const t: T = { context, page, r, f: await frameOf(page, r), prompt: '' };
  await prompt(t, text);
  return t;
}

// ---------------------------------------------------------------- keystrokes

// No final byte of a control sequence the terminal server or the shell sends,
// and none in the prompt or the background output: the character in a write
// is the echo.
const LETTERS = ['j', 'k', 'w', 'v', 'z'] as const;

async function absent(f: Frame, ch: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while ((await rows(f)).some((r) => r.includes(ch))) {
    if (Date.now() > deadline) throw new Error(`"${ch}" never left the screen`);
    await sleep(10);
  }
}

async function oneKey(t: T, ch: string, erase: boolean): Promise<KeyTimes> {
  await absent(t.f, ch);
  await armKey(t.f, ch);
  await t.page.keyboard.press(ch);
  const k = await keyTimes(t.f);
  if (erase) await t.page.keyboard.press('Backspace');
  if (k.timeout) await focus(t.page, t.f);
  return k;
}

interface Keys {
  load: string;
  timeouts: number;
  delivery: Sum;
  write: Sum;
  parsed: Sum;
  render: Sum;
  paint: Sum;
  hook: Sum;
}

async function keys(t: T, n: number, warm: number, pause: () => number): Promise<Keys> {
  const got: KeyTimes[] = [];
  let timeouts = 0;
  await focus(t.page, t.f);
  for (let i = 0; i < warm + n; i++) {
    await sleep(pause());
    const k = await oneKey(t, LETTERS[i % LETTERS.length] ?? 'j', true);
    if (i < warm) continue;
    if (k.timeout) timeouts++;
    else got.push(k);
  }
  const of = (p: (k: KeyTimes) => number) => summarize(got.map(p));
  return { load: load(), timeouts, delivery: of((k) => k.delivery), write: of((k) => k.write), parsed: of((k) => k.parsed), render: of((k) => k.render), paint: of((k) => k.paint), hook: of((k) => k.hook) };
}

async function keySection(t: T): Promise<Record<string, Keys>> {
  const out: Record<string, Keys> = {};
  // Uneven pauses, so the keys do not fall in step with the 60 Hz frames.
  const quick = () => 30 + Math.random() * 50;
  await clear(t);
  out['idle'] = await keys(t, KEYS, 20, quick);
  // The first key after a quiet spell takes a path of its own in a terminal
  // server that sets something up again for input.
  out['after 5 s of quiet'] = await keys(t, Math.min(10, KEYS), 0, () => 5000);
  await t.page.keyboard.press('Control+u');
  await type(t, `termload steady -rate ${STEADY} -secs 3600 &\r`);
  await sleep(1500);
  out[`while ${STEADY} lines/s print`] = await keys(t, KEYS, 20, quick);
  await t.page.keyboard.press('Control+u');
  await type(t, 'kill %1\r');
  await sleep(500);
  await clear(t);
  return out;
}

// ------------------------------------------------------------------- queries

interface Query extends Sum {
  lost: number;
  /** Answers that came after their two seconds, read away before the next request. */
  late: number;
  /** Requests xterm in the browser was handed. */
  browser: number;
  rate: number;
  floor_ms: number;
  load: string;
}

async function querySection(t: T): Promise<Query[]> {
  const out: Query[] = [];
  for (const rate of [0, STEADY, 5000]) {
    await clear(t);
    // A short run first, thrown away: the first answers pay for cold caches.
    await run<Query>(t, `termload query -n 30 -gap 5ms -rate ${rate}`);
    await watchAsks(t.f, true);
    const q = await run<Query>(t, `termload query -n ${QUERIES} -gap 10ms -rate ${rate}`, 60_000 + QUERIES * 2100);
    out.push({ ...q, browser: await watchAsks(t.f, false), load: load() });
  }
  await clear(t);
  return out;
}

// ---------------------------------------------------------------- throughput

interface Flood {
  kind: string;
  bytes: number;
  /** The program's own time in write(). */
  program_s: number;
  /** The program's first write to the end mark in xterm's buffer. */
  buffer_s: number;
  /** The same, to xterm's render of it. */
  render_s: number;
  channel: number;
  transport: number;
  xterm: number;
  messages: number;
  renders: number;
  cpu_ms: Record<string, number>;
  right: boolean;
  load: string;
  samples?: number[][];
  start_ms?: number;
  end_ms?: number;
  at_ms?: number;
}

function cpuDelta(a: Stat, b: Stat): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, g] of Object.entries(b.g)) {
    if (NOT_LEM.test(name)) continue;
    out[name] = g.cpu_ms - (a.g[name]?.cpu_ms ?? 0);
  }
  return out;
}

/** The screen ends as the program's output ends: its last lines in order above the end mark. */
function endsRight(screen: string[], id: string, p: Printed): boolean {
  const end = screen.lastIndexOf(`TBEND${id}`);
  if (end < 5) return false;
  const above = screen.slice(0, end);
  if (p.kind === 'yes') return above.slice(-10).every((r) => r === 'y');
  // A long line takes more than one row; the numbered rows count down from the last line.
  const numbers = above.map((r) => /^(\d{7}) /.exec(r)?.[1]).filter((x): x is string => x !== undefined).map(Number);
  if (numbers.length < 3 || numbers[numbers.length - 1] !== p.lines) return false;
  return numbers.every((x, i) => i === 0 || x === (numbers[i - 1] ?? NaN) + 1);
}

async function flood(t: T, kind: string, mb: number): Promise<Flood> {
  const s0 = await run<Stat>(t, 'termload stat');
  const w0: Wire = await wire(t.f);
  const id = nextId();
  await focus(t.page, t.f);
  const done = waitFor(t.f, `TBEND${id}`);
  // SCRATCH: the frame's window over time.
  await t.f.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const S: number[][] = [];
    w['__lemSamp'] = S;
    w['__lemSampT'] = setInterval(() => {
      const m = (globalThis as unknown as { __lemCredits?: Map<number, Record<string, number>> }).__lemCredits;
      if (!m) return;
      for (const [sid, c] of m.entries()) {
        S.push([Date.now(), sid, c['window'] ?? 0, Math.round(c['rtt'] ?? 0), (c['received'] ?? 0) - (c['consumed'] ?? 0), (c['receiveLimit'] ?? 0) - (c['received'] ?? 0)]);
      }
    }, 50);
  });
  await t.page.keyboard.type(`termload print -kind ${kind} -mb ${mb} -id ${id}\r`);
  const d = await within(done, 900_000, 'the end mark of the load');
  await sleep(500);
  const samples = await t.f.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    clearInterval(w['__lemSampT'] as number);
    return w['__lemSamp'] as number[][];
  });
  const p = await result<Printed>(t.f, id);
  const screen = await rows(t.f);
  const w1: Wire = await wire(t.f);
  const s1 = await run<Stat>(t, 'termload stat');
  return {
    kind,
    bytes: p.bytes,
    program_s: (p.end_ms - p.start_ms) / 1000,
    buffer_s: (d.at - p.start_ms) / 1000,
    render_s: (d.rendered - p.start_ms) / 1000,
    channel: w1.channel - w0.channel,
    transport: w1.transport - w0.transport,
    xterm: w1.xterm - w0.xterm,
    messages: w1.messages - w0.messages,
    renders: w1.renders - w0.renders,
    cpu_ms: cpuDelta(s0, s1),
    right: endsRight(screen, id, p),
    load: load(),
    samples,
    start_ms: p.start_ms,
    end_ms: p.end_ms,
    at_ms: d.at,
  };
}

async function throughputSection(t: T): Promise<Flood[]> {
  const out: Flood[] = [];
  for (const kind of ['text', 'yes']) {
    await clear(t);
    await flood(t, kind, Math.min(MB, 2));
    for (let i = 0; i < RUNS; i++) out.push(await flood(t, kind, MB));
  }
  await clear(t);
  return out;
}

// ------------------------------------------------- what the hook itself costs

/** Enter pressed to the end mark in the DOM renderer's rows, seen from here every 20 ms: a clock that needs no hook. */
async function fromOutside(page: Page, f: Frame, mb: number, hooked: boolean): Promise<number> {
  const id = nextId();
  // The hook's own watch for the end mark is part of what it costs.
  if (hooked) void waitFor(f, `TBEND${id}`).catch(() => {});
  await page.keyboard.type(`termload print -kind text -mb ${mb} -id ${id}`);
  const t0 = Date.now();
  await page.keyboard.press('Enter');
  const deadline = t0 + 600_000;
  for (;;) {
    const text = await f.evaluate(() => document.querySelector('.xterm-rows')?.textContent ?? '');
    if (text.includes(`TBEND${id}`)) return (Date.now() - t0) / 1000;
    if (Date.now() > deadline) throw new Error('the end mark never reached the rows');
    await sleep(20);
  }
}

interface Cost {
  hooked_s: number[];
  bare_s: number[];
  mb: number;
  note: string;
}

async function costSection(t: T, browser: import('@playwright/test').Browser): Promise<Cost> {
  const renderer = await t.f.evaluate(() => document.getElementById('terminal')?.dataset['renderer'] ?? '');
  if (renderer !== 'dom') return { hooked_s: [], bare_s: [], mb: MB, note: `not taken: the ${renderer} renderer keeps no text in the DOM to read without the hook` };
  const series = async (page: Page, f: Frame, hooked: boolean): Promise<number[]> => {
    const s: number[] = [];
    await fromOutside(page, f, Math.min(MB, 2), hooked);
    for (let i = 0; i < RUNS; i++) s.push(await fromOutside(page, f, MB, hooked));
    return s;
  };
  await clear(t);
  const hooked_s = await series(t.page, t.f, true);
  // Two browsers on one terminal would each be sent the output: the hooked one lets go first.
  await closeTab(t.page, t.r);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  let bare_s: number[];
  try {
    const page = await context.newPage();
    await signIn(page);
    await budget(t.r.id);
    await open(page, t.r);
    const f = await resourceFrame(page, t.r);
    await focus(page, f);
    bare_s = await series(page, f, false);
    await closeTab(page, t.r);
  } finally {
    await context.close();
  }
  await budget(t.r.id);
  await open(t.page, t.r);
  t.f = await frameOf(t.page, t.r);
  await clear(t);
  return { hooked_s, bare_s, mb: MB, note: '' };
}

// -------------------------------------------------------------------- attach

interface Attach {
  /** Each from the reload or the press on Resume, in ms. */
  frame: Sum;
  connected: Sum;
  first: Sum;
  correct: Sum;
  rendered: Sum;
  scrollback: number;
  load: string;
}
interface History {
  how: string;
  ms: number;
  lines: number;
}

async function shownIn(page: Page, r: Res): Promise<Shown> {
  // The frame's document is replaced while the connection is set up; ask the one that stays.
  for (let i = 0; ; i++) {
    try {
      return await within(shown(await frameOf(page, r)), 60_000, 'the screen the terminal had before');
    } catch (e) {
      if (i >= 5) throw e;
      await sleep(200);
    }
  }
}

function attachSum(t0s: number[], s: Shown[]): Attach {
  const d = (p: (x: Shown) => number) => summarize(s.map((x, i) => p(x) - (t0s[i] ?? 0)));
  return { frame: d((x) => x.frameStart), connected: d((x) => x.connected), first: d((x) => x.firstMessage), correct: d((x) => x.correct), rendered: d((x) => x.rendered), scrollback: s[s.length - 1]?.scrollback ?? 0, load: load() };
}

async function reloads(t: T): Promise<Attach> {
  const t0s: number[] = [];
  const s: Shown[] = [];
  for (let i = 0; i < ATTACHES + 1; i++) {
    await budget(t.r.id);
    const t0 = Date.now();
    await t.page.reload();
    const x = await shownIn(t.page, t.r);
    if (i === 0) continue;
    t0s.push(t0);
    s.push(x);
  }
  t.f = await frameOf(t.page, t.r);
  return attachSum(t0s, s);
}

async function resumes(t: T): Promise<Attach> {
  const t0s: number[] = [];
  const s: Shown[] = [];
  for (let i = 0; i < ATTACHES + 1; i++) {
    await closeTab(t.page, t.r);
    await go(t.page, `/machines/${t.r.machine}`);
    await expect(openButton(t.page, t.r)).toBeVisible();
    await budget(t.r.id);
    const t0 = Date.now();
    await openButton(t.page, t.r).click();
    const x = await shownIn(t.page, t.r);
    if (i === 0) continue;
    t0s.push(t0);
    s.push(x);
  }
  t.f = await frameOf(t.page, t.r);
  return attachSum(t0s, s);
}

/** What one turn of the wheel upwards gives: xterm's own scrollback at once, or lines asked of the machine. */
async function historyByWheel(t: T): Promise<History> {
  const box = await t.f.locator('.xterm-screen').boundingBox();
  if (box === null) return { how: 'no screen', ms: 0, lines: 0 };
  await t.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const t0 = Date.now();
  await t.page.mouse.wheel(0, -600);
  const deadline = t0 + 10_000;
  for (;;) {
    const got = await t.f.evaluate(() => {
      const b = (window as unknown as { __tb: { term: { buffer: { active: { baseY: number; viewportY: number } } } } }).__tb.term.buffer.active;
      const view = document.querySelector('.lem-history');
      const lines = view instanceof HTMLElement && !view.hidden ? view.querySelectorAll('.lem-hl').length : 0;
      return { local: b.viewportY < b.baseY, base: b.baseY, lines };
    });
    if (got.lines > 0) {
      const ms = Date.now() - t0;
      await t.f.locator('.lem-live').click().catch(() => {});
      return { how: 'asked of the machine, shown in a view over the screen', ms, lines: got.lines };
    }
    if (got.local) {
      const ms = Date.now() - t0;
      await t.page.mouse.wheel(0, 100_000);
      return { how: "xterm's own scrollback", ms, lines: got.base };
    }
    if (Date.now() > deadline) return { how: 'nothing within 10 s', ms: 0, lines: 0 };
    await sleep(20);
  }
}

type Attached = Record<string, { reload: Attach; resume: Attach; history?: History }>;

/** A terminal a scenario: the control plane counts connections to each one. */
async function attachSection(first: T): Promise<Attached> {
  const { context, page } = first;
  const machine = first.r.machine;
  const out: Attached = {};
  // A reload shows the first workspace again: the terminal reloaded must be alone in the only one.
  await go(page, '/workspace');
  if ((await tab(page, first.r).count()) === 0) await open(page, first.r);
  await closeTab(page, first.r);
  const both = async (t: T, name: string, pattern: RegExp, after?: () => Promise<History>): Promise<void> => {
    await expectRows(context, pattern);
    const entry: Attached[string] = { reload: await reloads(t), resume: await resumes(t) };
    if (after !== undefined) entry.history = await after();
    out[name] = entry;
    await closeTab(page, t.r);
  };
  const empty = await newTerminal(context, page, machine, 'tb-prompt> ');
  await both(empty, 'an empty shell', /^tb-prompt>\n*$/);

  const long = await newTerminal(context, page, machine, 'tb-prompt> ');
  const filled = await run<{ lines: number }>(long, `termload lines -n ${SCROLLBACK}`);
  const last = `H${String(filled.lines).padStart(6, '0')}`;
  await both(long, `${SCROLLBACK} lines of scrollback`, new RegExp(`^H\\d{6} [\\s\\S]*${last} [^\\n]*\\nTBENDr\\d+x\\n[\\s\\S]*tb-prompt>\\n*$`), () => historyByWheel(long));

  const full = await newTerminal(context, page, machine, 'tb-prompt> ');
  await type(full, 'top\r');
  const top = /^top - [^\n]*load average[\s\S]*PID +USER/;
  await expect.poll(async () => top.test((await rows(full.f)).join('\n')), { timeout: 20_000 }).toBe(true);
  await both(full, 'a full-screen program (top)', top);
  return out;
}

// -------------------------------------------------------------------- memory

interface Mem {
  state: string;
  load: string;
  g: Record<string, Group>;
}

async function memorySection(context: BrowserContext, page: Page, machine: string): Promise<Mem[]> {
  const out: Mem[] = [];
  const m = await newTerminal(context, page, machine, '$ ');
  const take = async (state: string, cmd = 'termload stat'): Promise<void> => {
    // Let what the last step started finish.
    await sleep(5000);
    await page.bringToFront();
    if ((await tab(page, m.r).count()) === 0) await open(page, m.r);
    m.f = await frameOf(page, m.r);
    const s = await run<Stat>(m, cmd, 600_000);
    out.push({ state, load: load(), g: Object.fromEntries(Object.entries(s.g).filter(([k]) => !NOT_LEM.test(k))) });
    await clear(m);
  };
  // Every shell started from here on waits, without a timer, to be told to
  // print its history: the first nine on one FIFO, the rest on another. A
  // writer opening a FIFO lets every waiting reader through.
  const rc =
    'n=$(($(cat ~/.tb-n)+1)); echo $n >~/.tb-n; tbf=~/.tb-b; [ $n -le 9 ] && tbf=~/.tb-a; ' +
    `( read -r _ <$tbf; termload lines -n ${HISTORY} >/dev/tty; touch ~/.tb-done-$n ) >/dev/null 2>&1 & disown`;
  await type(m, `rm -f ~/.tb-*; mkfifo ~/.tb-a ~/.tb-b; echo 0 >~/.tb-n; echo '${rc}' >>~/.bashrc\r`);
  await clear(m);
  await take('1 terminal, shown in a browser');

  const made: Res[] = [];
  const more = async (upTo: number, keep: boolean): Promise<void> => {
    while (made.length + 1 < upTo) {
      await budget();
      const r = await createTerminal(page, machine);
      await budget(r.id);
      made.push(r);
      if (!keep) await closeTab(page, r);
    }
  };
  const few = Math.min(10, TERMINALS);
  await more(few, true);
  await take(`${few} terminals, each shown in a browser`);
  for (const r of made) {
    await go(page, '/workspace');
    if ((await tab(page, r).count()) === 0) await open(page, r);
    await closeTab(page, r);
  }
  await take(`${few} terminals, 1 shown in a browser`);
  if (TERMINALS > few) {
    await more(TERMINALS, false);
    await take(`${TERMINALS} terminals, 1 shown in a browser`);
  }
  const waiters = Number((await run<{ lines: number }>(m, 'termload lines -n $(cat ~/.tb-n)')).lines);
  await clear(m);
  if (waiters !== made.length) {
    out.push({ state: `history not taken: ${waiters} of ${made.length} new shells read ~/.bashrc`, load: load(), g: {} });
    return out;
  }
  const filled = (n: number) => `while [ $(ls ~/.tb-done-* 2>/dev/null | wc -l) -lt ${n} ]; do sleep 0.2; done; termload stat`;
  await run<unknown>(m, `termload lines -n ${HISTORY}`);
  await clear(m);
  await take(`${made.length + 1} terminals, 1 with ${HISTORY} lines printed`);
  await take(`${made.length + 1} terminals, ${few} with ${HISTORY} lines printed`, `: >~/.tb-a; ${filled(few - 1)}`);
  if (TERMINALS > few) await take(`${TERMINALS} terminals, ${TERMINALS} with ${HISTORY} lines printed`, `: >~/.tb-b; ${filled(made.length)}`);
  return out;
}

// -------------------------------------------------------------------- report

const f1 = (x: number): string => (Number.isFinite(x) ? x.toFixed(1) : 'n/a');
const f2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : 'n/a');
const f3 = (x: number): string => (Number.isFinite(x) ? x.toFixed(3) : 'n/a');
const lat = (s: Sum, f = f1): string => `${f(s.p50)} | ${f(s.p95)} | ${f(s.p99)} | ${f(s.min)} | ${f(s.max)} | ${f(s.mean)} ± ${f(s.sd)} | ${s.n}`;
const LAT_HEAD = 'median | p95 | p99 | min | max | mean ± sd | n';
const LAT_RULE = '---: | ---: | ---: | ---: | ---: | ---: | ---:';

interface Results {
  env: Record<string, unknown>;
  key?: Record<string, Keys>;
  query?: Query[];
  throughput?: Flood[];
  cost?: Cost;
  attach?: Attached;
  memory?: Mem[];
  failed: Record<string, string>;
}

function report(r: Results): string {
  const o: string[] = [];
  o.push('# Terminal measurements', '');
  o.push('Taken by `scripts/term-bench.sh`, through the dashboard and the terminal frame in Chromium and a program in the terminal. Times are in ms unless a column says otherwise; a percentile is the nearest rank.', '');
  o.push('## Environment', '');
  for (const [k, v] of Object.entries(r.env)) o.push(`- ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  o.push('');
  for (const [k, v] of Object.entries(r.failed)) o.push(`**The ${k} section failed and has no figures:** ${v.split('\n')[0] ?? ''}`, '');

  if (r.key !== undefined) {
    o.push('## 1. Keystroke to echo', '');
    o.push(
      'The clock starts in the first `keydown` listener of the terminal frame (a real key event from the browser, not a call into xterm). It stops at: **write**, the first output holding the character handed to `xterm.write`; **buffer**, that output parsed and the character on the rows of xterm\'s buffer; **render**, xterm\'s next render of rows; **paint**, the first task after that render, which is past the frame\'s own style, layout and paint and before the compositor shows it. What the compositor and the display add is not measured. `performance.now()` in the frame steps by 0.1 ms. Each key is erased again and is a letter that is nowhere else on the screen.',
      '',
    );
    for (const [name, k] of Object.entries(r.key)) {
      o.push(`### ${name}`, '', `Load average ${k.load}; ${k.timeouts} keys with no echo within 5 s.`, '', `stop | ${LAT_HEAD}`, `--- | ${LAT_RULE}`);
      o.push(`write | ${lat(k.write)}`, `buffer | ${lat(k.parsed)}`, `render | ${lat(k.render)}`, `paint | ${lat(k.paint)}`);
      o.push(`(before the clock: event made to first listener) | ${lat(k.delivery)}`, `(inside the clock: the hook's own check) | ${lat(k.hook, f3)}`, '');
    }
  }

  if (r.query !== undefined) {
    o.push('## 2. Query round trip', '');
    o.push(
      `A program in the terminal writes a cursor position request (\`ESC [ 6 n\`) and reads its standard input until the \`R\` that ends the answer; the clock is the program's, from before the write to after that read, ${QUERIES} times 10 ms apart after 30 thrown away. The floor is the same clock around the same two system calls through a pipe.`,
      '',
    );
    const asked = r.query.reduce((a, q) => a + q.n + q.lost, 0);
    const browser = r.query.reduce((a, q) => a + q.browser, 0);
    o.push(
      browser === 0
        ? `**Who answers.** Of the ${asked} requests, xterm in the browser was handed none: what keeps the terminal on the machine answered them there, and neither request nor answer crossed to the browser. So this figure is of the terminal server alone, it is the same whatever the path to the browser (direct or relayed), and it says nothing of that path; it compares one terminal server with another. The environment above names the terminal server.`
        : `**Who answers.** Of the ${asked} requests, xterm in the browser was handed ${browser} or more: on this path a request crosses to the browser, so the figure includes the path there and back wherever the browser's answer is the one the program reads.`,
      '',
    );
    o.push(`meanwhile | ${LAT_HEAD} | unanswered in 2 s | answered late | floor | load`, `--- | ${LAT_RULE} | ---: | ---: | ---: | ---`);
    for (const q of r.query) o.push(`${q.rate === 0 ? 'nothing printing' : `${q.rate} lines/s printing`} | ${lat(q, f3)} | ${q.lost} | ${q.late} | ${f3(q.floor_ms)} | ${q.load}`);
    o.push('', 'An answer that comes after its 2 s is read away before the next request and counted as late, never taken for the next one.', '');
  }

  if (r.throughput !== undefined) {
    o.push('## 3 and 5. Throughput, CPU and bytes on the wire', '');
    o.push(
      `A program writes ${MB} MiB to the terminal in 128 KiB writes and then an end mark. **Program** is its own time from the first write to the last returning: a terminal that takes the bytes slower than they are made holds it up there. **Buffer** is from the program's first write to the end mark on the rows of xterm's buffer (a line of its own, looked for every 4 ms in the screenful above the cursor); **render** is to xterm's render of it. The two clocks are the machine's and the browser's wall clocks, which here are one host's. **Behind** is buffer less program: what was still on its way when the program was done. The screen must end with the program's last lines in order above the end mark. One run thrown away first, ${RUNS} kept; ± is the standard deviation over them.`,
      '',
    );
    o.push(
      'Bytes are counted in the browser, per byte the program wrote: **channel** is the messages received on the data channel (Lem\'s frames with their headers), **transport** is what the peer connection\'s transport received (so with SCTP and DTLS, without UDP and IP headers), **xterm** is what was handed to `xterm.write`. CPU is the user and system time the machine\'s processes used across the run, from /proc, in ms per MiB written.',
      '',
    );
    for (const kind of ['text', 'yes']) {
      const runs = r.throughput.filter((x) => x.kind === kind);
      if (runs.length === 0) continue;
      const mib = (runs[0]?.bytes ?? 0) / 2 ** 20;
      const s = (p: (x: Flood) => number) => summarize(runs.map(p));
      const pm = (x: Sum, f = f2) => `${f(x.p50)} ± ${f(x.sd)} (${f(x.min)} to ${f(x.max)})`;
      o.push(`### ${kind === 'text' ? 'Mixed text (numbered lines of words, one in eight coloured, some outside ASCII and some two cells wide)' : 'A flood of `y` lines'}`, '');
      o.push('figure | median ± sd (min to max)', '--- | ---');
      o.push(`program, s | ${pm(s((x) => x.program_s))}`, `buffer, s | ${pm(s((x) => x.buffer_s))}`, `render, s | ${pm(s((x) => x.render_s))}`);
      o.push(`behind, ms | ${pm(s((x) => (x.buffer_s - x.program_s) * 1000), f1)}`);
      o.push(`program, MiB/s | ${pm(s((x) => mib / x.program_s))}`, `end to end (buffer), MiB/s | ${pm(s((x) => mib / x.buffer_s))}`);
      o.push(`channel bytes per program byte | ${pm(s((x) => x.channel / x.bytes), f3)}`, `transport bytes per program byte | ${pm(s((x) => x.transport / x.bytes), f3)}`, `xterm bytes per program byte | ${pm(s((x) => x.xterm / x.bytes), f3)}`);
      o.push(`data channel messages | ${pm(s((x) => x.messages), f1)}`, `xterm renders | ${pm(s((x) => x.renders), f1)}`);
      const names = [...new Set(runs.flatMap((x) => Object.keys(x.cpu_ms)))].sort();
      for (const n of names) o.push(`CPU of \`${n}\`, ms per MiB | ${pm(s((x) => (x.cpu_ms[n] ?? 0) / mib))}`);
      o.push(`runs that ended with the right screen | ${runs.filter((x) => x.right).length} of ${runs.length}`, `load average at each run's end | ${runs.map((x) => x.load.split(' ')[0]).join(', ')}`, '');
    }
  }

  if (r.cost !== undefined) {
    o.push('## What the timing hook costs', '');
    if (r.cost.note !== '') o.push(r.cost.note, '');
    else {
      const h = summarize(r.cost.hooked_s);
      const b = summarize(r.cost.bare_s);
      o.push(
        `The same ${r.cost.mb} MiB of mixed text, timed without the hook's help: from Enter pressed to the end mark in the DOM renderer's rows, read from outside the page every 20 ms. With the hook in the page: ${f2(h.p50)} s median (${f2(h.min)} to ${f2(h.max)}, n ${h.n}). In a browser context with no hook at all: ${f2(b.p50)} s median (${f2(b.min)} to ${f2(b.max)}, n ${b.n}). The hook wraps \`xterm.write\` to count bytes and stamp two times, looks for the end mark every 4 ms, and holds a subclass of \`RTCPeerConnection\` to read its statistics; per key its own check is in the table above.`,
        '',
      );
    }
  }

  if (r.attach !== undefined) {
    o.push('## 4. Attach and reattach', '');
    o.push(
      `The clock starts just before the page is reloaded, or before the press on Resume for a terminal whose pane was closed, on the test runner's wall clock; it stops on the frame's (the same host's). **Frame** is the terminal frame's document starting, **connected** its peer connection saying it is connected, **first** the first message on the data channel, **correct** the rows of xterm's buffer matching what the terminal showed before (checked every 4 ms), **render** xterm's render of them. One attach thrown away first, ${ATTACHES} kept: the control plane allows 12 connections to one terminal in five minutes, so the sample is small and no percentile is given.`,
      '',
    );
    for (const [name, a] of Object.entries(r.attach)) {
      o.push(`### ${name}`, '', 'how | stop | median | min | max | n', '--- | --- | ---: | ---: | ---: | ---:');
      for (const [how, x] of [['page reloaded', a.reload], ['Resume pressed', a.resume]] as const) {
        const few = (v: Sum) => `${f1(v.p50)} | ${f1(v.min)} | ${f1(v.max)} | ${v.n}`;
        o.push(`${how} | frame | ${few(x.frame)}`, `${how} | connected | ${few(x.connected)}`, `${how} | first | ${few(x.first)}`, `${how} | correct | ${few(x.correct)}`, `${how} | render | ${few(x.rendered)}`);
      }
      o.push('', `After the attach xterm holds ${a.resume.scrollback} rows of scrollback itself. Load average ${a.resume.load}.`);
      if (a.history !== undefined) o.push(`One turn of the wheel upwards gave: ${a.history.how}; ${a.history.lines} lines after ${a.history.ms} ms (seen from outside the page every 20 ms).`);
      o.push('');
    }
  }

  if (r.memory !== undefined) {
    o.push('## 6. Memory of idle terminals', '');
    o.push(
      `On a second machine nothing else was measured on. Each terminal is a shell at its prompt, made from the dashboard; a pane closed again leaves its terminal on the machine with no browser on it. Figures are resident memory in MiB summed over the machine's processes of each name, 5 s after the last step; PSS (in brackets) counts a page shared by k processes as 1/k. "Printed" is ${HISTORY} lines of 63 bytes written by a program in the terminal; how many of them the terminal server keeps is its own limit.`,
      '',
    );
    const names = [...new Set(r.memory.flatMap((x) => Object.keys(x.g)))].sort();
    o.push(`state | ${names.map((n) => `\`${n}\``).join(' | ')} | total | load`, `--- | ${names.map(() => '---:').join(' | ')} | ---: | ---`);
    const mib = (kb: number) => kb / 1024;
    for (const m of r.memory) {
      const cells = names.map((n) => {
        const g = m.g[n];
        return g === undefined ? '' : `${f1(mib(g.rss_kb))} (${f1(mib(g.pss_kb))}) ×${g.n}`;
      });
      const total = Object.values(m.g).reduce((a, g) => a + g.rss_kb, 0);
      const pss = Object.values(m.g).reduce((a, g) => a + g.pss_kb, 0);
      o.push(`${m.state} | ${cells.join(' | ')} | ${f1(mib(total))} (${f1(mib(pss))}) | ${m.load}`);
    }
    o.push('');
    const pssOf = (m: Mem | undefined) => (m === undefined ? NaN : Object.values(m.g).reduce((a, g) => a + g.pss_kb, 0));
    const count = (m: Mem) => Number(/^(\d+) terminals?/.exec(m.state)?.[1] ?? NaN);
    const closed = r.memory.filter((m) => /1 shown in a browser$/.test(m.state));
    const a = closed[0];
    const b = closed[closed.length - 1];
    if (a !== undefined && b !== undefined && a !== b) o.push(`Per terminal with no browser on it, from ${count(a)} to ${count(b)}: ${f1((pssOf(b) - pssOf(a)) / (count(b) - count(a)))} kB of PSS.`);
    const shownAll = r.memory.find((m) => /each shown in a browser$/.test(m.state));
    if (shownAll !== undefined && a !== undefined) o.push(`Per terminal for the browser being on it (the same ${count(a)} terminals, shown less closed, over ${count(a) - 1}): ${f1((pssOf(shownAll) - pssOf(a)) / (count(a) - 1))} kB of PSS.`);
    const printed = r.memory.filter((m) => /lines printed$/.test(m.state));
    const lastPrinted = printed[printed.length - 1];
    if (lastPrinted !== undefined && b !== undefined) {
      const k = Number(/, (\d+) with/.exec(lastPrinted.state)?.[1] ?? NaN);
      o.push(`Per terminal for the lines printed (${k} terminals): ${f1((pssOf(lastPrinted) - pssOf(b)) / k)} kB of PSS.`);
    }
    o.push('');
  }
  return o.join('\n');
}

test('terminal measurements', async ({ browser }) => {
  const r: Results = { env: {}, failed: {} };
  mkdirSync(OUT, { recursive: true });
  const save = () => {
    writeFileSync(new URL('results.json', OUT), JSON.stringify(r, null, 1));
    writeFileSync(new URL('report.md', OUT), report(r));
  };
  const section = async <V>(name: Section, body: () => Promise<V>): Promise<V | undefined> => {
    if (!wanted(name)) return undefined;
    const at = Date.now();
    console.log(`term-bench: ${name} (load average ${load()})`);
    try {
      return await body();
    } catch (e) {
      r.failed[name] = e instanceof Error ? (e.stack ?? e.message) : String(e);
      r.failed[name] += `\nthe first terminal's screen:\n${await screen().catch((x: unknown) => String(x))}`;
      await page.screenshot({ path: new URL(`failed-${name}.png`, OUT).pathname }).catch(() => {});
      console.log(`term-bench: ${name} FAILED: ${r.failed[name]}`);
      return undefined;
    } finally {
      console.log(`term-bench: ${name} took ${Math.round((Date.now() - at) / 1000)} s`);
      save();
    }
  };

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await hookBench(context);
  const page = await context.newPage();
  let screen = (): Promise<string> => Promise.resolve('');
  await signIn(page);
  if (DELAY > 0) await ask(`delay c ${DELAY}`);
  const t = await newTerminal(context, page, await machineId(page, DELAY > 0 ? 'c' : 'a'), '$ ');
  if (PATH === 'relay') {
    await relayOnly(page, t.r);
    await expect(tab(page, t.r)).toHaveAttribute('data-path', 'relay', { timeout: 60_000 });
    t.f = await frameOf(page, t.r);
  }
  screen = async () => (await rows(t.f)).filter((x) => x !== '').join('\n');
  const machine = await run<Record<string, unknown>>(t, 'termload env');
  await clear(t);
  r.env = {
    taken: new Date().toISOString(),
    host: process.env.TERM_BENCH_HOST ?? '',
    cpu: `${os.cpus()[0]?.model ?? 'unknown'}, ${os.cpus().length} logical CPUs`,
    kernel: os.release(),
    'load average at the start': load(),
    chromium: `${browser.version()} (headless, Playwright ${test.info().config.version})`,
    'xterm renderer': await t.f.evaluate(() => document.getElementById('terminal')?.dataset['renderer'] ?? ''),
    path: `${(await tab(page, t.r).getAttribute('data-path')) ?? ''}${DELAY > 0 ? `, machine c behind a router that adds ${DELAY} ms each way` : ''}`,
    'terminal size': `${String(machine['cols'])} x ${String(machine['rows'])}, TERM=${String(machine['term'])}`,
    'engine built with': machine['engine_go'] ?? 'unknown',
    'terminal server': 'the terminal holder',
    "the machine container's limits": `cpu.max "${String(machine['cpu_max'])}", memory.max "${String(machine['memory_max'])}"`,
    "the browser container's limits": `cpu.max "${readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim()}", memory.max "${readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim()}"`,
    sizes: `${KEYS} keys, ${QUERIES} queries, ${MB} MiB x ${RUNS}, ${ATTACHES} attaches, ${TERMINALS} terminals`,
  };
  save();

  r.key = await section('key', () => keySection(t));
  r.query = await section('query', () => querySection(t));
  r.throughput = await section('throughput', () => throughputSection(t));
  r.cost = await section('cost', () => costSection(t, browser));
  r.attach = await section('attach', () => attachSection(t));
  r.memory = await section('memory', async () => memorySection(context, page, await machineId(page, 'b')));
  r.env['load average at the end'] = load();
  save();
  console.log(report(r));
  await context.close();
  expect(Object.keys(r.failed), 'sections that failed').toEqual([]);
});
