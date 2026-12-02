// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// Full screen for terminals and apps (docs/adr/0003-implementation-notes.md
// §G): the pane fills the viewport with no dashboard chrome, the terminal
// refits and the shell is told; where the browser offers element fullscreen
// the workspace goes fullscreen too, with Escape locked to the page where
// the browser can (Chromium). Screenshots land in results/screens/.

import { expect, test, type Frame, type Page } from '@playwright/test';
import { RES, contentFrame, go, hostLog, open, resourceFrame, signIn } from '../lib/rt.ts';

const SHOTS = './results/screens';
const SIZES = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const;

const workspace = (page: Page) => page.getByRole('region', { name: 'Workspace' });

/** As on iPhone Safari: no element fullscreen, so full screen is the page's alone. */
async function noElementFullscreen(page: Page): Promise<void> {
  await page.addInitScript(() => Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false }));
}

/** The pane's frame against the viewport, and the terminal's grid in it. */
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
          const s = document.querySelector('.xterm-screen')?.getBoundingClientRect();
          const rows = document.querySelectorAll('.xterm-rows > div');
          const cell = rows[0]?.getBoundingClientRect().height ?? 0;
          return { vh: innerHeight, bottom: s?.bottom ?? -1, rows: rows.length, cell };
        });
  return { top, grid };
}

/** The frame covers the whole viewport, the page does not scroll, and the grid fills the frame. */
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
  await expect(f.locator('.xterm-rows')).toContainText('$');
  return f;
}

