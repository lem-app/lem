// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The pop-out tab on a phone with its keyboard up, an app and a terminal in it: the tab ends at the
// keyboard with its bar in sight, and fills the screen again once the keyboard goes. Two keyboards:
// Safari's, where only the visual viewport shrinks and innerHeight reads as short as it for a
// moment, as the events come (keyboard-agent.spec.ts), and one that shrinks the layout viewport.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, hostLog, setGlobalHooks, signIn } from '../lib/rt.ts';
import { live, shellAt, tabOf, tabRt, watchFrames, watchRequests } from '../lib/tab-shell.ts';

const PHONE = { width: 390, height: 664 };
const KB = 296;

test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (no isMobile on Firefox)');
test.use({ viewport: PHONE, deviceScaleFactor: 3, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await tabRt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

type W = Window & { __kb?: EventTarget & { height: number }; __short?: number | null };

/** Safari's keyboard at `covered` px, in steps, each step's events read with innerHeight as short
 * as the visual viewport, and tall again after with no event. */
async function safari(page: Page, covered: number[]): Promise<void> {
  await page.evaluate(async (covered) => {
    const w = window as W;
    if (w.__kb === undefined) {
      const own = Object.getOwnPropertyDescriptor(window, 'innerHeight') ?? Object.getOwnPropertyDescriptor(Window.prototype, 'innerHeight')!;
      const real = () => own.get!.call(window) as number;
      const fake = Object.assign(new EventTarget(), { height: real(), width: innerWidth, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
      Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
      Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => w.__short ?? real() });
      w.__kb = fake;
    }
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    for (const c of covered) {
      const kb = w.__kb!;
      w.__short = null;
      kb.height = innerHeight - c;
      w.__short = kb.height;
      kb.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('resize'));
      await frame();
      w.__short = null;
      await frame();
    }
  }, covered);
}

/** A keyboard that shrinks the layout viewport, as interactive-widget=resizes-content asks. */
async function shrinking(page: Page, covered: number): Promise<void> {
  await page.setViewportSize({ width: PHONE.width, height: PHONE.height - covered });
}

interface Reach {
  // The most the frame area and the shell reach past the visible part's foot.
  frame: number;
  shell: number;
  // The least the bar's top is below the visible part's top, the most its foot is past its foot.
  barTop: number;
  barFoot: number;
  // The least and the most the shell covers of the page.
  shellTop: number;
  shellEnd: number;
}

/** Where the tab lies against the visible part over `ms`, every drawn frame. */
async function reach(p: Page, ms: number): Promise<Reach> {
  return p.evaluate(async (ms) => {
    const r: Reach = { frame: -Infinity, shell: -Infinity, barTop: Infinity, barFoot: -Infinity, shellTop: Infinity, shellEnd: -Infinity };
    const end = performance.now() + ms;
    while (performance.now() < end) {
      const vv = window.visualViewport!;
      const foot = vv.offsetTop + vv.height;
      const area = document.querySelector('[data-testid="tab-frame"]')!.getBoundingClientRect();
      const tab = document.querySelector('[data-testid="tab-shell"]') ?? document.querySelector('[data-testid="tab-frame"]')!.parentElement!;
      const { top, bottom } = tab.getBoundingClientRect();
      // Its padding is what lies below the visible part.
      const shell = { top, bottom: bottom - parseFloat(getComputedStyle(tab).paddingBottom) };
      const bar = document.querySelector('[data-testid="tab-bar"]')!.getBoundingClientRect();
      r.frame = Math.max(r.frame, area.bottom - foot);
      r.shell = Math.max(r.shell, shell.bottom - foot);
      r.barTop = Math.min(r.barTop, bar.top - vv.offsetTop);
      r.barFoot = Math.max(r.barFoot, bar.bottom - foot);
      r.shellTop = Math.min(r.shellTop, shell.top);
      r.shellEnd = Math.max(r.shellEnd, shell.bottom);
      await new Promise((f) => requestAnimationFrame(f));
    }
    return r;
  }, ms);
}

async function up(p: Page, what: string, key: () => Promise<void> = async () => {}): Promise<void> {
  await expect.poll(async () => (await reach(p, 150)).frame, { message: `${what}: the frame area ends at the keyboard` }).toBeLessThanOrEqual(1);
  // Each key: Safari's short reading again; the tab must not move.
  for (let k = 0; k < 3; k++) {
    const r = await reach(p, 300);
    expect(r.frame, `${what}: px of the frame area under the keyboard`).toBeLessThanOrEqual(1);
    expect(r.shell, `${what}: px of the tab under the keyboard`).toBeLessThanOrEqual(1);
    expect(r.barTop, `${what}: the bar above the visible part`).toBeGreaterThanOrEqual(-1);
    expect(r.barFoot, `${what}: the bar under the keyboard`).toBeLessThanOrEqual(1);
    await key();
  }
}

async function down(p: Page, what: string): Promise<void> {
  await expect
    .poll(async () => {
      const r = await reach(p, 150);
      return [r.shellTop, r.shellEnd];
    }, { message: `${what}: the tab fills the screen` })
    .toEqual([0, PHONE.height]);
}

for (const [name, res] of [['an app', RES.a1], ['a terminal', RES.termA]] as const) {
  test(`${name} in its own tab, Safari's keyboard: the tab ends at the keyboard with its bar in sight, and fills the screen once it goes`, async ({ page, context }) => {
    await signIn(page);
    const p = await shellAt(context, res);
    await live(p);
    await down(p, 'before');
    await safari(p, [0]);
    await safari(p, Array.from({ length: 6 }, (_, i) => Math.round((KB * (i + 1)) / 6)));
    await expect.poll(() => p.evaluate(() => innerHeight)).toBe(PHONE.height);
    await up(p, 'up', () => safari(p, [KB]));
    await safari(p, [0]);
    await down(p, 'gone');
  });

  test(`${name} in its own tab, a keyboard that shrinks the layout viewport: the tab ends at the keyboard with its bar in sight, and fills the screen once it goes`, async ({ page, context }) => {
    await signIn(page);
    const p = await shellAt(context, res);
    await live(p);
    await down(p, 'before');
    await shrinking(p, KB);
    await up(p, 'up');
    await shrinking(p, 0);
    await down(p, 'gone');
  });
}

test('the keyboard readout in the tab: drawn when the page was loaded with ?readout=keyboard, and the ask goes no further than the load', async ({ page, context }) => {
  const reqs = watchRequests(context);
  const toFrame = await watchFrames(context);
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  await expect(p.getByTestId('keyboard-readout')).toHaveCount(0);
  const t0 = Date.now();
  const at = reqs.length;
  const tab = await tabOf(RES.a1);
  await p.goto(`${tab}/?readout=keyboard`);
  await live(p);
  await expect(p.getByTestId('tab-interstitial-bar'), 'the ask was taken for an app path').toHaveCount(0);
  await expect(p.getByTestId('keyboard-readout')).toContainText(/page inner 664 scroll 0\nvv h 664 top 0 scale 1\.00\nshell end 664 chrome here\npanes end \?\nframe \d+ to \d+\nfocus/, { timeout: 15_000 });
  expect(new URL(p.url()).pathname + new URL(p.url()).search).toBe('/');
  await p.waitForTimeout(1000); // wait-ok: the assertion is that nothing more goes out, and only time can show an absence
  const later = reqs.slice(at).filter((r) => r.url().includes('readout'));
  expect(later.map((r) => r.url()), 'the ask went out past the page load').toEqual([`${tab}/?readout=keyboard`]);
  expect(JSON.stringify(toFrame).includes('readout'), 'the ask was posted to the frame').toBe(false);
  const up = (await hostLog('upstream')).filter((l) => l.at >= t0);
  expect(JSON.stringify(up).includes('readout'), "the ask reached the app's server").toBe(false);
});
