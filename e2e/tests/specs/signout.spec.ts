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

// Sign-out against the real control plane and engines (ADR-0002 §10,
// ADR-0003 §9.4): the live terminal is closed by the host within seconds,
// O-15 (two tabs), O-15b (tab closed at 100 ms), O-16 (another user on the
// same profile), and the clear frame obeying only D.

import { test, expect, SECURE } from '../lib/fixtures.ts';
import {
  D, SUFFIX, asPage, contentFrame, createTerminal, log, machineId, me, open, originOf, plant, probe, connectApp, resourceFrame, signIn,
  expectProbeSees, holdSignaling, permitRequests, probeOrigin, storageOf, tab, typeIn,
} from '../lib/lem.ts';

const KEYS = ['lem.origins.v1', 'lem.logout-pending.v1', 'lem.clear-pending.v1'];
const empty = { local: [], idb: [], caches: [], workers: [] };

test('sign-out: the live terminal is closed by its host within seconds, and the session is dead', async ({ page }) => {
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'b'));
  await open(page, t);
  await typeIn(page, await resourceFrame(page, t), 'echo before-signout\r', 'before-signout');
  const before = log('b-engine.log').length;
  const start = Date.now();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in with Test IdP' })).toBeVisible({ timeout: 10_000 });
  // The terminal's attachment on the host ended (the probe suite shows the
  // host closing on policy.revoke with no browser teardown at all).
  await expect.poll(() => log('b-engine.log').slice(before), { timeout: 10_000, message: `${SECURE} the attachment outlived sign-out` }).toMatch(
    /Shell exited/,
  );
  expect(page.frames().filter((f) => f.url().includes(`.${SUFFIX}/`)), SECURE).toEqual([]);
  console.log(`host closed the connection within ${Date.now() - start} ms of sign-out`);
  expect((await page.request.get(`${D}/v1/machines`)).status(), SECURE).toBe(401);
});

// D-1: a signaling blip keeps the terminal (the host keeps it until its
// lease lapses). The session then ends elsewhere, not by this page's own
// Sign out (which closes every frame at once, above): the CP has forgotten
// the connection with its socket, so neither it nor the host is told, and
// the dashboard's own check of the CP must end it, within one check
// interval (at most 8 s, +20 %). Nothing reconnects.
test('a signaling blip, then the session ends elsewhere: the kept terminal ends within seconds, and nothing reconnects', async ({ page }) => {
  const sig = await holdSignaling(page);
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'a'));
  await open(page, t);
  const f = await resourceFrame(page, t);
  await typeIn(page, f, 'echo before-blip\r', 'before-blip');
  const permits = permitRequests(page);
  sig.drop();
  await typeIn(page, f, 'echo in-blip\r', 'in-blip');
  expect(permits, 'precondition: the blip alone reconnects nothing while signaling is held').toEqual([]);
  const before = log('a-engine.log').length;
  const start = Date.now();
  expect(await page.evaluate(async () => (await fetch('/auth/logout', { method: 'POST' })).status)).toBe(204);
  await expect(tab(page, t), `${SECURE} the terminal outlived the session`).not.toHaveAttribute('data-status', 'open', { timeout: 20_000 });
  await expect.poll(() => log('a-engine.log').slice(before), { timeout: 20_000, message: `${SECURE} the host kept the attachment` }).toMatch(
    /Shell exited/,
  );
  console.log(`the kept terminal ended ${Date.now() - start} ms after the session did`);
  sig.release();
  expect(permits, `${SECURE} a permit was asked for after the session ended`).toEqual([]);
  expect((await page.request.get(`${D}/v1/machines`)).status(), SECURE).toBe(401);
});

type Page = import('@playwright/test').Page;
type Frame = import('@playwright/test').Frame;
const keysOf = (p: Page) => p.evaluate((k) => k.map((x) => localStorage.getItem(x)), KEYS);
/** The kept workspaces (web/dashboard runtime/persist.ts) in D's localStorage. */
const keptWorkspaces = (p: Page) => p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lem.workspace.')));
const isEmpty = (s: object) => JSON.stringify(s) === JSON.stringify(empty);

/** T1 signed in with the app open and planted; T2 a second tab with it open. */
async function twoTabs(context: import('@playwright/test').BrowserContext, tag: string) {
  const t1 = await context.newPage();
  await signIn(t1);
  const app = await connectApp(t1, await machineId(t1, 'a'));
  await remember(t1, app);
  await open(t1, app);
  await plant(await contentFrame(t1, app), tag);
  const seer = await probe(context, t1, app);
  await expectProbeSees(seer, tag);
  await seer.page().close();
  const t2 = await context.newPage();
  await t2.goto(D);
  await open(t2, app);
  return { t1, t2, app, c2: await contentFrame(t2, app) };
}

