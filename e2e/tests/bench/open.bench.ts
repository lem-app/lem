// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a person waits for between a click and a usable screen, phase by phase
// and at several round trips. Everything is on machine c, whose router can be
// told to let a direct path through or not. Run by scripts/open-bench.sh.

import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  D, ask, closeTab, connectApp, docRefs, emptyWorkspace, go, holdSignaling, machineId, openButton, resourceFrame, signIn, sleep, workspaceDoc, type Res,
} from '../lib/lem.ts';
import { budget, load, newTerminal, num, shownIn, summarize, type, type T } from './common.ts';
import { expectRows, hookBench, waitFor } from './hook.ts';
import { asked, heard, hookOpen, loaded, steps, wake } from './open-hook.ts';

const SECTIONS = ['dashboard', 'terminal', 'relay', 'history', 'app', 'wake'] as const;
type Section = (typeof SECTIONS)[number];
const only = (process.env.OPEN_BENCH_ONLY ?? '').split(/[\s,]+/).filter((s) => s !== '');
for (const s of only) if (!(SECTIONS as readonly string[]).includes(s)) throw new Error(`OPEN_BENCH_ONLY: ${s} is not one of ${SECTIONS.join(', ')}`);
const wanted = (s: Section): boolean => only.length === 0 || only.includes(s);
const RTTS = (process.env.OPEN_BENCH_RTTS ?? '0 40 150').split(/[\s,]+/).filter((s) => s !== '').map(Number);
for (const r of RTTS) if (!Number.isInteger(r) || r < 0 || r > 400 || r % 2 !== 0) throw new Error(`OPEN_BENCH_RTTS: even numbers from 0 to 400, not ${r}`);
// A page starts 16 connections before its own pace holds it back, and one terminal 8 in five
// minutes: more runs than this would time those waits.
const RUNS = num('OPEN_BENCH_RUNS', 10, 1, 15);
// A page reconnects one pane three times in five minutes.
const WAKES = num('OPEN_BENCH_WAKES', 3, 1, 3);
const PANES = num('OPEN_BENCH_PANES', 8, 1, 12);
const ASLEEP = num('OPEN_BENCH_ASLEEP', 20, 1, 240);
const TERMINALS = 4;

const OUT = new URL('../results/open-bench/', import.meta.url);
const VIEW = { viewport: { width: 1440, height: 900 } };
const PROMPT = 'ob-prompt> ';
const EMPTY = /^ob-prompt>\n*$/;
const FILLED = /TBENDfill\n[\s\S]*ob-prompt>\n*$/;

/** A run is its stamps in the order the steps happen; a phase is named by the step that ends it. */
type Run = [phase: string, at: number][];
/** The terminal's own bytes the browser had by its first drawing, by the right screen, and in all. */
interface Taken {
  first: number;
  right: number;
  all: number;
}
interface Scenario {
  name: string;
  rtt: number;
  runs: Run[];
  taken: Taken[];
  load: string;
}
const scenarios: Scenario[] = [];
const failed: Record<string, string> = {};

const missing = (what: string): never => {
  throw new Error(`the run has no stamp for: ${what}`);
};

async function times(page: Page, r: Res): Promise<Run> {
  const f = await loaded(await resourceFrame(page, r));
  const click = (await loaded(page))['click'] ?? missing('the click');
  const all = (await steps(page)).filter((s) => s.at >= click);
  const step = (what: string): number => all.find((s) => s.what === what)?.at ?? missing(what);
  const permit = (await asked(page)).find((a) => a.path === '/v1/connections' && a.start >= click)?.end ?? missing('the permit');
  const mark = (k: string): number => f[k] ?? missing(k);
  return [
    ['click', click],
    ["the frame's document starts", f.origin],
    ['its page is here', f.htmlEnd],
    ['its scripts run (ready)', step('frame ready')],
    ['its certificate (fp)', step('frame fp')],
    ['the permit (POST /v1/connections)', permit],
    ['the signalling socket takes the open', step('ws out connection.open')],
    ["the machine's offer", step('ws in connection.offer')],
    ["the browser's answer leaves", step('ws out connection.answer')],
    ['ICE', mark('ice')],
    ['DTLS, after the wait for a direct path if relayed', mark('dtls')],
    ["SCTP, and the machine's hello", mark('hello')],
    ['the session (ready)', mark('ready')],
    r.kind === 'app' ? ['the app has loaded', step('frame content loaded')] : ["the terminal's first output", mark('reply')],
  ];
}

interface Pressed {
  run: Run;
  taken: Taken | null;
}

