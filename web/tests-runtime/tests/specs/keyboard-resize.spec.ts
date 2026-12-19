// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The on-screen keyboard opening and closing costs the terminal one resize each. Safari's keyboard
// is imitated by a visual viewport that shrinks at once or in steps, Chrome's on Android by the
// layout viewport. How a real phone times its steps is checked by hand.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, go, hostLog, open, openButton, resourceFrame, signIn, splitOpen, tab, workspace } from '../lib/rt.ts';

const PHONE = { width: 390, height: 664 };
const TABLET = { width: 1106, height: 820 };
const KB = 336;

interface Sample {
  at: number;
  /** Page: the shell's foot above the keyboard's top, in px. Frame: the grid's foot above the frame's or the key bar's. */
  gap: number;
  h: number;
}
interface Rec {
  samples: Sample[];
  grids: { at: number; cols: number; rows: number }[];
}
type W = Window & { __rec?: Rec; __kb?: EventTarget & { height: number }; __lemT?: { term: { rows: number; onResize(fn: (s: { cols: number; rows: number }) => void): void } } };

async function shell(page: Page): Promise<Frame> {
  await signIn(page);
  await go(page, `/machines/${RES.termA.machine}`);
  await openButton(page, RES.termA).dispatchEvent('click');
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f, { tap: true });
  await f.locator('.xterm').tap();
  await page.evaluate(() => {
    const w = window as W;
    const r: Rec = { samples: [], grids: [] };
    w.__rec = r;
    const look = () => {
      const s = document.querySelector('[data-testid="panes"]')?.closest('main')?.getBoundingClientRect();
      const vv = window.visualViewport;
      const i = document.activeElement?.getBoundingClientRect();
      if (s !== undefined && vv !== null && i !== undefined) r.samples.push({ at: Date.now(), gap: vv.offsetTop + vv.height - s.bottom, h: i.height });
    };
    // In a task after the animation frame: what was painted, ResizeObservers' work included.
    const c = new MessageChannel();
    c.port1.onmessage = () => {
      // A size that came after the frame was not painted yet.
      if (innerHeight === h) look();
    };
    let h = 0;
    const tick = () => {
      h = innerHeight;
      c.port2.postMessage(0);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await f.evaluate(() => {
    const w = window as W;
    const r: Rec = { samples: [], grids: [] };
    w.__rec = r;
    w.__lemT?.term.onResize((s) => r.grids.push({ at: Date.now(), cols: s.cols, rows: s.rows }));
    const look = () => {
      const s = document.querySelector('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen')?.getBoundingClientRect();
      const b = document.querySelector('.lem-keybar:not([hidden])')?.getBoundingClientRect();
      if (s !== undefined) r.samples.push({ at: Date.now(), gap: (b?.top ?? innerHeight) - s.bottom, h: innerHeight });
    };
    const c = new MessageChannel();
    c.port1.onmessage = () => {
      // A size that came after the frame was not painted yet.
      if (innerHeight === h) look();
    };
    let h = 0;
    const tick = () => {
      h = innerHeight;
      c.port2.postMessage(0);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  return f;
}

/** Safari's keyboard through heights of its own, one every other frame. */
async function safari(page: Page, covered: number[]): Promise<void> {
  await page.evaluate(async (covered) => {
    const w = window as W;
    if (w.__kb === undefined) {
      const fake = Object.assign(new EventTarget(), { height: innerHeight, width: innerWidth, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
      const real = window.visualViewport;
      Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
      // Who listens to the real one listens to this one.
      real?.addEventListener('resize', () => fake.dispatchEvent(new Event('resize')));
      w.__kb = fake;
      (real as EventTarget & { __fake?: EventTarget }).__fake = fake;
    }
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    for (const c of covered) {
      w.__kb.height = innerHeight - c;
      w.__kb.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('resize'));
      await frame();
      await frame();
    }
  }, covered);
}

/** Every frame told the device's screen: the harness tells a frame of another process the host's
 * (Chromium) or the frame's own size (WebKit). */
const onScreen = (page: Page, size: { width: number; height: number }) =>
  page.addInitScript(({ width, height }) => {
    Object.defineProperty(screen, 'width', { get: () => width });
    Object.defineProperty(screen, 'height', { get: () => height });
  }, size);

const steps = (from: number, to: number, n = 8) => Array.from({ length: n }, (_, i) => Math.round(from + ((to - from) * (i + 1)) / n));

const KINDS: Record<string, { up: (p: Page) => Promise<void>; down: (p: Page) => Promise<void> }> = {
  'Safari, at once': { up: (p) => safari(p, [KB]), down: (p) => safari(p, [0]) },
  'Safari, in steps': { up: (p) => safari(p, steps(0, KB)), down: (p) => safari(p, steps(KB, 0)) },
  'Chrome on Android': {
    up: (p) => p.setViewportSize({ width: PHONE.width, height: PHONE.height - KB }),
    down: (p) => p.setViewportSize(PHONE),
  },
};

interface Phase {
  heights: number[];
  grids: string[];
  sent: string[];
  pageGap: number;
  frameGap: number;
  pageOpen: number;
  framesOpen: number;
  last: number;
}

/** What one opening or closing did, read once nothing has moved for a while. */
async function phase(page: Page, f: Frame, act: () => Promise<void>): Promise<Phase> {
  const t0 = Date.now();
  await act();
  await page.waitForTimeout(1200);
  const read = () => {
    const r = (window as W).__rec;
    return { samples: r?.samples ?? [], grids: r?.grids ?? [] };
  };
  const p = await page.evaluate(read);
  const g = await f.evaluate(read);
  const sent = (await hostLog('resize')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id);
  const after = <T extends { at: number }>(l: T[]) => l.filter((x) => x.at >= t0);
  const heights = after(g.samples).map((s) => s.h).filter((h, i, l) => i > 0 && h !== l[i - 1]);
  const row = 20 + 4;
  return {
    heights,
    grids: after(g.grids).map((x) => `${x.cols}x${x.rows}`),
    sent: sent.map((l) => `${String(l.cols)}x${String(l.rows)}`),
    pageGap: Math.max(...after(p.samples).map((s) => Math.round(s.gap))),
    frameGap: Math.max(...after(g.samples).map((s) => Math.round(s.gap))),
    pageOpen: after(p.samples).filter((s) => s.gap > 1).length,
    framesOpen: after(g.samples).filter((s) => s.gap > row).length,
    last: Math.max(0, ...after(g.grids).map((x) => x.at - t0)),
  };
}

test.describe('the keyboard, on a phone', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (no isMobile on Firefox)');
  test.use({
    viewport: PHONE,
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });
  test.beforeEach(({ page }) => onScreen(page, PHONE));

  for (const [name, kb] of Object.entries(KINDS)) {
    test(`${name}: one resize as it opens, one as it closes, and nothing bare`, async ({ page }) => {
      const f = await shell(page);
      if (name.startsWith('Safari')) await safari(page, [0]);
      await page.waitForTimeout(500);
      const up = await phase(page, f, () => kb.up(page));
      await expect(workspace(page)).toHaveAttribute('data-typing', 'true');
      await expect(f.getByRole('toolbar', { name: 'Terminal keys' })).toBeVisible();
      const down = await phase(page, f, () => kb.down(page));
      await expect(workspace(page)).not.toHaveAttribute('data-typing', /./);
      console.log(`MEASURE ${name}: ${JSON.stringify({ up, down })}`);
      for (const [what, p] of [['opens', up], ['closes', down]] as const) {
        expect.soft(p.sent.length, `sizes sent to the machine as it ${what}: ${p.sent.join(' ')}`).toBe(1);
        expect.soft(p.grids.length, `the grid's sizes as it ${what}: ${p.grids.join(' ')}`).toBe(1);
        expect.soft(p.heights.length, `the frame's heights as it ${what}: ${p.heights.join(' ')}`).toBeLessThanOrEqual(1);
        expect.soft(p.framesOpen, `paints with the frame bare under its rows as it ${what}, at most ${p.frameGap} px`).toBe(0);
        // A closing keyboard is told from its suggestions row going by its first 60 px.
        expect.soft(p.pageGap, `px of page bare over the keyboard as it ${what}`).toBeLessThanOrEqual(60);
      }
    });
  }

  test('a key typed while the keyboard still moves reaches the machine once, before the new size', async ({ page }) => {
    const f = await shell(page);
    await safari(page, [0]);
    await page.waitForTimeout(500);
    const t0 = Date.now();
    await Promise.all([safari(page, steps(0, KB, 20)), page.keyboard.press('x')]);
    const of = async (kind: 'stdin' | 'resize') => (await hostLog(kind)).filter((l) => l.at >= t0 && l.terminal === RES.termA.id);
    await expect.poll(async () => (await of('resize')).length).toBe(1);
    const typed = await of('stdin');
    expect(typed.map((l) => String(l.data)).join('')).toBe('x');
    expect(typed[0]?.at).toBeLessThanOrEqual((await of('resize'))[0]?.at ?? 0);
    await expect(f.locator('.lem-test-rows')).toContainText('x');
  });

  /** One new size from act on, the keyboard going a while after the focus left. */
  async function leaves(page: Page, f: Frame, act: () => Promise<void>): Promise<void> {
    await phase(page, f, () => safari(page, steps(0, KB)));
    const down = await phase(page, f, async () => {
      await act();
      await page.waitForTimeout(300);
      await safari(page, steps(KB, 0));
    });
    expect(down.sent, down.sent.join(' ')).toHaveLength(1);
    await expect(f.getByRole('toolbar', { name: 'Terminal keys' })).toBeHidden();
    await expect(workspace(page)).not.toHaveAttribute('data-typing', /./);
  }

  test("the key bar's own Hide keyboard: one resize, though the keyboard goes later than the focus", async ({ page }) => {
    const f = await shell(page);
    await safari(page, [0]);
    await leaves(page, f, () => f.getByRole('button', { name: 'Hide keyboard' }).tap());
  });

  test('the focus leaving for the dashboard: one resize, though the keyboard goes later', async ({ page }) => {
    const f = await shell(page);
    await safari(page, [0]);
    await leaves(page, f, () => workspace(page).focus());
  });

  test("the pane's More tapped while typing: one resize, and the menu stays open", async ({ page }) => {
    const f = await shell(page);
    await safari(page, [0]);
    await leaves(page, f, () => workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true }).tap());
    await expect(page.getByRole('menu')).toBeVisible();
  });

  test('a rotation with the keyboard up: one resize each way', async ({ page }) => {
    const f = await shell(page);
    await safari(page, [0]);
    await phase(page, f, () => safari(page, [KB]));
    // The keyboard's height turns with the page.
    await page.evaluate(() => {
      window.addEventListener('resize', () => {
        const k = (window as W).__kb;
        if (k !== undefined) k.height = innerHeight - (innerWidth > innerHeight ? 200 : 336);
      }, true);
    });
    const side = await phase(page, f, () => page.setViewportSize({ width: 844, height: 390 }));
    expect(side.sent, side.sent.join(' ')).toHaveLength(1);
    const back = await phase(page, f, () => page.setViewportSize(PHONE));
    expect(back.sent, back.sent.join(' ')).toHaveLength(1);
  });

  test('a phone on its side, its keyboard low: the key bar shows though the chrome gives the frame room in the same pass', async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    const f = await shell(page);
    await safari(page, [0]);
    const up = await phase(page, f, () => safari(page, steps(0, 162)));
    await expect(f.getByRole('toolbar', { name: 'Terminal keys' })).toBeVisible();
    expect(up.sent.length, up.sent.join(' ')).toBe(1);
  });
});

test.describe('the keyboard, on a tablet', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (no isMobile on Firefox)');
  test.use({
    viewport: TABLET,
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });

  test('a pane that loses the keys to the one beside it gives up its key bar at once', async ({ page }) => {
    await onScreen(page, TABLET);
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await splitOpen(page, RES.termA, RES.termB);
    const a = await resourceFrame(page, RES.termA);
    const b = await resourceFrame(page, RES.termB);
    await activateFrame(page, a, { tap: true });
    await a.locator('.xterm').tap();
    await safari(page, [0]);
    await safari(page, [400]);
    const bar = (f: Frame) => f.getByRole('toolbar', { name: 'Terminal keys' });
    await expect(bar(a)).toBeVisible();
    // Timed in the frame, from its blur to its bar's going.
    const took = a.evaluate(
      () =>
        new Promise<number>((done) => {
          let left = NaN;
          addEventListener('blur', () => (left = performance.now()));
          const el = document.querySelector('.lem-keybar');
          new MutationObserver(() => {
            if (el?.hasAttribute('hidden') === true) done(performance.now() - left);
          }).observe(el as Element, { attributes: true });
        }),
    );
    await activateFrame(page, b, { tap: true });
    await b.locator('.xterm').tap();
    expect(await took, 'ms from the blur to the bar gone').toBeLessThan(400);
    await expect(bar(b)).toBeVisible();
  });
});
