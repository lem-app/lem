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

// ADR-0003 §9.4 sign-out: O-15 (two tabs), O-15b (tab closed at 100 ms),
// O-16 (another user on the same profile).

import { expect, test } from '@playwright/test';
import { D, RES, SECURE, U2, contentFrame, open, plant, probe, signIn, storageOf } from '../lib/rt.ts';

const empty = { local: [], idb: [], caches: [], workers: [] };

test('O-15: sign out in T1 tears T2 down first, then A1 holds nothing', async ({ context, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (known, e2e/README.md)');
  const t1 = await context.newPage();
  await signIn(t1);
  await open(t1, RES.a1);
  await plant(await contentFrame(t1, RES.a1), 'o15');
  const t2 = await context.newPage();
  await t2.goto(D);
  await open(t2, RES.a1);
  const c2 = await contentFrame(t2, RES.a1);
  // T2 keeps writing while it can.
  await c2.evaluate(() => {
    setInterval(() => {
      localStorage.setItem('canary-loop', String(Date.now()));
      const r = indexedDB.open('canary-loop', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('s');
      r.onsuccess = () => r.result.close();
      void fetch('/login');
    }, 50);
  });
  await t1.getByRole('button', { name: 'Sign out' }).click();
  await expect(t2.getByRole('link', { name: 'Sign in' }), `${SECURE} T2 was not torn down`).toBeVisible({ timeout: 5000 });
  expect(t2.frames().filter((f) => f.url().includes('.u.lem.test')), `${SECURE} T2 kept its frames`).toEqual([]);
  await expect(t1.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  const p = await probe(context, RES.a1);
  await expect.poll(() => storageOf(p), { timeout: 5000, message: `${SECURE} A1 still holds data` }).toEqual(empty);
  expect(await t1.evaluate(() => [localStorage.getItem('lem.origins.v1'), localStorage.getItem('lem.signout-pending.v1')])).toEqual([null, null]);
});

test('O-15b: the tab closed 100 ms after Sign out: the session is revoked, and the next load finishes', async ({ context }) => {
  const t1 = await context.newPage();
  await signIn(t1);
  await open(t1, RES.a1);
  await plant(await contentFrame(t1, RES.a1), 'o15b');
  // What the tab sends, in order: the logout must come before any clearing.
  const order: string[] = [];
  t1.on('request', (r) => {
    if (r.url().endsWith('/auth/logout')) order.push('logout');
    else if (r.url().endsWith('/__bb/clear')) order.push('clear');
  });
  await t1.getByRole('button', { name: 'Sign out' }).click({ noWaitAfter: true });
  await t1.waitForTimeout(100);
  expect(order[0], `${SECURE} the first request after Sign out (${order.join(',')})`).toBe('logout');
  await t1.close();
  // The old cookie is refused: the logout went first, with keepalive.
  await expect.poll(async () => (await context.request.get(`${D}/v1/machines`)).status(), { message: SECURE }).toBe(401);
  // The next dashboard load finds the marker and finishes clearing.
  const t2 = await context.newPage();
  await t2.goto(D);
  await expect(t2.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect.poll(() => t2.evaluate(() => localStorage.getItem('lem.signout-pending.v1')), { timeout: 10_000 }).toBeNull();
  expect(await storageOf(await probe(context, RES.a1))).toEqual(empty);
});

test('O-16: a different user on the same profile: the first user apps are cleared before the inventory renders', async ({ context }) => {
  const p1 = await context.newPage();
  await signIn(p1);
  await open(p1, RES.a1);
  await plant(await contentFrame(p1, RES.a1), 'o16');
  await p1.close(); // no sign-out
  const p2 = await context.newPage();
  await signIn(p2, 'u2');
  await expect(p2.getByRole('list', { name: 'Machines' })).toContainText('gamma');
  expect((await storageOf(await probe(context, RES.a1))).local, SECURE).not.toContain('canary-o16');
  const left = await p2.evaluate(() => JSON.parse(localStorage.getItem('lem.origins.v1') ?? '[]') as { user_id: string }[]);
  expect(left.every((e) => e.user_id === U2)).toBe(true);
});
