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

// ADR-0003 O-13: hostile terminal output, and pasted escapes.

import { expect, test, type Frame, type Page } from '@playwright/test';
import { RES, SECURE, hostLog, open, resourceFrame, signIn } from '../lib/rt.ts';

async function hostile(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await f.locator('.xterm').click();
  await page.keyboard.type('hostile\r');
  await expect(f.locator('.xterm-rows')).toContainText('hostile done');
  return f;
}

test('O-13: javascript: and data: links do nothing; an https link opens without an opener', async ({ page, context }) => {
  const f = await hostile(page);
  // Records what the frame asks to open: the browser would also refuse a
  // javascript: or data: window, so the frame's own filter is checked here.
  await f.evaluate(() => {
    const w = window as unknown as { __opened: string[] };
    w.__opened = [];
    const orig = window.open.bind(window);
    window.open = (u?: string | URL, target?: string, features?: string) => {
      w.__opened.push(String(u));
      return orig(u, target, features);
    };
  });
  for (const text of ['js-link', 'data-link']) {
    const opened = context.waitForEvent('page', { timeout: 2000 }).then(() => true, () => false);
    await f.locator('.xterm-rows span', { hasText: text }).first().hover();
    await f.locator('.xterm-rows span', { hasText: text }).first().click();
    expect(await opened, `${SECURE} ${text} opened a window`).toBe(false);
  }
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  expect(await f.evaluate(() => (window as unknown as { __opened: string[] }).__opened), `${SECURE} the frame opened a non-http link`).toEqual([]);
  const popup = context.waitForEvent('page');
  await f.locator('.xterm-rows span', { hasText: 'https-link' }).first().hover();
  await f.locator('.xterm-rows span', { hasText: 'https-link' }).first().click();
  const p = await popup;
  await p.waitForLoadState();
  expect(p.url()).toBe('https://evil.test/landing');
  expect(await p.evaluate(() => window.opener), SECURE).toBeNull();
});

test('O-13: no title reports reach the shell, and the dashboard title is its own', async ({ page }) => {
  const t0 = Date.now() - 10_000;
  await hostile(page);
  await page.waitForTimeout(1000);
  const typed = (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
  expect(typed, `${SECURE} a title report was typed into the shell`).not.toContain('title-from-host');
  expect(await page.title()).toBe('Lem');
});

test('pasted text loses its escapes, inside the bracket the shell asked for', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'Firefox ignores clipboardData on a synthetic paste event');
  const f = await hostile(page);
  const t0 = Date.now();
  await f.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'safe\x1b[201~rm -rf ~\r');
    const ta = document.querySelector('.xterm-helper-textarea');
    ta?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(1000);
  const typed = (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
  expect(typed, `${SECURE} an escape survived the paste`).toBe('\x1b[200~safe[201~rm -rf ~\r\x1b[201~');
});
