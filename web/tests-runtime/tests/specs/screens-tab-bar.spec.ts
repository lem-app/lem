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

// Named states of the own-tab bar and the Workspace header, at phone,
// tablet and desktop widths, for design review before tests are written.
// Not a test: it waits only for what it needs to reach each state, and a
// state it cannot reach is still pictured as it stands (and said so). Skipped
// unless RT_SCREENS=1:
//
//   scripts/preview.sh                          # every state, one container, no lock
//   scripts/preview.sh -g guest                 # the states whose name matches
//   RT_SCREENS=1 scripts/runtime-e2e.sh --project=chromium screens-tab-bar
//
// Images: <state>-<width>[-more].png under results/screens/preview/, and a
// guest's whose mark: its tooltip (-1280-tip) and its panel (-390-mark)
// (scripts/preview.sh copies them to web/tests-runtime/preview-out/).
// RT_PREVIEW_WIDTHS (comma-separated) replaces the widths.

import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, U1, U2, open, setGlobalHooks, signIn, tab } from '../lib/rt.ts';
import { guestOf, live, shellAt, tabOf, tabRt } from '../lib/tab-shell.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 120_000 });

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,390,768,1280').split(',').map(Number);
const heightOf = (w: number) => (w < 640 ? 844 : w < 1024 ? 1024 : 800);
const LONG = {
  owner_name: 'Alexandria Montgomery-Featherstonehaugh',
  resource_label: 'production-database-maintenance-shell',
  account_name: 'Bartholomew Fitzgerald-Wolcott',
};

/** Waits for what a state needs; on a timeout the picture is still taken. */
async function soft(what: string, wait: () => Promise<unknown>): Promise<void> {
  try {
    await wait();
  } catch {
    console.log(`preview: ${what} not reached; pictured as it stands`);
  }
}

/** No focus ring left on a control a picture closed (More, the mark). */
const unfocus = (p: Page) => p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

/** The bar at each width: closed, then with More open where there is one. */
async function shootBar(p: Page, name: string, { more = true } = {}): Promise<void> {
  for (const width of WIDTHS) {
    await p.setViewportSize({ width, height: heightOf(width) });
    await p.waitForTimeout(250);
    await p.screenshot({ path: `${OUT}/${name}-${width}.png`, clip: { x: 0, y: 0, width, height: 300 } });
    if (!more) continue;
    const button = p.getByTestId('tab-more');
    if (!(await button.isVisible())) continue;
    await button.click();
    await soft(`${name}: More at ${width} px`, () => expect(p.getByTestId('tab-more-panel')).toBeVisible({ timeout: 3_000 }));
    await p.screenshot({ path: `${OUT}/${name}-${width}-more.png`, clip: { x: 0, y: 0, width, height: 300 } });
    await p.keyboard.press('Escape');
    await soft(`${name}: More closed at ${width} px`, () => expect(p.getByTestId('tab-more-panel')).toBeHidden({ timeout: 3_000 }));
    await unfocus(p);
  }
}

/** A guest's whose mark: its hover tooltip at 1280 px (-tip), and the panel
 * a press opens at 390 px (-mark), as a phone's tap does. */
async function shootMark(p: Page, name: string): Promise<void> {
  const mark = p.getByTestId('tab-shared-mark');
  await p.setViewportSize({ width: 1280, height: heightOf(1280) });
  await p.waitForTimeout(250);
  await mark.hover();
  await soft(`${name}: the tooltip at 1280 px`, () => expect(p.getByTestId('tab-shared-tip')).toBeVisible({ timeout: 3_000 }));
  await p.screenshot({ path: `${OUT}/${name}-1280-tip.png`, clip: { x: 0, y: 0, width: 1280, height: 200 } });
  await p.mouse.move(640, 600);
  await p.setViewportSize({ width: 390, height: heightOf(390) });
  await p.waitForTimeout(250);
  await mark.click();
  await soft(`${name}: the mark's panel at 390 px`, () => expect(p.getByTestId('tab-shared-panel')).toBeVisible({ timeout: 3_000 }));
  await p.screenshot({ path: `${OUT}/${name}-390-mark.png`, clip: { x: 0, y: 0, width: 390, height: 300 } });
  await p.keyboard.press('Escape');
  await unfocus(p);
}

