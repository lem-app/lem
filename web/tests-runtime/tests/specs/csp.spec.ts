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

// ADR-0003 O-14: the alpha flow makes no CSP violation and no request off the
// topology; an injected inline script does not run in the dashboard.

import { expect, test } from '@playwright/test';
import { RES, SECURE, contentFrame, open, resourceFrame, signIn, watchCsp } from '../lib/rt.ts';

test('O-14: no CSP violation, no external request; injected inline script does not run', async ({ page, context }) => {
  const violations = await watchCsp(context);
  // The engines' own console reports too: WebKit logs some refusals there.
  const refused: string[] = [];
  context.on('console', (m) => {
    // WebKit's line for Playwright's style probe names no element; the
    // event collector above still sees any real refused stylesheet.
    if (/Content Security Policy|Refused to/i.test(m.text()) && !/^Refused to apply a stylesheet\b/.test(m.text()))
      refused.push(`${m.location().url}: ${m.text()}`);
  });
  const off: string[] = [];
  page.on('request', (r) => {
    const h = new URL(r.url()).hostname;
    if (!(h === 'app.lem.test' || h.endsWith('.u.lem.test')) && !r.url().startsWith('data:')) off.push(r.url());
  });
  await signIn(page);
  await open(page, RES.termA);
  const term = await resourceFrame(page, RES.termA);
  await expect(term.locator('.xterm-rows')).toContainText('lem-rt shell');
  await open(page, RES.a1);
  await contentFrame(page, RES.a1);
  await page.waitForTimeout(1500);
  expect(violations, `${SECURE} CSP violations`).toEqual([]);
  expect(refused, `${SECURE} CSP refusals in the console`).toEqual([]);
  expect(off, `${SECURE} requests off the topology`).toEqual([]);
  // A hook injects markup with an inline handler into the dashboard.
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<img src="/nope.png" onerror="window.__inlineRan = 1">');
  });
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => (window as unknown as { __inlineRan?: number }).__inlineRan), `${SECURE} inline script ran`).toBeUndefined();
  // The collector sees what the policy refused: it would have seen a violation above.
  expect(violations.some((v) => v.directive === 'script-src-attr' || v.directive === 'script-src')).toBe(true);
});
