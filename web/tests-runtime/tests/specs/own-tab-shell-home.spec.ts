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
// Add to Home Screen: the t host's own icon and name.

import { expect, test } from '@playwright/test';
import { RES, SECURE, setGlobalHooks, signIn } from '../lib/rt.ts';
import { live, shellAt, tabOf, tabRt as rt } from '../lib/tab-shell.ts';

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

test('TS-19: Add to Home Screen gives Lem’s icon from the t host itself, named Lem, then the resource’s name; never a standalone app', async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  const t = await tabOf(RES.a1);
  await live(p);
  const href = await p.locator('link[rel="apple-touch-icon"]').getAttribute('href');
  expect(href).toMatch(/^\/__lem\/tab\/assets\/apple-touch-icon-[\w-]+\.png$/);
  const icon = new URL(href ?? '', p.url());
  expect(icon.origin, `${SECURE} the home-screen icon is not the t host's own`).toBe(t);
  const r = await p.request.get(icon.href);
  expect(r.status()).toBe(200);
  expect(r.headers()['content-type']).toBe('image/png');
  expect(r.headers()['set-cookie'], `${SECURE} the icon set a cookie`).toBeUndefined();
  await expect(p.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute('content', 'app one');
  await expect(p.locator('meta[name="apple-mobile-web-app-capable"], link[rel="manifest"]'), `${SECURE} a home-screen launch would hide the address bar`).toHaveCount(0);
});
