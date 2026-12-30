// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A terminal's speed figures (term.js, TripTimes): asked by the dashboard with timings_ask and
// answered with numbers only. Run once as it is (xterm.js) and once with RT_TERM_ROWS=on (the
// new terminal renderer): the same definition for both.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { ROWS_ON } from '../lib/screen.ts';
import { RES, activateFrame, hostPrint, open, originOf, resourceFrame, signIn, paneItem } from '../lib/rt.ts';

interface Timing {
  n: number;
  p50: number;
  p95: number;
}
interface Timings {
  r: string;
  key: Timing;
  open: Timing;
  back: Timing;
  opening?: Partial<Record<'files' | 'signal' | 'connect' | 'screen', number>>;
}

const RENDERER = ROWS_ON ? 'rows' : 'xterm';

async function terminal(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

/** Posts msgs to the frame from the dashboard's own window, as D does, and collects what the
 * frame says back for waitMs: the timings answers among it. */
async function ask(page: Page, f: Frame, msgs: unknown[], waitMs = 1500): Promise<unknown[]> {
  const origin = await originOf(RES.termA);
  const el = await f.frameElement();
  return el.evaluate(
    async (iframe, { origin, msgs, waitMs }) => {
      const w = (iframe as HTMLIFrameElement).contentWindow;
      const got: unknown[] = [];
      const on = (e: MessageEvent) => {
        if (e.source === w && e.origin === origin && (e.data as { t?: string })?.t === 'timings') got.push(e.data);
      };
      window.addEventListener('message', on);
      for (const m of msgs) w?.postMessage(m, origin);
      await new Promise((r) => setTimeout(r, waitMs));
      window.removeEventListener('message', on);
      return got;
    },
    { origin, msgs, waitMs },
  );
}

async function figures(page: Page, f: Frame, reset = false): Promise<Timings> {
  const got = await ask(page, f, [reset ? { v: 1, t: 'timings_ask', reset: true } : { v: 1, t: 'timings_ask' }], 700);
  expect(got, 'one answer to one ask').toHaveLength(1);
  const t = got[0] as Timings & Record<string, unknown>;
  const members = ['back', 'key', 'open', 'r', 't', 'v', ...(t.opening === undefined ? [] : ['opening'])];
  expect(Object.keys(t).sort(), 'the answer carries more than its members').toEqual(members.sort());
  for (const k of ['key', 'open', 'back'] as const) expect(Object.keys(t[k]).sort()).toEqual(['n', 'p50', 'p95']);
  for (const [k, v] of Object.entries(t.opening ?? {})) {
    expect(['files', 'signal', 'connect', 'screen'], 'a step of the opening').toContain(k);
    expect(Number.isInteger(v) && v >= 0).toBe(true);
  }
  return t;
}

/** Keys typed at rest: each after the last echo, well apart. */
async function typeAtRest(page: Page, keys: string): Promise<void> {
  for (const k of keys) {
    await page.waitForTimeout(400);
    await page.keyboard.press(k);
  }
  await page.waitForTimeout(400);
}

test('a key typed at rest gives a plausible figure, the page its opening, and the renderer is named', async ({ page }) => {
  const f = await terminal(page);
  const before = await figures(page, f);
  expect(before.r).toBe(RENDERER);
  expect(before.key.n, 'no key typed yet').toBe(0);
  await typeAtRest(page, 'abcde');
  await expect(f.locator('.lem-test-rows')).toContainText('abcde');
  const t = await figures(page, f);
  expect(t.r).toBe(RENDERER);
  expect(t.key.n, 'keys typed at rest that counted').toBeGreaterThanOrEqual(3);
  expect(t.key.n).toBeLessThanOrEqual(5);
  expect(t.key.p50, 'a key to its echo drawn: more than nothing, less than a second here').toBeGreaterThan(0);
  expect(t.key.p95).toBeLessThan(1000);
  expect(t.key.p50).toBeLessThanOrEqual(t.key.p95);
  expect(t.open.n, 'the page was shown from its start: its first screen is timed once').toBe(1);
  expect(t.open.p50).toBeGreaterThan(0);
  expect(t.open.p50).toBeLessThan(60_000);
  // The opening's four steps add up to it, each rounded on its own.
  const o = t.opening ?? {};
  expect(Object.keys(o).sort(), 'every step of a page shown from its start').toEqual(['connect', 'files', 'screen', 'signal']);
  const sum = (o.files ?? 0) + (o.signal ?? 0) + (o.connect ?? 0) + (o.screen ?? 0);
  expect(Math.abs(sum - t.open.p50)).toBeLessThanOrEqual(3);
  test.info().annotations.push({
    type: `figures (${RENDERER})`,
    description: `key p50 ${t.key.p50} ms p95 ${t.key.p95} ms n ${t.key.n}; open ${t.open.p50} ms (${JSON.stringify(o)})`,
  });
  const fresh = await figures(page, f, true);
  expect([fresh.key, fresh.open, fresh.back], 'start over drops every figure').toEqual([
    { n: 0, p50: 0, p95: 0 },
    { n: 0, p50: 0, p95: 0 },
    { n: 0, p50: 0, p95: 0 },
  ]);
});

/** Holds the frame's clock still: performance.now(), its events' and its animation frames'. What
 * comes back moves it on, by ms. */
async function clockHeld(f: Frame): Promise<(ms: number) => Promise<void>> {
  await f.evaluate(() => {
    const w = window as unknown as { __now: number };
    w.__now = performance.now();
    performance.now = () => w.__now;
    Object.defineProperty(Event.prototype, 'timeStamp', { get: () => w.__now });
    const frame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (fn) => frame(() => fn(w.__now));
  });
  return (ms) => f.evaluate((ms) => void ((window as unknown as { __now: number }).__now += ms), ms);
}

test('a key typed just after output that nothing waited for adds no figure, and one typed at rest does', async ({ page }) => {
  const f = await terminal(page);
  const rows = f.locator('.lem-test-rows');
  const pass = await clockHeld(f);
  await pass(1000);
  await hostPrint(RES.termA, 'by-itself ');
  await expect(rows).toContainText('by-itself');
  await figures(page, f, true);
  await pass(100);
  await page.keyboard.press('x');
  await expect(rows).toContainText('by-itself x');
  expect((await figures(page, f)).key.n, 'the key just after output counted').toBe(0);
  await pass(1000);
  await page.keyboard.press('y');
  await expect(rows).toContainText('by-itself xy');
  await expect.poll(async () => (await figures(page, f)).key.n, { message: 'the key typed at rest counted' }).toBe(1);
});

test('a malformed ask is ignored, and a well-formed one is answered', async ({ page }) => {
  const f = await terminal(page);
  const bad = [
    { v: 1, t: 'timings_ask', reset: 1 },
    { v: 1, t: 'timings_ask', reset: 'yes' },
    { v: 1, t: 'timings_ask', n: 1000 },
    { v: 2, t: 'timings_ask' },
    { t: 'timings_ask' },
    { v: 1, t: 'timings', r: 'xterm', key: { n: 0, p50: 0, p95: 0 }, open: { n: 0, p50: 0, p95: 0 }, back: { n: 0, p50: 0, p95: 0 } },
  ];
  expect(await ask(page, f, bad), 'an answer to a malformed ask').toEqual([]);
  expect(await ask(page, f, [{ v: 1, t: 'timings_ask' }], 700)).toHaveLength(1);
});

test('Terminal details shows the figures, at 320 px', async ({ page }) => {
  await terminal(page);
  await typeAtRest(page, 'ab');
  await page.setViewportSize({ width: 320, height: 640 });
  await paneItem(page, RES.termA, 'Details');
  await page.getByRole('dialog').getByRole('button', { name: 'Terminal details' }).click();
  const d = page.getByRole('dialog', { name: 'Terminal details' });
  await expect(d).toBeVisible();
  await expect(d.getByTestId('timings-renderer')).toHaveText(ROWS_ON ? 'New terminal renderer' : 'xterm.js');
  await expect(d.getByTestId('timings-key').getByRole('cell').last()).not.toHaveText('0');
  // The steps come the whole way from the frame: each has a figure here.
  for (const k of ['files', 'signal', 'connect', 'screen']) {
    await expect(d.getByTestId(`opening-${k}`).getByRole('cell'), `the opening's ${k} step`).toHaveText(/\d/);
  }
  const box = await d.boundingBox();
  expect(box !== null && box.x >= 0 && box.x + box.width <= 320, 'the dialog fits 320 px').toBe(true);
  // For review: rt-box copies results/ out.
  await page.screenshot({ path: `./results/screens/preview/terminal-details-${RENDERER}-320.png` });
  await d.getByRole('button', { name: 'Start over' }).click();
  await expect(d.getByTestId('timings-key').getByRole('cell').last()).toHaveText('0');
});
