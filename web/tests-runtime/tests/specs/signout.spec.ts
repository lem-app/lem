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
// O-16 (another user on the same profile); review 1 B2: a failed logout is
// retried and the old session ends revoked; a failed clear is retried
// without signing the next session out.

import { expect, test } from '../lib/fixtures.ts';
import { D, RES, SECURE, U1, U2, contentFrame, cpState, open, openFromMachine, originOf, plant, probe, setGlobalHooks, setHooks, signIn, storageOf } from '../lib/rt.ts';

const KEYS = ['lem.origins.v1', 'lem.logout-pending.v1', 'lem.clear-pending.v1'];

const empty = { local: [], idb: [], caches: [], workers: [] };

/** The kept workspaces (runtime/persist.ts) in D's localStorage. */
const keptWorkspaces = (p: import('@playwright/test').Page) =>
  p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lem.workspace.')));

test('O-15: sign out in T1 tears T2 down first, then A1 holds nothing', async ({ context, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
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
  expect(await t1.evaluate((k) => k.map((x) => localStorage.getItem(x)), KEYS)).toEqual([null, null, null]);
  expect(await keptWorkspaces(t1), `${SECURE} the workspace was left`).toEqual([]);
});

test('O-15b: the tab closed 100 ms after Sign out: the session is revoked, and the next load finishes', async ({ context }) => {
  const t1 = await context.newPage();
  await signIn(t1);
  await open(t1, RES.a1);
  await plant(await contentFrame(t1, RES.a1), 'o15b');
  // What the tab sends, in order: the logout must come before any clearing.
  const order: string[] = [];
  t1.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname === '/auth/logout') order.push('logout');
    else if (u.pathname === '/__bb/clear') order.push('clear');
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
  await expect.poll(() => t2.evaluate((k) => k.map((x) => localStorage.getItem(x)), KEYS), { timeout: 10_000 }).toEqual([null, null, null]);
  expect(await keptWorkspaces(t2), `${SECURE} the workspace was left`).toEqual([]);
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

test('a failed logout POST keeps its marker, is retried, and the old session ends revoked', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await setHooks(page, ['logout-503']);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  expect(await page.evaluate(() => localStorage.getItem('lem.logout-pending.v1')), `${SECURE} a failed logout was forgotten`).not.toBeNull();
  await expect(page.getByText('Signing out has not reached Lem yet')).toBeVisible();
  // The control plane recovers; the next load sends the logout again.
  await setHooks(page, []);
  const before = (await cpState()).logouts.length;
  await page.reload();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect.poll(async () => (await cpState()).logouts.length).toBeGreaterThan(before);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lem.logout-pending.v1'))).toBeNull();
  expect((await context.request.get(`${D}/v1/machines`)).status(), `${SECURE} the old session is still live`).toBe(401);
});

test('a failed clear stays pending; signing in again stays signed in, and the clear is retried', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'b2');
  await setGlobalHooks(['clear-refuse']);
  try {
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), { timeout: 10_000 }).not.toBeNull();
  } finally {
    await setGlobalHooks([]);
  }
  const logouts = (await cpState()).logouts.length;
  // As if the first retry's 30 s wait had passed.
  await page.evaluate(() => localStorage.removeItem('lem.clear-backoff.v1'));
  await page.goto(`${D}/auth/login?as=u1&return_to=%2F`);
  await expect(page.getByRole('button', { name: 'Sign out' }), `${SECURE} the new session was signed out`).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), { timeout: 15_000 }).toBeNull();
  await page.waitForTimeout(1000);
  await expect(page.getByRole('button', { name: 'Sign out' }), `${SECURE} the new session was signed out`).toBeVisible();
  expect((await cpState()).logouts.length, `${SECURE} a pending clear sent a logout`).toBe(logouts);
  expect((await context.request.get(`${D}/v1/machines`, { headers: { 'Lem-User': U1 } })).status()).toBe(200);
  const p = await probe(context, RES.a1);
  expect((await storageOf(p)).local, SECURE).not.toContain('canary-b2');
});

test('the clear frame obeys only D: another app cannot make it clear', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'clr');
  await open(page, RES.a2);
  const a2 = await contentFrame(page, RES.a2);
  const a1o = await originOf(RES.a1);
  // D frames A1's clear page, as sign-out does; A2's script finds it and asks it to clear.
  await page.evaluate((o) => {
    const f = document.createElement('iframe');
    f.name = 'rtclear';
    f.src = `${o}/__bb/clear`;
    document.body.appendChild(f);
  }, a1o);
  await expect.poll(() => page.frames().some((f) => f.url() === `${a1o}/__bb/clear`)).toBe(true);
  await page.waitForTimeout(1000);
  await a2.evaluate((o) => {
    const w = (window.top as Window & { rtclear?: Window }).rtclear;
    w?.postMessage({ v: 1, t: 'clear' }, o);
  }, a1o);
  await page.waitForTimeout(1500);
  const p = await probe(context, RES.a1);
  expect((await storageOf(p)).local, `${SECURE} another app made A1 clear`).toContain('canary-clr');
  // The same message from D does clear: the frame was listening.
  await page.evaluate((o) => (window as Window & { rtclear?: Window }).rtclear?.postMessage({ v: 1, t: 'clear' }, o), a1o);
  await expect.poll(async () => (await storageOf(p)).local, { timeout: 10_000 }).not.toContain('canary-clr');
});