/** Presses Resume or Open, waits for the screen to be right, and gives the run back. */
async function press(page: Page, r: Res, bytes = false): Promise<Pressed> {
  await go(page, `/machines/${r.machine}`);
  await expect(openButton(page, r)).toBeVisible({ timeout: 30_000 });
  await budget(r.id);
  await openButton(page, r).click();
  if (r.kind === 'app') {
    await expect.poll(async () => (await steps(page)).some((s) => s.what === 'frame content loaded'), { timeout: 60_000 }).toBe(true);
    return { run: await times(page, r), taken: null };
  }
  const s = await shownIn(page, r);
  const run = await times(page, r);
  run.push(['the first drawing', s.firstRender], ['the prompt is drawn', s.rendered]);
  if (!bytes) return { run, taken: null };
  const f = await resourceFrame(page, r);
  // All of it: nothing more for two seconds.
  let got = await heard(f);
  for (;;) {
    await sleep(2000);
    const now = await heard(f);
    if (now.length === got.length) break;
    got = now;
  }
  const by = (at: number): number => got.filter(([t]) => t <= at).at(-1)?.[1] ?? 0;
  return { run, taken: { first: by(s.firstRender), right: by(s.rendered), all: by(Infinity) } };
}

/** The workspace is the control plane's: a pane left in it would open by itself in the next page. */
async function putAway(page: Page, r: Res): Promise<void> {
  const refs = async () => docRefs((await workspaceDoc(page)).state);
  // Written there first: an empty workspace before that says nothing of the close.
  await expect.poll(refs, { timeout: 30_000, message: 'the open pane in the saved workspace' }).toContain(r.id);
  await closeTab(page, r);
  await expect.poll(refs, { timeout: 30_000, message: 'the saved workspace empty again' }).toEqual([]);
}

type State = Awaited<ReturnType<BrowserContext['storageState']>>;

async function fresh(browser: Browser, state: State, screen = EMPTY): Promise<BrowserContext> {
  const context = await browser.newContext({ ...VIEW, storageState: state });
  await hookOpen(context);
  await hookBench(context);
  await expectRows(context, screen);
  return context;
}

async function scenario(name: string, rtt: number, take: () => Promise<Pressed[]>): Promise<void> {
  const at = Date.now();
  const key = `${name}, ${rtt} ms`;
  try {
    const got = await take();
    scenarios.push({ name, rtt, runs: got.map((x) => x.run), taken: got.map((x) => x.taken).filter((x) => x !== null), load: load() });
  } catch (e) {
    failed[key] = e instanceof Error ? e.message : String(e);
    console.log(`open-bench: ${key} FAILED: ${failed[key]}`);
  }
  console.log(`open-bench: ${key} took ${Math.round((Date.now() - at) / 1000)} s`);
  save();
}

/** cold: a browser that never was here. page: one with Lem's files, in a page just loaded.
 * again: a page that has opened a terminal before. */
async function opens(browser: Browser, state: State, how: 'cold' | 'page' | 'again', rs: Res[], history = false): Promise<Pressed[]> {
  const out: Pressed[] = [];
  const pick = (i: number): Res => rs[i % rs.length] ?? missing('a resource to open');
  const screen = history ? FILLED : EMPTY;
  if (how === 'cold') {
    for (let i = 0; i < RUNS; i++) {
      const context = await fresh(browser, state, screen);
      try {
        const page = await context.newPage();
        const r = pick(i);
        await page.goto(`${D}/machines/${r.machine}`);
        out.push(await press(page, r, history));
        await putAway(page, r);
      } finally {
        await context.close();
      }
    }
    return out;
  }
  const context = await fresh(browser, state, screen);
  try {
    const page = await context.newPage();
    await page.goto(D);
    // One more than is kept: the first fills the browser's cache and opens the page's socket.
    for (let i = 0; i <= RUNS; i++) {
      const r = pick(i);
      if (how === 'page') await page.goto(`${D}/machines/${r.machine}`);
      const got = await press(page, r, history);
      if (i > 0) out.push(got);
      await putAway(page, r);
    }
  } finally {
    await context.close();
  }
  return out;
}

const listed = async (page: Page): Promise<void> => {
  await expect.poll(async () => (await loaded(page))['list'] !== undefined, { timeout: 30_000 }).toBe(true);
};