/** The Workspace page's header and tab strip at each width. */
async function shootWorkspace(page: Page, name: string): Promise<void> {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: heightOf(width) });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/${name}-${width}.png`, clip: { x: 0, y: 0, width, height: 220 } });
  }
}

/** The tab's own connection request (POST /__lem/tab/connections on the t
 * host): held forever (connecting) or refused (failed). */
async function holdConnections(context: BrowserContext, how: 'hang' | 'fail'): Promise<void> {
  const t = await tabOf(RES.termA);
  await context.route(`${t}/__lem/tab/connections**`, (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    if (how === 'hang') return;
    return r.fulfill({
      status: 503,
      contentType: 'application/problem+json',
      body: JSON.stringify({ type: 'about:blank', title: 'The control plane is unavailable', status: 503, code: 'unavailable' }),
    });
  });
}

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await tabRt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

test('preview: bar, owner, a terminal', async ({ page, context }) => {
  // Where the time to a live bar goes, said once.
  const t0 = Date.now();
  const at = (what: string) => console.log(`preview: ${what} at ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await signIn(page);
  at('signed in');
  const p = await shellAt(context, RES.termA);
  at('past the confirm page');
  await soft('the open bar', () => live(p));
  at('the bar open');
  await shootBar(p, 'bar-owner');
  at('pictured');
});

test('preview: bar, owner, long names', async ({ page, context }) => {
  await tabRt('me-names', { resource_label: LONG.resource_label, account_name: LONG.account_name });
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await soft('the open bar', () => live(p));
  await shootBar(p, 'bar-owner-long');
});

for (const role of ['terminal.typist', 'terminal.viewer'] as const) {
  test(`preview: bar, guest, ${role}, long names`, async ({ page, context }) => {
    await guestOf(context, RES.termA, role);
    await tabRt('me-names', { role, ...LONG });
    await tabRt('presence', { attached_by: [{ user_id: U1, mode: 'control', name: 'Alexandria' }] });
    await signIn(page, 'u2');
    const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
    await soft('the open bar', () => live(p));
    const name = `bar-guest-${role.split('.')[1]}-long`;
    await shootBar(p, name);
    await shootMark(p, name);
  });
}

test("preview: interstitial, guest's app, long names", async ({ page, context }) => {
  await guestOf(context, RES.a1, 'app.user', 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S2');
  await tabRt('me-names', { role: 'app.user', ...LONG, resource_label: 'production-billing-dashboard' });
  await signIn(page, 'u2');
  const p = await shellAt(context, RES.a1, '/whoami?preview=1', U2);
  await soft('the interstitial', () => expect(p.getByTestId('tab-interstitial')).toBeVisible({ timeout: 30_000 }));
  await shootBar(p, 'interstitial-guest-long', { more: false });
});

test('preview: bar, owner, connecting', async ({ page, context }) => {
  await holdConnections(context, 'hang');
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await soft('the bar', () => expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 30_000 }));
  await p.waitForTimeout(500);
  await shootBar(p, 'bar-owner-connecting', { more: false });
});

test('preview: bar, owner, failed', async ({ page, context }) => {
  await holdConnections(context, 'fail');
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await soft('the bar, down', () => expect(p.getByTestId('tab-down')).toBeVisible({ timeout: 30_000 }));
  await shootBar(p, 'bar-owner-failed', { more: false });
});

test('preview: workspace header, open, connecting, failed', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await open(page, RES.a1);
  await page.waitForTimeout(500);
  await shootWorkspace(page, 'workspace-open');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route(`${D}/v1/connections`, () => {});
  await open(page, RES.termB, { expectOpen: false });
  await soft('a connecting tab', () => expect(tab(page, RES.termB)).toHaveAttribute('data-status', /loading|connecting/));
  await shootWorkspace(page, 'workspace-connecting');
  await page.unroute(`${D}/v1/connections`);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route(`${D}/v1/connections`, (r) =>
    r.fulfill({
      status: 503,
      contentType: 'application/problem+json',
      body: JSON.stringify({ type: 'about:blank', title: 'The control plane is unavailable', status: 503, code: 'unavailable' }),
    }),
  );
  await open(page, RES.a3, { expectOpen: false });
  await soft('a failed tab', () => expect(tab(page, RES.a3)).toHaveAttribute('data-status', 'failed', { timeout: 30_000 }));
  await shootWorkspace(page, 'workspace-failed');
});