test('a bookmarked sign-in while a logout is pending keeps the new session', async ({ page, context }) => {
  await signIn(page);
  await setHooks(page, ['logout-503']);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByText('Signing out has not reached Lem yet')).toBeVisible({ timeout: 10_000 });
  // Not through the Sign in button: straight to /auth/login, a new session.
  await page.goto(`${D}/auth/login?as=u1&return_to=%2F`);
  await expect(page.getByRole('button', { name: 'Sign out' }), `${SECURE} the pending logout ended the new session`).toBeVisible();
  await page.waitForTimeout(500);
  expect((await context.request.get(`${D}/v1/machines`, { headers: { 'Lem-User': U1 } })).status(), `${SECURE} the new session was revoked`).toBe(200);
  expect(await page.evaluate(() => localStorage.getItem('lem.logout-pending.v1'))).toBeNull();
});

test('a logout refused with a final 4xx is given up with a message, not a permanent sign-out', async ({ page }) => {
  await signIn(page);
  await setHooks(page, ['logout-404']);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('lem.logout-pending.v1')), { message: `${SECURE} the marker stays for good` })
    .toBeNull();
  await expect(page.getByText('Lem did not confirm the sign-out (HTTP 404')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign out' }), `${SECURE} the dashboard stays signed out`).toBeVisible();
});

test('an origin that cannot clear does not hold up the dashboard', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  await setGlobalHooks(['clear-refuse']);
  try {
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), { timeout: 15_000 }).not.toBeNull();
    // Due again now, and still failing.
    await page.evaluate(() => localStorage.removeItem('lem.clear-backoff.v1'));
    await page.goto(`${D}/auth/login?as=u1&return_to=%2F`);
    await expect(page.getByRole('button', { name: 'Sign out' }), `${SECURE} the dashboard waited on a clear`).toBeVisible({ timeout: 2500 });
  } finally {
    await setGlobalHooks([]);
  }
});

test('a clear that could not delete everything reports failure, and stays pending', async ({ page, context, browserName }) => {
  test.skip(
    browserName === 'webkit',
    'WebKit keeps a top-level page and a framed one of the same origin in separate IndexedDB partitions (measured): the probe cannot hold the frame database open',
  );
  await signIn(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'held');
  // Another page of A1 holds the database open: its deletion stays blocked.
  const p = await probe(context, RES.a1);
  await p.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const r = indexedDB.open('canary-held');
        r.onsuccess = () => {
          (window as unknown as { held: IDBDatabase }).held = r.result;
          resolve();
        };
      }),
  );
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(1000);
  expect((await storageOf(p)).idb, 'the deletion was blocked').toContain('canary-held');
  expect(await page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), `${SECURE} an origin not cleared was reported cleared`).not.toBeNull();
  const told = page.getByText('is still in this browser');
  await expect(told, `${SECURE} data was left behind and the user was not told`).toBeVisible();
  // Released, the signed-out page finishes it while it stays open: no reload.
  await p.evaluate(() => (window as unknown as { held: IDBDatabase }).held.close());
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), {
      timeout: 15_000,
      message: `${SECURE} the signed-out page did not finish clearing`,
    })
    .toBeNull();
  expect((await storageOf(p)).idb).not.toContain('canary-held');
  await expect(told).toBeHidden();
});

// Review signout-clear-1, S1: a signed-out tab's retries never run while any
// tab of the profile has frames (the same user may be using an origin again).
test('a signed-out page does not clear while another tab has frames open', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'gate');
  await setGlobalHooks(['clear-refuse']);
  const t3 = await context.newPage();
  try {
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByText('is still in this browser')).toBeVisible({ timeout: 15_000 });
    await signIn(t3);
    await open(t3, RES.a2);
  } finally {
    await setGlobalHooks([]);
  }
  // Clears would succeed now; none may start while T3 has frames. T1 (the
  // signed-out page, still open: a reload would now be T3's session) waits
  // at most 16 s between tries this early, plus a refused try's 5 s; this
  // window is 25 s, so at least one try falls inside it.
  test.setTimeout(150_000);
  const clears: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/__bb/clear') clears.push(r.url());
  });
  await page.waitForTimeout(25_000);
  expect(clears, `${SECURE} a signed-out tab cleared while another tab had frames`).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('lem.clear-pending.v1'))).not.toBeNull();
  await t3.close();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), {
      timeout: 45_000, // the next try may be 30 s away
      message: 'the signed-out page did not clear once the frames were gone',
    })
    .toBeNull();
  expect((await storageOf(await probe(context, RES.a1))).local).not.toContain('canary-gate');
});

