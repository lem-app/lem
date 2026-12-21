// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Lem's tab shell, served on t<core> hosts by the fake CP's own-tab module
// (fakecp/tabs.mjs) with the tab API, while the global hooks "own-tab" and
// "lem-shell" are on.

import { expect, test } from '@playwright/test';
import { RES, setGlobalHooks, signIn } from '../lib/rt.ts';
import { live, shellAt, tabOf, tabRt as rt } from '../lib/tab-shell.ts';
import { seedPins } from '../lib/pins.ts';

// The dashboard opens the owner's tab only for a machine this browser linked: the context holds
// the pins the link would have stored.
test.beforeEach(async ({ context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
  await seedPins(context);
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

test('Add to Home Screen gives Lem’s icon from the t host itself, named Lem, then the resource’s name; never a standalone app', async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  const t = await tabOf(RES.a1);
  await live(p);
  const href = await p.locator('link[rel="apple-touch-icon"]').getAttribute('href');
  expect(href).toMatch(/^\/__lem\/tab\/assets\/apple-touch-icon-[\w-]+\.png$/);
  const icon = new URL(href ?? '', p.url());
  expect(icon.origin, "the home-screen icon is not the t host's own").toBe(t);
  const r = await p.request.get(icon.href);
  expect(r.status()).toBe(200);
  expect(r.headers()['content-type']).toBe('image/png');
  expect(r.headers()['set-cookie'], 'the icon set a cookie').toBeUndefined();
  await expect(p.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute('content', 'app one');
  await expect(p.locator('meta[name="apple-mobile-web-app-capable"], link[rel="manifest"]'), 'a home-screen launch would hide the address bar').toHaveCount(0);
});
