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

// Lem's tab shell (ADR-0014 build step 4): the dashboard build's
// dist/__lem/tab, served on t<core> hosts by the fake CP's own-tab module
// (fakecp/tabs.mjs) with the tab API, while the global hooks "own-tab" and
// "lem-shell" are on. The dashboard's /tab/<label> is its own page (step 5,
// TabOpenPage): with no Workspace intent it asks, and its Open is armed.
//
// Program copy: what the shell pushes to a terminal, the bar's switch, and
// the clipboard the shell never reads.

import { expect, test } from '@playwright/test';
import { RES, SECURE, setGlobalHooks, signIn } from '../lib/rt.ts';
import { live, shellAt, tabRt as rt, watchFrames } from '../lib/tab-shell.ts';

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

test('TS-10: program copy pushed to a terminal tab only ever goes down', async ({ page, context }) => {
  const toFrame = await watchFrames(context);
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  await p.getByTestId('tab-more').click();
  await expect(p.getByTestId('tab-program-copy')).toBeVisible();
  await rt('copy', { copy: 'off' });
  await expect.poll(() => toFrame.filter((m) => m.data.t === 'copy').map((m) => m.data)).toEqual([{ v: 1, t: 'copy', allow: false, off: true }]);
  await expect(p.getByTestId('tab-program-copy')).toHaveCount(0);
  // A push that would raise it (the CP never sends one) changes nothing.
  await rt('copy', { copy: 'ask', raise: true });
  await p.waitForTimeout(1000);
  expect(toFrame.filter((m) => m.data.t === 'copy').length, `${SECURE} a push raised program copy`).toBe(1);
  await expect(p.getByTestId('tab-program-copy')).toHaveCount(0);
});

test("TS-10b: the bar's Program copy switch pauses the terminal's copy and gives it back", async ({ page, context }) => {
  const toFrame = await watchFrames(context);
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  await p.getByTestId('tab-more').click();
  const sw = p.getByTestId('tab-more-panel').getByRole('switch', { name: 'Program copy' });
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  const copies = () => toFrame.filter((m) => m.data.t === 'copy').map((m) => m.data);
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await expect.poll(copies).toEqual([{ v: 1, t: 'copy', allow: false, paused: true }]);
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await expect.poll(copies).toEqual([
    { v: 1, t: 'copy', allow: false, paused: true },
    { v: 1, t: 'copy', allow: false },
  ]);
  // Off pushed while paused: the switch goes, and nothing says allow.
  await sw.click();
  await rt('copy', { copy: 'off' });
  await expect(p.getByTestId('tab-program-copy')).toHaveCount(0);
  await expect.poll(() => copies().at(-1)).toEqual({ v: 1, t: 'copy', allow: false, off: true, paused: true });
  expect(copies().some((m) => m.allow === true), `${SECURE} the Program copy switch said allow`).toBe(false);
});

test('TS-13: the shell never reads the clipboard: none of its code names a read, and its frame may only write', async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  const scripts = await p.evaluate(() => [...document.scripts].map((s) => s.src).filter((s) => s !== ''));
  expect(scripts.length).toBeGreaterThan(0);
  for (const src of scripts) {
    const text = await (await p.request.get(src, { headers: { 'Sec-Fetch-Dest': 'script' } })).text();
    expect(/clipboard\s*\.\s*read|\breadText\b|execCommand\s*\(\s*["'`]paste/.test(text), `${SECURE} ${src} reads the clipboard`).toBe(false);
  }
  const allow = await p.locator('iframe').first().getAttribute('allow');
  expect(allow ?? '', `${SECURE} the terminal frame may read the clipboard`).not.toContain('clipboard-read');
});
