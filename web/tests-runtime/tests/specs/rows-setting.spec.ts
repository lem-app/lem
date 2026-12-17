// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// "New terminal renderer", the dashboard's setting of this device: a terminal opened while it is
// on is drawn from the machine's frames (init rows: true); one opened while it is off, or with
// anything but the word the dashboard keeps, as before.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, hostLog, open, resourceFrame, signIn } from '../lib/rt.ts';
import { ROWS_ON } from '../lib/screen.ts';

test.skip(ROWS_ON, 'the developers\' switch draws the rows whatever the setting says');

const KEY = 'lem.terminal.renderer.v1';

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
  const { f, asked } = await openWith(page, 'rows');
  expect(asked, 'the SYN asked for no frames').toBe(true);
  await expect(f.locator('.lem-rows')).toHaveCount(1);
});

test('the setting off, or anything but its word: no frames asked for, xterm.js draws as before', async ({ page }) => {
  for (const v of [null, 'true']) {
    const { f, asked } = await openWith(page, v);
    expect(asked, `the SYN asked for frames with ${v}`).toBe(false);
    await expect(f.locator('.lem-rows')).toHaveCount(0);
    await page.reload();
  }
});
