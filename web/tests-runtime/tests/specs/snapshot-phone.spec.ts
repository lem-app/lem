// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A phone on a snapshot stream (snapshot.spec.ts): a drag scrolls xterm's own scrollback, and
// no screen is tmux's, so nothing is asked of the engine.

import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, hostLog, open, resourceFrame, signIn } from '../lib/rt.ts';
import { Finger, grid } from '../lib/touch.ts';

const T = RES.termA;

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  deviceScaleFactor: 3,
  // Firefox has no isMobile; hasTouch alone gives it touch events.
  isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
});

async function host(q: string): Promise<void> {
  const r = await fetch(`${HOST_API}/snapshot?${q}`);
  expect(r.status, `/snapshot?${q}`).toBe(200);
}

test.beforeEach(async () => {
  await host('do=on');
});
test.afterEach(async () => {
  await host('do=off');
});

test('a drag scrolls the snapshot\'s scrollback; over a full-screen program it asks the engine nothing: no scroll, no history request, no keys', async ({ page, browserName }) => {
  const t0 = Date.now();
  await signIn(page);
  await open(page, T);
  const f = await resourceFrame(page, T);
  const rows = f.locator('.lem-test-rows');
  await expect(rows).toContainText('live after the snapshot');
  const finger = await Finger.on(page, f, browserName);
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  await finger.drag({ x, y: g.top + 2.5 * ch }, { x, y: g.top + 18 * ch }, { steps: 20 });
  await expect(rows).not.toContainText('live after the snapshot');
  await expect(rows).toContainText(`snap-${600 - g.rows} of 600`);
  await expect(f.locator('.lem-history')).toBeHidden();

  await host('do=fresh&lines=100&alt=1');
  // Scrolled up, a fresh snapshot waits for the bottom: the place read stays.
  await page.waitForTimeout(500);
  await expect(rows).toContainText(`snap-${600 - g.rows} of 600`);
  await expect(rows).not.toContainText('fresh full screen');
  await f.evaluate(() => (window as unknown as { __lemT: { term: { scrollToBottom(): void } } }).__lemT.term.scrollToBottom());
  await expect(rows).toContainText('fresh full screen');
  await finger.drag({ x, y: g.top + 2.5 * ch }, { x, y: g.top + 18 * ch }, { steps: 20 });
  await page.waitForTimeout(500);
  await expect(f.locator('.lem-history')).toBeHidden();
  await expect(f.locator('.lem-note'), 'a note about scrolling on an old engine').toBeHidden();
  const mine = async (kind: 'scroll' | 'history' | 'stdin') => (await hostLog(kind)).filter((l) => l.at >= t0 && l.terminal === T.id);
  expect(await mine('scroll'), 'tag 5 was sent').toEqual([]);
  expect(await mine('history'), 'tag 6 was sent').toEqual([]);
  expect(await mine('stdin'), 'the drag typed into the program').toEqual([]);
});