async function signOutTearsDown(t1: Page, t2: Page): Promise<void> {
  await t1.getByRole('button', { name: 'Sign out' }).click();
  await expect(t2.getByRole('link', { name: 'Sign in with Test IdP' }), `${SECURE} T2 was not torn down`).toBeVisible({ timeout: 5000 });
  expect(t2.frames().filter((f) => f.url().includes(`.${SUFFIX}/`)), `${SECURE} T2 kept its frames`).toEqual([]);
  await expect(t1.getByRole('link', { name: 'Sign in with Test IdP' })).toBeVisible({ timeout: 10_000 });
}

/** The strict property: the sign-out's own clear cleared the origin (as T1
 * shows it is signed out, before any retry, which waits 1 s, nothing is
 * pending), and within 5 s, with T2 still open, the origin holds nothing. */
async function expectClearedAtSignOut(t1: Page, t2: Page, p: Frame): Promise<void> {
  expect(await keysOf(t1), `${SECURE} the sign-out's own clear left the app origin pending`).toEqual([null, null, null]);
  expect(await keptWorkspaces(t1), `${SECURE} the sign-out left the workspace`).toEqual([]);
  await expect.poll(() => storageOf(p), { timeout: 5000, message: `${SECURE} the app origin still holds data` }).toEqual(empty);
  expect(t2.isClosed()).toBe(false);
}

test('O-15: sign out in T1 tears T2 down first, then the app origin holds nothing', async ({ context }) => {
  const { t1, t2, app, c2 } = await twoTabs(context, 'o15');
  // T2's app keeps writing to every store through what it opened before
  // sign-out: a held IndexedDB connection, a cache, localStorage. Nothing is
  // being opened at teardown, so tearing T2 down first must be enough, on
  // every engine.
  await c2.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open('canary-loop', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('s');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    db.onversionchange = null; // hostile: never closes on request
    const cache = await caches.open('canary-loop');
    setInterval(() => {
      localStorage.setItem('canary-loop', String(Date.now()));
      db.transaction('s', 'readwrite').objectStore('s').put(Date.now(), 'k');
      void cache.put('/canary-loop', new Response(String(Date.now())));
      void fetch('/login');
    }, 50);
  });
  const seer = await probeSignedOut(context, app);
  expect((await storageOf(seer)).idb, 'precondition: the probe sees the held database').toContain('canary-loop');
  await seer.page().close();
  await signOutTearsDown(t1, t2);
  await expectClearedAtSignOut(t1, t2, await probeSignedOut(context, app));
});