// Review signout-clear-1, S4: another tab's sign-out leaves an origin pending
// after this signed-out page's own loop had stopped; it starts again.
test('a signed-out page picks up what another tab left pending, and clears it', async ({ page, context }) => {
  await page.goto(D);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  const told = page.getByText('is still in this browser');
  await expect(told).toBeHidden();
  const t3 = await context.newPage();
  await signIn(t3);
  await open(t3, RES.a1);
  await plant(await contentFrame(t3, RES.a1), 'kick');
  await setGlobalHooks(['clear-refuse']);
  try {
    await t3.getByRole('button', { name: 'Sign out' }).click();
    await expect.poll(() => t3.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), { timeout: 15_000 }).not.toBeNull();
    await expect(t3.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
    await t3.close();
    await expect(told, `${SECURE} data was left behind and this page did not say so`).toBeVisible();
  } finally {
    await setGlobalHooks([]);
  }
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), {
      timeout: 30_000,
      message: `${SECURE} this signed-out page said it keeps removing the data, and did not`,
    })
    .toBeNull();
  expect((await storageOf(await probe(context, RES.a1))).local).not.toContain('canary-kick');
  await expect(told).toBeHidden();
});

const KEYS_ALL = ['lem.origins.v1', 'lem.logout-pending.v1', 'lem.clear-pending.v1'];

// Review signout-clear-2, M1 (the reviewer's spec, made deterministic by the
// waiting state): an app open waiting for lem-frames when this tab signs out
// must give up. Recording, un-pending or framing it after sign-out moved the
// recorded origins to pending would leave its data behind, untold.
test('sign-out while an app open waits for lem-frames: the open gives up, the data stays pending and told', async ({ page, context }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await open(page, RES.a2);
  await plant(await contentFrame(page, RES.a2), 'race');
  await setGlobalHooks(['clear-refuse']);
  try {
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => localStorage.removeItem('lem.clear-backoff.v1'));
    // An empty workspace on the control plane, so that A2 is opened from its
    // machine page below, not restored as the tab it was (a restored tab
    // waits for lem-frames the same way, in Workspace.frame).
    expect((await page.request.post(`${D}/__rt/workspaces/reset`)).status()).toBe(204);
    await page.goto(`${D}/auth/login?as=u1&return_to=%2F`);
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
    // The load-time pass holds lem-frames on A2 (its refused clear takes 5 s):
    // the open waits, and says so.
    await openFromMachine(page, RES.a2);
    await expect(page.getByRole('status').filter({ hasText: 'Waiting for sign-out clean-up' })).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 30_000 });
    const keys = () => page.evaluate((k) => k.map((x) => localStorage.getItem(x)), KEYS_ALL);
    await expect.poll(async () => (await keys())[1], { message: 'the logout went through' }).toBeNull();
    // The sign-out's lock wait (3 s) can end before the load-time pass (5 s)
    // does: the waiting open resumes only then. Settled once lem-frames is
    // neither held nor wanted by anyone.
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const q = await navigator.locks.query();
            return [...(q.held ?? []), ...(q.pending ?? [])].filter((l) => l.name === 'lem-frames').length;
          }),
        { timeout: 15_000, message: 'lem-frames never settled' },
      )
      .toBe(0);
    expect((await keys())[0], `${SECURE} an origin was recorded after sign-out moved them to pending`).toBeNull();
    const held = await storageOf(await probe(context, RES.a2));
    expect(held.local, 'precondition: the refused clear left A2 data').toContain('canary-race');
    expect((await keys())[2], `${SECURE} A2 holds data and nothing is pending`).not.toBeNull();
    await expect(page.getByText('is still in this browser'), `${SECURE} A2 holds data and the user was not told`).toBeVisible();
  } finally {
    await setGlobalHooks([]);
  }
});

// Review signout-clear-2, S1: the sign-out waits for every tab to drop its
// frames. T2's main thread is busy for 2 s as T1 signs out, so T2 tears down
// late; a sign-out that did not wait would find T2 still framing A1.
test('sign-out waits for a busy tab to tear down, then the app origin holds nothing', async ({ context, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  const t1 = await context.newPage();
  await signIn(t1);
  await open(t1, RES.a1);
  await plant(await contentFrame(t1, RES.a1), 'slow');
  const t2 = await context.newPage();
  await t2.goto(D);
  await open(t2, RES.a1);
  void t2.evaluate(() => {
    const end = Date.now() + 2000;
    while (Date.now() < end);
  });
  await t1.getByRole('button', { name: 'Sign out' }).click();
  await expect(t1.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
  // Read as T1 first shows it is signed out, before any retry (1 s later):
  // the sign-out's own clear did it.
  expect(
    await t1.evaluate((k) => k.map((x) => localStorage.getItem(x)), KEYS_ALL),
    `${SECURE} the sign-out's own clear left the app origin pending`,
  ).toEqual([null, null, null]);
  const p = await probe(context, RES.a1);
  await expect.poll(() => storageOf(p), { timeout: 5000, message: `${SECURE} A1 still holds data` }).toEqual(empty);
  await expect(t2.getByRole('link', { name: 'Sign in' }), `${SECURE} T2 was not torn down`).toBeVisible();
});
