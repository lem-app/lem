// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, contentFrame, fullScreen, go, hostLog, open, paneHead, paneMenu, resourceFrame, signIn, workspace, paneName } from '../lib/rt.ts';

const SHOTS = './results/screens';
const SIZES = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const;

/** As on iPhone Safari: no element fullscreen, so full screen is the page's alone. */
async function noElementFullscreen(page: Page): Promise<void> {
  await page.addInitScript(() => Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false }));
}

async function measure(page: Page, f: Frame | null) {
  const top = await page.evaluate(() => {
    const se = document.scrollingElement ?? document.documentElement;
    const r = document.querySelector('iframe')?.getBoundingClientRect();
    return {
      vw: innerWidth,
      vh: innerHeight,
      scrolls: se.scrollHeight > innerHeight || se.scrollWidth > innerWidth,
      frame: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null,
    };
  });
  const grid =
    f === null
      ? null
      : await f.evaluate(() => {
          const s = document.querySelector('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen')?.getBoundingClientRect();
          const rows = document.querySelectorAll('.lem-test-rows > div');
          const cell = s && rows.length > 0 ? s.height / rows.length : 0;
          return { vh: innerHeight, bottom: s?.bottom ?? -1, rows: rows.length, cell };
        });
  return { top, grid };
}

async function expectFills(page: Page, f: Frame | null, what: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const { top, grid } = await measure(page, f);
        const fr = top.frame;
        return {
          pageScrolls: top.scrolls,
          frameFillsViewport:
            fr !== null && Math.abs(fr.x) < 1 && Math.abs(fr.y) < 1 && Math.abs(fr.w - top.vw) < 1 && Math.abs(fr.h - top.vh) < 1,
          gridFillsFrame: grid === null || (grid.cell > 0 && grid.bottom <= grid.vh && grid.vh - grid.bottom < grid.cell + 4),
        };
      },
      { message: what },
    )
    .toEqual({ pageScrolls: false, frameFillsViewport: true, gridFillsFrame: true });
}

async function lastResizeRows(t0: number): Promise<number | undefined> {
  return (await hostLog('resize')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).at(-1)?.rows as number | undefined;
}

