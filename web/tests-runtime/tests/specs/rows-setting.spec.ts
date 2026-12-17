// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// "New terminal renderer", the dashboard's setting of this device: a terminal opened while it is
// on is drawn from the machine's frames (init rows: true); one opened while it is off, or with
// anything but the word the dashboard keeps, as before. Only a staging deployment has the setting.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, hostLog, open, resourceFrame, signIn } from '../lib/rt.ts';
import { ROWS_ON } from '../lib/screen.ts';

test.skip(ROWS_ON, 'the developers\' switch draws the rows whatever the setting says');

const KEY = 'lem.terminal.renderer.v1';

/** The dashboard's page says what a staging deployment's does, before the dashboard reads it. */
async function asStaging(page: Page) {
  await page.addInitScript((origin) => {
    if (location.origin !== origin) return;
    const seen = new MutationObserver(() => {
      const m = document.querySelector('meta[name="lem-staging"]');
      if (m === null) return;
      seen.disconnect();
      m.setAttribute('content', 'unknown unknown 2026-12-09T10:00:00Z');
    });
    seen.observe(document, { childList: true, subtree: true });
  }, D);
}

async function openWith(page: Page, value: string | null) {
  await signIn(page);
  await page.evaluate(([k, v]) => (v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v)), [KEY, value] as const);
  const t0 = Date.now();
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  const syn = (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === RES.termA.id);
  return { f, asked: syn.some((l) => l.frames !== undefined) };
}

test('the setting on: the terminal asks for frames and the rows draw it', async ({ page }) => {
  await asStaging(page);
  const { f, asked } = await openWith(page, 'rows');
  expect(asked, 'the SYN asked for no frames').toBe(true);
  await expect(f.locator('.lem-rows')).toHaveCount(1);
});

test('the setting off, or anything but its word: no frames asked for, xterm.js draws as before', async ({ page }) => {
  await asStaging(page);
  for (const v of [null, 'true']) {
    const { f, asked } = await openWith(page, v);
    expect(asked, `the SYN asked for frames with ${v}`).toBe(false);
    await expect(f.locator('.lem-rows')).toHaveCount(0);
    await page.reload();
  }
});

test('outside staging, what the browser has stored counts for nothing: xterm.js draws', async ({ page }) => {
  const { f, asked } = await openWith(page, 'rows');
  expect(asked, 'the SYN asked for frames').toBe(false);
  await expect(f.locator('.lem-rows')).toHaveCount(0);
});

test('screens: the setting on the settings page, on a phone and a desktop', async ({ page }) => {
  test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
  await asStaging(page);
  await signIn(page);
  for (const [name, width] of [['phone', 360], ['desktop', 1280]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(new URL('/settings', page.url()).toString());
    const sw = page.getByRole('switch', { name: 'New terminal renderer' });
    await sw.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `./results/screens/renderer-setting-${name}.png` });
    await sw.click();
    await expect(sw).toHaveAttribute('aria-checked', 'true');
    await page.screenshot({ path: `./results/screens/renderer-setting-${name}-on.png` });
    await sw.click();
  }
});