for (const [name, size] of Object.entries(SIZES)) {
  test(`full screen in the page (no element fullscreen, as on iPhone), ${name}: the terminal fills the viewport, refits, and comes back`, async ({ page }) => {
    await noElementFullscreen(page);
    await page.setViewportSize(size);
    const f = await openTerminal(page);
    await expect.poll(async () => (await measure(page, f)).grid?.rows ?? 0).toBeGreaterThan(0);
    const before = (await measure(page, f)).grid?.rows ?? 0;
    await page.screenshot({ path: `${SHOTS}/fullscreen-terminal-${name}-normal.png` });

    let t0 = Date.now();
    await page.getByRole('button', { name: 'Full screen: shell' }).click();
    await expect(workspace(page)).toHaveAttribute('data-full', 'page');
    await expect(page.locator('header')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Exit full screen: shell on alpha' })).toBeVisible();
    await expect(workspace(page).getByRole('status').first()).toHaveText(/full screen\. The exit button is at the top right\./);
    await expectFills(page, f, `full screen at ${name}`);
    const full = (await measure(page, f)).grid?.rows ?? 0;
    expect(full, 'more rows without the chrome').toBeGreaterThan(before);
    await expect.poll(() => lastResizeRows(t0), { message: 'the new size reached the shell' }).toBe(full);
    await page.screenshot({ path: `${SHOTS}/fullscreen-terminal-${name}-full.png` });

    // The keys went back to the terminal (no click), and Escape is the
    // shell's: it never leaves full screen in the page.
    t0 = Date.now();
    await page.keyboard.type('ls');
    await page.keyboard.press('Escape');
    await expect.poll(() => typedSince(t0)).toBe('ls\x1b');
    await expect(workspace(page)).toHaveAttribute('data-full', 'page');

    // Rotating the phone (or resizing the window) refits it in full screen too.
    t0 = Date.now();
    await page.setViewportSize({ width: size.height, height: size.width });
    await expectFills(page, f, `full screen at ${name}, rotated`);
    const rotated = (await measure(page, f)).grid?.rows ?? 0;
    await expect.poll(() => lastResizeRows(t0), { message: 'the rotated size reached the shell' }).toBe(rotated);
    await page.setViewportSize(size);

    t0 = Date.now();
    await page.getByRole('button', { name: 'Exit full screen: shell on alpha' }).click();
    await expect(workspace(page)).not.toHaveAttribute('data-full', /./);
    await expect(page.locator('header')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Full screen: shell' })).toBeVisible();
    await expect(workspace(page).getByRole('status').first()).toHaveText('Full screen ended.');
    await expect.poll(async () => (await measure(page, f)).grid?.rows).toBe(before);
    await expect.poll(() => lastResizeRows(t0), { message: 'the restored size reached the shell' }).toBe(before);
    t0 = Date.now();
    await page.keyboard.type('x');
    await expect.poll(() => typedSince(t0), { message: 'the keys are the terminal’s after exit too' }).toBe('x');
  });
}

test('browser fullscreen with Escape locked to the page (Chromium)', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Keyboard Lock is Chromium-only; element fullscreen in headless Firefox and WebKit is not measured here');
  // Records what the dashboard asks of Keyboard Lock.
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
  await page.getByRole('button', { name: 'Full screen: shell' }).click();
  await expect(workspace(page)).toHaveAttribute('data-full', 'browser');
  expect(await page.evaluate(() => document.fullscreenElement?.getAttribute('aria-label'))).toBe('Workspace');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __kb: string[] }).__kb)).toEqual(['lock:Escape']);
  // The frames are untouched: no fullscreen permission is needed for the
  // terminal, whose parent element is the fullscreen one.
  expect(await page.locator('iframe').getAttribute('allow')).toBe('clipboard-write');
  await expectFills(page, f, 'browser fullscreen');
  await expect.poll(() => lastResizeRows(t0)).toBe((await measure(page, f)).grid?.rows);
  await page.screenshot({ path: `${SHOTS}/fullscreen-terminal-desktop-browser.png` });

  // Escape reaches the shell. (Holding it to leave is the browser's own
  // UI, which input sent through the DevTools protocol does not reach.)
  t0 = Date.now();
  await page.keyboard.press('Escape');
  await expect.poll(() => typedSince(t0)).toBe('\x1b');
  expect(await page.evaluate(() => document.fullscreenElement !== null)).toBe(true);

  // The browser leaves fullscreen (Escape held, F11): Escape is unlocked,
  // and the pane stays full in the page.
  await page.evaluate(() => document.exitFullscreen());
  await expect(workspace(page)).toHaveAttribute('data-full', 'page');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __kb: string[] }).__kb)).toEqual(['lock:Escape', 'unlock']);
  await expect(page.locator('header')).toBeHidden();
  await expectFills(page, f, 'after leaving browser fullscreen');

  // In again, and out with the button: both end.
  await page.getByRole('button', { name: 'Exit full screen: shell on alpha' }).click();
  await page.getByRole('button', { name: 'Full screen: shell' }).click();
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
  await page.getByRole('button', { name: 'Full screen: app one' }).click();
  await expect(workspace(page)).toHaveAttribute('data-full', /^(page|browser)$/);
  await expectFills(page, null, 'app full screen');
  expect(await attrs(), 'the frame keeps its sandbox and permissions').toEqual(before);
  // The app is the same live document: full screen moved no frame.
  await contentFrame(page, RES.a1);
  await page.screenshot({ path: `${SHOTS}/fullscreen-app-desktop-full.png` });
  // The window cannot be resized in browser fullscreen: leave that layer
  // (the pane stays full in the page) to measure the phone width.
  await page.evaluate(() => document.fullscreenElement && document.exitFullscreen());
  await expect(workspace(page)).toHaveAttribute('data-full', 'page');
  await page.setViewportSize(SIZES.phone);
  await expectFills(page, null, 'app full screen, phone');
  await page.screenshot({ path: `${SHOTS}/fullscreen-app-phone-full.png` });
  await page.setViewportSize(SIZES.desktop);

  await page.evaluate(() => {
    history.back();
  });
  await expect(page.locator('header')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await go(page, '/workspace');
  await expect(workspace(page)).not.toHaveAttribute('data-full', /./);
  await expect(page.getByRole('button', { name: 'Full screen: app one' })).toBeVisible();
});

// No frame message starts or ends full screen (§G): a frame that posts
// what such a message might look like changes nothing.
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
  await expect(page.locator('header')).toBeVisible();
  // An app may go fullscreen itself (allow="fullscreen", ADR-0003 §4 and
  // §7): that is its own frame's, and is not the dashboard's full screen.
  // (Playwright's evaluate counts as a user gesture, so it succeeds.)
  const own = await app.evaluate(() => document.documentElement.requestFullscreen().then(() => true, () => false));
  await page.waitForTimeout(300);
  await expect(workspace(page)).not.toHaveAttribute('data-full', /./);
  if (own) await page.evaluate(() => document.exitFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();

  await page.getByRole('button', { name: 'Full screen: app one' }).click();
  await expect(workspace(page)).toHaveAttribute('data-full', /./);
  await post([{ v: 1, t: 'fullscreen', on: false }, { v: 1, t: 'exit' }]);
  await page.waitForTimeout(500);
  await expect(workspace(page)).toHaveAttribute('data-full', /./);
});