async function typedSince(t0: number): Promise<string> {
  return (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
}

async function openTerminal(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  return f;
}

/**
 * The rows shown, once they are as many as the shell was last told since t0. The text they are
 * counted in follows a draw by a moment, so one look can still count the size before.
 */
async function settledRows(page: Page, f: Frame, t0: number, what: string): Promise<number> {
  let rows = 0;
  await expect
    .poll(
      async () => {
        rows = (await measure(page, f)).grid?.rows ?? 0;
        return rows > 0 && rows === (await lastResizeRows(t0));
      },
      { message: what },
    )
    .toBe(true);
  return rows;
}

test('full screen in the page (no element fullscreen, as on iPad): the terminal fills the viewport, refits, and comes back', async ({ page }) => {
  await noElementFullscreen(page);
  await page.setViewportSize(SIZES.desktop);
  const f = await openTerminal(page);
  // Once the grid has its frame's size: the prompt can come while it still has xterm.js's first 24 rows.
  // Those can also overflow a frame that has no size of its own yet, which is not filling it.
  await expect
    .poll(async () => {
      const { grid } = await measure(page, f);
      return grid !== null && grid.cell > 0 && grid.bottom <= grid.vh && grid.vh - grid.bottom < grid.cell + 4;
    })
    .toBe(true);
  const before = (await measure(page, f)).grid?.rows ?? 0;
  await page.screenshot({ path: `${SHOTS}/fullscreen-terminal-desktop-normal.png` });

  let t0 = Date.now();
  await fullScreen(page, RES.termA);
  await expect(workspace(page)).toHaveAttribute('data-full', 'page');
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Exit full screen: shell on alpha' })).toBeVisible();
  await expect(workspace(page).getByRole('status').first()).toHaveText(/full screen\. The exit button is at the top right\./);
  const full = await settledRows(page, f, t0, 'the new size reached the shell');
  expect(full, 'more rows without the chrome').toBeGreaterThan(before);
  await expectFills(page, f, 'full screen');
  await page.screenshot({ path: `${SHOTS}/fullscreen-terminal-desktop-full.png` });

  // The keys went back to the terminal with no click, and Escape is the shell's.
  t0 = Date.now();
  await page.keyboard.type('ls');
  await page.keyboard.press('Escape');
  await expect.poll(() => typedSince(t0)).toBe('ls\x1b');
  await expect(workspace(page)).toHaveAttribute('data-full', 'page');

  t0 = Date.now();
  await page.setViewportSize({ width: SIZES.desktop.height, height: SIZES.desktop.width });
  await settledRows(page, f, t0, 'the rotated size reached the shell');
  await expectFills(page, f, 'full screen, rotated');
  await page.setViewportSize(SIZES.desktop);

  t0 = Date.now();
  await page.getByRole('button', { name: 'Exit full screen: shell on alpha' }).click();
  await expect(workspace(page)).not.toHaveAttribute('data-full', /./);
  await expect(paneHead(page, RES.termA)).toBeVisible();
  await expect(workspace(page).getByRole('status').first()).toHaveText('Full screen ended.');
  await expect.poll(async () => (await measure(page, f)).grid?.rows).toBe(before);
  await expect.poll(() => lastResizeRows(t0), { message: 'the restored size reached the shell' }).toBe(before);
  t0 = Date.now();
  await page.keyboard.type('x');
  await expect.poll(() => typedSince(t0), { message: 'the keys are the terminal’s after exit too' }).toBe('x');
});

test('on a phone there is no full screen: the menu does not offer it, and a window made as narrow as one leaves it', async ({ page }) => {
  await noElementFullscreen(page);
  await page.setViewportSize(SIZES.desktop);
  await openTerminal(page);
  await fullScreen(page, RES.termA);
  await expect(workspace(page)).toHaveAttribute('data-full', 'page');
  await page.setViewportSize(SIZES.phone);
  await expect(workspace(page)).not.toHaveAttribute('data-full', /./);
  await expect(page.getByTestId('phone-back')).toBeVisible();
  const menu = await paneMenu(page, RES.termA);
  await expect(menu.getByRole('menuitem', { name: 'Details', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Full screen', exact: true })).toHaveCount(0);
});

test('browser fullscreen with Escape locked to the page (Chromium)', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Keyboard Lock is Chromium-only; element fullscreen in headless Firefox and WebKit is not measured here');
  await page.addInitScript(() => {
    const w = window as unknown as { __kb: string[] };
    w.__kb = [];
    const k = (navigator as Navigator & { keyboard?: { lock(keys?: string[]): Promise<void>; unlock(): void } }).keyboard;
    if (k === undefined) return;
    const lock = k.lock.bind(k);
    const unlock = k.unlock.bind(k);
    k.lock = (keys?: string[]) => {
      w.__kb.push(`lock:${(keys ?? []).join(',')}`);
      return lock(keys);
    };
    k.unlock = () => {
      w.__kb.push('unlock');
      unlock();
    };
  });
  await page.setViewportSize(SIZES.desktop);
  const f = await openTerminal(page);
  const before = (await measure(page, f)).grid?.rows ?? 0;

  let t0 = Date.now();
  await fullScreen(page, RES.termA);
  await expect(workspace(page)).toHaveAttribute('data-full', 'browser');
  expect(await page.evaluate(() => document.fullscreenElement?.getAttribute('aria-label'))).toBe('Workspace');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __kb: string[] }).__kb)).toEqual(['lock:Escape']);
  // The terminal needs no fullscreen permission: its parent element is the
  // fullscreen one.
  expect(await page.locator('iframe').getAttribute('allow')).toBe('clipboard-write');
  await expectFills(page, f, 'browser fullscreen');
  await expect.poll(() => lastResizeRows(t0)).toBe((await measure(page, f)).grid?.rows);
  await page.screenshot({ path: `${SHOTS}/fullscreen-terminal-desktop-browser.png` });

  // Holding Escape to leave is the browser's own UI, which input sent through
  // the DevTools protocol does not reach.
  t0 = Date.now();
  await page.keyboard.press('Escape');
  await expect.poll(() => typedSince(t0)).toBe('\x1b');
  expect(await page.evaluate(() => document.fullscreenElement !== null)).toBe(true);

  // As when the user holds Escape or presses F11.
  await page.evaluate(() => document.exitFullscreen());
  await expect(workspace(page)).toHaveAttribute('data-full', 'page');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __kb: string[] }).__kb)).toEqual(['lock:Escape', 'unlock']);
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(0);
  await expectFills(page, f, 'after leaving browser fullscreen');

  await page.getByRole('button', { name: 'Exit full screen: shell on alpha' }).click();
  await fullScreen(page, RES.termA);
  await expect(workspace(page)).toHaveAttribute('data-full', 'browser');
  await page.getByRole('button', { name: 'Exit full screen: shell on alpha' }).click();
  await expect(workspace(page)).not.toHaveAttribute('data-full', /./);
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect.poll(async () => (await measure(page, f)).grid?.rows).toBe(before);
});