// On Firefox (Playwright's build, measured), a frame removed while its
// indexedDB.open is in flight leaves a connection that blocks deleting that
// database until the frame's tab is closed; a reload does not free it, and
// the clear page cannot (ADR-0003 §9.4). There, and only there, the origin
// may stay pending: the user must be told, and once T2 is closed the
// signed-out page must finish without a reload. Chromium and WebKit: strict.
test('O-15c: an app with IndexedDB opens in flight at sign-out', async ({ context, browserName }) => {
  const { t1, t2, app, c2 } = await twoTabs(context, 'o15c');
  await c2.evaluate(() => {
    const again = () => {
      const r = indexedDB.open('canary-loop', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('s');
      r.onsuccess = () => {
        r.result.close();
        again();
      };
    };
    for (let i = 0; i < 8; i++) again();
    setInterval(() => localStorage.setItem('canary-loop', String(Date.now())), 50);
  });
  await signOutTearsDown(t1, t2);
  const p = await probeSignedOut(context, app);
  if (browserName !== 'firefox') {
    await expectClearedAtSignOut(t1, t2, p);
    return;
  }
  const told = t1.getByText('is still in this browser');
  // Keys first: D deletes the data before it takes the origin off the list,
  // so a later sample that still sees data cannot belong to a clear that
  // has already reported.
  const sample = async () => {
    const keys = await keysOf(t1);
    return { keys, held: await storageOf(p) };
  };
  let closedAt = 0;
  const started = Date.now();
  for (;;) {
    const s = await sample();
    if (isEmpty(s.held)) {
      if (s.keys[0] === null && s.keys[2] === null) break;
    } else {
      expect(s.keys[2], `${SECURE} the app origin holds ${JSON.stringify(s.held)} and nothing is pending`).not.toBeNull();
      if (!(await told.isVisible())) {
        // Hidden because the clear has just finished? Then the data is gone now.
        const again = await sample();
        if (!isEmpty(again.held)) {
          expect(again.keys[2], `${SECURE} the app origin holds ${JSON.stringify(again.held)} and nothing is pending`).not.toBeNull();
          await expect(told, `${SECURE} data was left behind and the user was not told`).toBeVisible({ timeout: 2000 });
        }
      }
      if (closedAt === 0) {
        console.log(`O-15c on Firefox: left at sign-out, the user told: ${JSON.stringify(s.held)}`);
        await t2.close();
        closedAt = Date.now();
      }
    }
    // After the close: the next pass is at most 30 s away, a blocked one takes ~2.5 s.
    if (closedAt !== 0)
      expect(Date.now() - closedAt, `${SECURE} the app origin still holds ${JSON.stringify(s.held)} after T2 closed`).toBeLessThan(45_000);
    expect(Date.now() - started, `${SECURE} still pending: ${s.keys[2]}, holding ${JSON.stringify(s.held)}`).toBeLessThan(60_000);
    await t1.waitForTimeout(250);
  }
  await expect(told).toBeHidden();
  await expect.poll(() => keysOf(t1)).toEqual([null, null, null]);
  if (closedAt === 0) console.log('O-15c on Firefox: cleared at sign-out');
});

// After sign-out /v1/me answers 401, so each app's origin is computed
// while signed in and kept for the probe.
const origins = new Map<string, string>();
async function remember(page: import('@playwright/test').Page, app: import('../lib/lem.ts').Res): Promise<void> {
  origins.set(app.id, await originOf(page, app));
}
async function probeSignedOut(context: import('@playwright/test').BrowserContext, app: import('../lib/lem.ts').Res) {
  const o = origins.get(app.id);
  if (!o) throw new Error('origin not remembered');
  return probeOrigin(context, o);
}

test('O-15b: the tab closed 100 ms after Sign out: the session is revoked, and the next load finishes', async ({ context }) => {
  const t1 = await context.newPage();
  await signIn(t1);
  const app = await connectApp(t1, await machineId(t1, 'a'));
  await remember(t1, app);
  await open(t1, app);
  await plant(await contentFrame(t1, app), 'o15b');
  const seer = await probe(context, t1, app);
  await expectProbeSees(seer, 'o15b');
  await seer.page().close();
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
  await expect.poll(async () => (await context.request.get(`${D}/v1/machines`)).status(), { message: SECURE }).toBe(401);
  const t2 = await context.newPage();
  await t2.goto(D);
  await expect(t2.getByRole('link', { name: 'Sign in with Test IdP' })).toBeVisible();
  await expect.poll(() => t2.evaluate((k) => k.map((x) => localStorage.getItem(x)), KEYS), { timeout: 15_000 }).toEqual([null, null, null]);
  expect(await storageOf(await probeSignedOut(context, app))).toEqual(empty);
});

// O-16 without any sign-out: alice leaves an app origin with data in this
// profile, and bob signs in from a fresh navigation (the CP revokes alice's
// session, a different user's, on bob's sign-in). Only the dashboard's
// user-change rule (App.tsx: other users' recorded origins are cleared
// before this user's inventory renders) can clear it.
test('O-16: another user on the same profile: the first user apps are cleared before the inventory renders', async ({ context }) => {
  const p1 = await context.newPage();
  await signIn(p1);
  const app = await connectApp(p1, await machineId(p1, 'b'));
  await remember(p1, app);
  await open(p1, app);
  await plant(await contentFrame(p1, app), 'o16');
  await p1.close(); // no sign-out
  // Precondition: the probe sees alice's data, so an empty store cannot pass.
  const before = await probeSignedOut(context, app);
  await expectProbeSees(before, 'o16');
  await before.page().close();
  const p2 = await context.newPage();
  await p2.goto(`${D}/auth/login?issuer=idp&return_to=%2F`);
  await p2.locator('button[data-sub="bob"]').click();
  await expect(p2.getByRole('button', { name: 'Sign out' })).toBeVisible({ timeout: 20_000 });
  // The machine list is bob's view: by now the rule has run, or never will.
  await expect(p2.getByRole('heading').first()).toBeVisible();
  const after = await storageOf(await probeSignedOut(context, app));
  expect([...after.local, ...after.caches, ...after.idb], SECURE).not.toContain('canary-o16');
});

test('the clear frame obeys only D: another app cannot make it clear', async ({ page, context }) => {
  await signIn(page);
  const a1 = await connectApp(page, await machineId(page, 'a'));
  const a2 = await connectApp(page, await machineId(page, 'a'));
  await open(page, a1);
  await plant(await contentFrame(page, a1), 'clr');
  await open(page, a2);
  const f2 = await contentFrame(page, a2);
  const a1o = await originOf(page, a1);
  await page.evaluate((o) => {
    const f = document.createElement('iframe');
    f.name = 'e2eclear';
    f.src = `${o}/__bb/clear`;
    document.body.appendChild(f);
  }, a1o);
  await expect.poll(() => page.frames().some((f) => f.url() === `${a1o}/__bb/clear`)).toBe(true);
  await page.waitForTimeout(1000);
  await f2.evaluate((o) => {
    const w = (window.top as Window & { e2eclear?: Window }).e2eclear;
    w?.postMessage({ v: 1, t: 'clear' }, o);
  }, a1o);
  await page.waitForTimeout(1500);
  const p = await probe(context, page, a1);
  expect((await storageOf(p)).local, `${SECURE} another app made A1 clear`).toContain('canary-clr');
  await page.evaluate((o) => (window as Window & { e2eclear?: Window }).e2eclear?.postMessage({ v: 1, t: 'clear' }, o), a1o);
  await expect.poll(async () => (await storageOf(p)).local, { timeout: 10_000 }).not.toContain('canary-clr');
});

// The pending logout is bound to the session it was written for (me's
// session_id), and so is the request (?session=). Here the sign-out's
// request is held back by the network while the same user signs in again
// from a fresh navigation (a bookmarked sign-in, not the Sign in button,
// which retries first). Whatever cookie the held request leaves with, the
// new session survives, in the CP and in this browser: with the cookie it
// was sent with, as a delayed request on the wire has, it ends the old
// session and its 204 clears no cookie; with the jar's cookie at the time
// it leaves (what Chromium does with a request Playwright held), the CP
// refuses it (409) and ends nothing.
test('a logout held back while the same user signs in again ends the old session, never the new one', async ({ page, context, playwright }) => {
  await signIn(page);
  const cookie = (await context.cookies(D)).find((c) => c.name === '__Host-lem_session');
  if (!cookie) throw new Error('no session cookie');
  const first = (await me(page)).session_id;
  expect(first, 'me.response carries session_id').toMatch(/^sd_[A-Za-z0-9_-]{20}$/);
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  const sent: string[] = [];
  let answered: number | null = null;
  await context.route(
    (u) => u.origin === D && u.pathname === '/auth/logout',
    async (route) => {
      sent.push(new URL(route.request().url()).searchParams.get('session') ?? '');
      const headers = await route.request().allHeaders();
      await held;
      if (sent.length > 1) return route.abort();
      // On the wire, a request keeps the cookie it was sent with.
      const r = await route.fetch({ headers: { ...headers, cookie: `${cookie.name}=${cookie.value}` } });
      answered = r.status();
      await route.fulfill({ response: r });
    },
  );
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(sent[0], `${SECURE} the logout names no session`).toBe(first);
  const fresh = await context.newPage();
  await fresh.goto(`${D}/auth/login?issuer=idp&return_to=%2F`);
  await fresh.locator('button[data-sub="alice"]').click();
  await expect(fresh.getByRole('button', { name: 'Sign out' }), `${SECURE} the pending logout ended the new session`).toBeVisible({ timeout: 20_000 });
  const second = (await me(fresh)).session_id;
  expect(second, 'a new session').not.toBe(first);
  const newCookie = (await context.cookies(D)).find((c) => c.name === '__Host-lem_session');
  if (!newCookie || newCookie.value === cookie.value) throw new Error('no new session cookie');
  // The late cookie: a logout for the old session, sent now with the new
  // session's cookie, ends nothing.
  const late = await fresh.request.post(`${D}/auth/logout?session=${first}`, { headers: { Origin: D } });
  expect(late.status(), `${SECURE} a logout for the old session was taken for the new one`).toBe(409);
  expect((await fresh.request.get(`${D}/v1/machines`, { headers: await asPage(fresh) })).status(), `${SECURE} the new session was revoked`).toBe(200);
  // The held request arrives with its own cookie: the old session ends.
  release();
  await expect.poll(() => answered, { timeout: 15_000 }).toBe(204);
  const old = await playwright.request.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: { cookie: `${cookie.name}=${cookie.value}` } });
  expect((await old.get(`${D}/v1/me`)).status(), `${SECURE} the old session outlived its logout`).toBe(401);
  await old.dispose();
  // The new session lives, and this browser is still signed in to it: a
  // bound logout sends no Set-Cookie, so the late 204 cleared nothing.
  const now = await playwright.request.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: { cookie: `${cookie.name}=${newCookie.value}` } });
  expect((await now.get(`${D}/v1/machines`, { headers: await asPage(fresh) })).status(), `${SECURE} the held logout ended the new session`).toBe(200);
  await now.dispose();
  expect((await context.cookies(D)).find((c) => c.name === '__Host-lem_session')?.value, `${SECURE} the late logout cleared the newer sign-in's cookie`).toBe(newCookie.value);
  await fresh.reload();
  await expect(fresh.getByRole('button', { name: 'Sign out' }), `${SECURE} this browser was signed out of the newer session`).toBeVisible({ timeout: 20_000 });
  expect((await me(fresh)).session_id).toBe(second);
  await page.close();
});