async function dashboards(browser: Browser, state: State, cold: boolean): Promise<Pressed[]> {
  const out: Pressed[] = [];
  let context = await fresh(browser, state);
  try {
    if (!cold) {
      const first = await context.newPage();
      await first.goto(D);
      await listed(first);
      await first.close();
    }
    for (let i = 0; i < RUNS; i++) {
      if (cold && i > 0) {
        await context.close();
        context = await fresh(browser, state);
      }
      const page = await context.newPage();
      await page.goto(D);
      await listed(page);
      const p = await loaded(page);
      const all = await steps(page);
      const step = (what: string): number =>
        all.find((s) => s.what === what)?.at ?? missing(`${what}, only ${all.map((s) => `${s.what} ${Math.round(s.at - p.origin)}`).join(', ')}; list ${Math.round((p['list'] ?? 0) - p.origin)}`);
      out.push({
        run: [
          ['the page is asked for', p.origin],
          ['the page is here (TCP, TLS, HTML)', p.htmlEnd],
          ['its scripts ask who is signed in', step('asks /v1/me')],
          ['the answer (GET /v1/me)', step('has /v1/me')],
          ['the machines are asked for', step('asks /v1/machines')],
          ['the answer (GET /v1/machines)', step('has /v1/machines')],
          ['the machine list is drawn', p['list'] ?? missing('the list')],
        ],
        taken: null,
      });
      await page.close();
    }
  } finally {
    await context.close();
  }
  return out;
}

/** Every pane's way back after a sleep: its signalling and its paths went while it slept. */
async function wakes(browser: Browser, state: State, machine: string, rtt: number): Promise<Pressed[]> {
  const out: Pressed[] = [];
  const context = await browser.newContext({ ...VIEW, storageState: state });
  await hookOpen(context);
  await hookBench(context);
  const page = await context.newPage();
  const signaling = await holdSignaling(page);
  const panes: T[] = [];
  try {
    await ask('rtt 0');
    await page.goto(D);
    for (let i = 0; i < PANES; i++) {
      const t = await newTerminal(context, page, machine, PROMPT);
      await type(t, 'termload steady -rate 10 -secs 1200 &\r');
      panes.push(t);
    }
    await ask(`rtt ${rtt}`);
    for (let i = 0; i < WAKES; i++) {
      // The last wake's connections settle, and each pane's next one stays under the limits.
      await sleep(10_000);
      for (const t of panes) await budget(t.r.id);
      signaling.drop();
      await ask('cut c');
      await sleep(ASLEEP * 1000);
      const frames = () => page.frames().filter((f) => f.url().endsWith('/__bb/term'));
      expect(frames().length, 'every pane has its frame').toBe(PANES);
      for (const f of frames()) await wake(f);
      const t0 = await page.evaluate(() => {
        const at = performance.timeOrigin + performance.now();
        dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
        return at;
      });
      signaling.release();
      const back = async (): Promise<number[]> => {
        const all = await Promise.all(
          frames().map(async (f) => {
            const m = await loaded(f).catch(() => null);
            if (m === null) return undefined;
            // A frame loaded again since has no wake of its own: its first output is the pane back.
            return m['back'] ?? (m.origin > t0 ? m['reply'] : undefined);
          }),
        );
        return all.filter((x): x is number => x !== undefined).sort((a, b) => a - b);
      };
      await expect.poll(async () => (await back()).length, { timeout: 120_000, intervals: [250], message: 'every pane prints again' }).toBe(PANES);
      const at = await back();
      out.push({
        run: [
          ['awake', t0],
          ['the first pane prints', at[0] ?? missing('a pane')],
          ['half of them do', at[Math.ceil(PANES / 2) - 1] ?? missing('a pane')],
          ['all of them do', at[PANES - 1] ?? missing('a pane')],
        ],
        taken: null,
      });
      await ask('uncut c');
    }
  } finally {
    signaling.release();
    await ask('uncut c');
    await ask('rtt 0');
    // The page first, or it would write its panes back.
    await page.goto('about:blank');
    await emptyWorkspace(page);
    await context.close();
  }
  return out;
}

const f0 = (x: number): string => (Number.isFinite(x) ? x.toFixed(0) : 'n/a');

function report(env: Record<string, string>): string {
  const o = ['# From a click to a usable screen', ''];
  o.push(
    "Taken by `scripts/open-bench.sh`, through the dashboard in Chromium. Times are in ms on one host's clock. A phase runs from the step above it to its own; **sum** is from the first step to it. A percentile is the nearest rank, so with under 20 runs p95 is the slowest run. **Round trips** is the median over the round trip added, and holds the processing too.",
    '',
  );
  for (const [k, v] of Object.entries(env)) o.push(`- ${k}: ${v}`);
  o.push('');
  for (const [k, v] of Object.entries(failed)) o.push(`**${k} failed and has no figures:** ${v.split('\n')[0] ?? ''}`, '');
  for (const s of scenarios) {
    const first = s.runs[0];
    if (first === undefined) continue;
    o.push(`## ${s.name}, ${s.rtt} ms round trip`, '', `${s.runs.length} runs; load average at the end ${s.load}.`, '');
    o.push('phase | median | p95 | min | max | round trips | sum, median | sum, p95', '--- | ---: | ---: | ---: | ---: | ---: | ---: | ---:');
    const at = (r: Run, j: number): number => r[j]?.[1] ?? NaN;
    first.forEach(([name], i) => {
      if (i === 0) return;
      const d = summarize(s.runs.map((r) => at(r, i) - at(r, i - 1)));
      const sum = summarize(s.runs.map((r) => at(r, i) - at(r, 0)));
      o.push(`${name} | ${f0(d.p50)} | ${f0(d.p95)} | ${f0(d.min)} | ${f0(d.max)} | ${s.rtt > 0 ? (d.p50 / s.rtt).toFixed(1) : ''} | ${f0(sum.p50)} | ${f0(sum.p95)}`);
    });
    o.push('');
    if (s.taken.length > 0) {
      const kb = (p: (t: Taken) => number): string => {
        const x = summarize(s.taken.map(p));
        return `${f0(x.p50 / 1000)} KB (${f0(x.min / 1000)} to ${f0(x.max / 1000)})`;
      };
      o.push(`The terminal's bytes on the data channel, median (min to max): ${kb((t) => t.first)} by the first drawing, ${kb((t) => t.right)} by the right screen, ${kb((t) => t.all)} in all.`, '');
    }
  }
  return o.join('\n');
}