test('an app goes full screen in its own frame, isolation unchanged; leaving the workspace ends it', async ({ page }) => {
  await page.setViewportSize(SIZES.desktop);
  await signIn(page);
  await open(page, RES.a1);
  const frame = page.locator('iframe').first();
  const attrs = async () => ({ sandbox: await frame.getAttribute('sandbox'), allow: await frame.getAttribute('allow') });
  const before = await attrs();
  await fullScreen(page, RES.a1);
  await expect(workspace(page)).toHaveAttribute('data-full', /^(page|browser)$/);
  await expectFills(page, null, 'app full screen');
  expect(await attrs(), 'the frame keeps its sandbox and permissions').toEqual(before);
  await contentFrame(page, RES.a1);
  await page.screenshot({ path: `${SHOTS}/fullscreen-app-desktop-full.png` });
  // As when the user holds Escape: the pane stays full in the page.
  await page.evaluate(() => document.fullscreenElement && document.exitFullscreen());
  await expect(workspace(page)).toHaveAttribute('data-full', 'page');

  await page.evaluate(() => {
    history.back();
  });
  await expect(page.locator('header')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await go(page, '/workspaces');
  await expect(workspace(page)).not.toHaveAttribute('data-full', /./);
  await expect(paneHead(page, RES.a1)).toBeVisible();
});

test('a frame cannot put the dashboard in or out of full screen', async ({ page }) => {
  await page.setViewportSize(SIZES.desktop);
  await signIn(page);
  await open(page, RES.a1);
  const app = await contentFrame(page, RES.a1);
  const post = (msgs: unknown[]) =>
    app.evaluate((ms) => {
      for (const m of ms) top?.postMessage(m, '*');
    }, msgs);
  const tries = [
    { v: 1, t: 'fullscreen' },
    { v: 1, t: 'full', on: true },
    { v: 1, t: 'state', cid: 'x', s: 'open', full: true },
  ];
  await post(tries);
  await page.waitForTimeout(500);
  await expect(workspace(page)).not.toHaveAttribute('data-full', /./);
  await expect(paneHead(page, RES.a1)).toBeVisible();
  // An app may go fullscreen itself (allow="fullscreen"); Playwright's
  // evaluate counts as a user gesture.
  const own = await app.evaluate(() => document.documentElement.requestFullscreen().then(() => true, () => false));
  await page.waitForTimeout(300);
  await expect(workspace(page)).not.toHaveAttribute('data-full', /./);
  if (own) await page.evaluate(() => document.exitFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();

  // Chromium sends a press by what it last drew, and the app's full screen stays drawn for a moment
  // after the page says it ended: a press on the bar then went to the app. The pointer is sent the
  // same way, so once the name has it, a press reaches the name.
  const name = paneName(page, RES.a1);
  await expect
    .poll(async () => {
      await name.hover();
      return name.evaluate((b) => b.matches(':hover'));
    })
    .toBe(true);
  await fullScreen(page, RES.a1);
  await expect(workspace(page)).toHaveAttribute('data-full', /./);
  await post([{ v: 1, t: 'fullscreen', on: false }, { v: 1, t: 'exit' }]);
  await page.waitForTimeout(500);
  await expect(workspace(page)).toHaveAttribute('data-full', /./);
});
