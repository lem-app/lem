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

// The workspace's layouts (docs/design/dashboard-workspace.md §4): a layout
// is only where each frame is placed in one grid, never a move in the DOM,
// which would reload the frame and drop its connection.

import type { Frame } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, contentFrame, cpState, hostLog, open, resourceFrame, setLayout, signIn, tab, workspace } from '../lib/rt.ts';

/** Marks a document: a reload or a new frame loses the mark. */
const mark = (f: Frame) => f.evaluate(() => ((window as unknown as { __kept?: string }).__kept = 'kept'));
const marked = (f: Frame) => f.evaluate(() => (window as unknown as { __kept?: string }).__kept ?? 'lost').catch(() => 'gone');

test('single, split, stack, single: no frame reloads, no connection is made again, the terminal still answers', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await open(page, RES.termA);
  await open(page, RES.a1);
  const frames = { term: await resourceFrame(page, RES.termA), conn: await resourceFrame(page, RES.a1), app: await contentFrame(page, RES.a1) };
  for (const f of Object.values(frames)) await mark(f);
  const made = async () => (await cpState()).connections.filter((c) => c.resource === RES.termA.id || c.resource === RES.a1.id).length;
  const before = await made();
  const wb = workspace(page);

  await setLayout(page, 'split');
  // Both shown: the terminal goes to the right pane, the app stays left.
  await wb.getByRole('button', { name: /^Right pane/ }).click();
  await tab(page, RES.termA).getByRole('button').first().click();
  await expect(wb.getByTestId(`slot-${RES.termA.id}`)).toBeVisible();
  await expect(wb.getByTestId(`slot-${RES.a1.id}`)).toBeVisible();
  for (const layout of ['stack', 'single', 'split', 'single'] as const) {
    await setLayout(page, layout);
    await page.waitForTimeout(500);
    for (const [name, f] of Object.entries(frames)) expect(await marked(f), `${name} frame after ${layout}`).toBe('kept');
    expect(await made(), `connections made after ${layout}`).toBe(before);
    for (const r of [RES.termA, RES.a1]) await expect(tab(page, r)).toHaveAttribute('data-status', 'open');
  }
  // The terminal's own connection still carries keys.
  await tab(page, RES.termA).getByRole('button').first().click();
  const t0 = Date.now();
  await activateFrame(page, frames.term);
  await frames.term.locator('.xterm').click();
  await page.keyboard.type('echo kept\r');
  await expect(frames.term.locator('.lem-test-rows')).toContainText('echo kept');
  const typed = (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
  expect(typed).toContain('echo kept\r');
  expect(await made()).toBe(before);
});