const env: Record<string, string> = {};
function save(): void {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(new URL('results.json', OUT), JSON.stringify({ env, scenarios, failed }, null, 1));
  writeFileSync(new URL('report.md', OUT), report(env));
}

test('from a click to a usable screen', async ({ browser }) => {
  const context = await browser.newContext(VIEW);
  await hookBench(context);
  const page = await context.newPage();
  await signIn(page);
  const machine = await machineId(page, 'c');
  env['taken'] = new Date().toISOString();
  env['host'] = process.env.TERM_BENCH_HOST ?? '';
  env['chromium'] = `${browser.version()} (headless)`;
  env['load average at the start'] = load();
  env['not in the figures'] =
    'DNS has no delay added, no leg loses packets or is short of bandwidth, and a sleep is acted: the signalling socket closed and every media flow cut, then the online and visibilitychange events';
  const terminals: Res[] = [];
  const filled: Res[] = [];
  const apps: Res[] = [];
  if (wanted('terminal') || wanted('relay')) {
    for (let i = 0; i < TERMINALS; i++) {
      const t = await newTerminal(context, page, machine, PROMPT);
      terminals.push(t.r);
      await putAway(page, t.r);
    }
  }
  if (wanted('history')) {
    for (let i = 0; i < 2; i++) {
      const t = await newTerminal(context, page, machine, PROMPT);
      await type(t, 'termload print -kind text -mb 1 -id fill\r');
      await waitFor(t.f, 'TBfill:');
      filled.push(t.r);
      await putAway(page, t.r);
    }
  }
  if (wanted('app')) {
    for (let i = 0; i < 2; i++) {
      await budget();
      const r = await connectApp(page, machine);
      apps.push(r);
      await putAway(page, r);
    }
  }
  // The sign-in alone: what the dashboard keeps in the browser is no new browser's.
  const state = { cookies: (await context.storageState()).cookies, origins: [] };
  await context.close();

  for (const rtt of RTTS) {
    await ask('direct c');
    await ask(`rtt ${rtt}`);
    if (wanted('dashboard')) {
      await scenario('The dashboard, a browser new to Lem', rtt, () => dashboards(browser, state, true));
      await scenario('The dashboard, its files cached', rtt, () => dashboards(browser, state, false));
    }
    if (wanted('terminal')) {
      await scenario('A terminal, direct, a browser new to Lem', rtt, () => opens(browser, state, 'cold', terminals));
      await scenario("A terminal, direct, a page's first", rtt, () => opens(browser, state, 'page', terminals));
      await scenario('A terminal, direct, another in the same page', rtt, () => opens(browser, state, 'again', terminals));
    }
    if (wanted('history')) await scenario('A terminal with a full scrollback, direct, a page\'s first', rtt, () => opens(browser, state, 'page', filled, true));
    if (wanted('app')) await scenario("An app, direct, a page's first", rtt, () => opens(browser, state, 'page', apps));
    if (wanted('wake')) await scenario(`${PANES} terminals after ${ASLEEP} s asleep, direct`, rtt, () => wakes(browser, state, machine, rtt));
    if (wanted('relay')) {
      await ask('nodirect c');
      await ask(`rtt ${rtt}`);
      await scenario('A terminal, no direct path so relayed, a browser new to Lem', rtt, () => opens(browser, state, 'cold', terminals));
      await scenario('A terminal, no direct path so relayed, another in the same page', rtt, () => opens(browser, state, 'again', terminals));
    }
  }
  await ask('rtt 0');
  await ask('nodirect c');
  env['load average at the end'] = load();
  save();
  console.log(report(env));
  expect(Object.keys(failed), 'scenarios that failed').toEqual([]);
});
