// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, test } from '../lib/fixtures.ts';
import { accountMenu, signOut, D, RES, U1, U2, contentFrame, cpState, open, openFromMachine, originOf, plant, probe, setGlobalHooks, setHooks, signIn, storageOf } from '../lib/rt.ts';

const KEYS = ['lem.origins.v1', 'lem.logout-pending.v1', 'lem.clear-pending.v1'];

const empty = { local: [], idb: [], caches: [], workers: [] };

const keptWorkspaces = (p: import('@playwright/test').Page) =>
  p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lem.workspace.')));

test('sign out in one tab tears the other down first, then A1 holds nothing', async ({ context, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  const t1 = await context.newPage();
  await signIn(t1);
  await open(t1, RES.a1);
  await plant(await contentFrame(t1, RES.a1), 'two-tabs');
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
  await signOut(t1);
  await expect(t2.getByRole('link', { name: 'Sign in' }), 'the second tab was not torn down').toBeVisible({ timeout: 5000 });
  expect(t2.frames().filter((f) => f.url().includes('.u.lem.test')), 'the second tab kept its frames').toEqual([]);
  await expect(t1.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  const p = await probe(context, RES.a1);
  await expect.poll(() => storageOf(p), { timeout: 5000, message: 'A1 still holds data' }).toEqual(empty);
  expect(await t1.evaluate((k) => k.map((x) => localStorage.getItem(x)), KEYS)).toEqual([null, null, null]);
  expect(await keptWorkspaces(t1), 'the workspace was left').toEqual([]);
});

test('the tab closed 100 ms after Sign out: the session is revoked, and the next load finishes', async ({ context }) => {
  const t1 = await context.newPage();
  await signIn(t1);
  await open(t1, RES.a1);
  await plant(await contentFrame(t1, RES.a1), 'closed-tab');
  // What the tab sends, in order: the logout must come before any clearing.
  const order: string[] = [];
  t1.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname === '/auth/logout') order.push('logout');
    else if (u.pathname === '/__bb/clear') order.push('clear');
  });
  await signOut(t1, { noWaitAfter: true });
  await t1.waitForTimeout(100);
  expect(order[0], `the first request after Sign out (${order.join(',')})`).toBe('logout');
  await t1.close();
  // The old cookie is refused: the logout went first, with keepalive.
  await expect.poll(async () => (await context.request.get(`${D}/v1/machines`)).status()).toBe(401);
  // The next dashboard load finds the marker and finishes clearing.
  const t2 = await context.newPage();
  await t2.goto(D);
  await expect(t2.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect.poll(() => t2.evaluate((k) => k.map((x) => localStorage.getItem(x)), KEYS), { timeout: 10_000 }).toEqual([null, null, null]);
  expect(await keptWorkspaces(t2), 'the workspace was left').toEqual([]);
  expect(await storageOf(await probe(context, RES.a1))).toEqual(empty);
});

test('a different user on the same profile: the first user apps are cleared before the inventory renders', async ({ context }) => {
  const p1 = await context.newPage();
  await signIn(p1);
  await open(p1, RES.a1);
  await plant(await contentFrame(p1, RES.a1), 'other-user');
  await p1.close(); // no sign-out
  const p2 = await context.newPage();
  await signIn(p2, 'u2');
  await expect(p2.getByRole('list', { name: 'Machines' })).toContainText('gamma');
  expect((await storageOf(await probe(context, RES.a1))).local).not.toContain('canary-other-user');
  const left = await p2.evaluate(() => JSON.parse(localStorage.getItem('lem.origins.v1') ?? '[]') as { user_id: string }[]);
  expect(left.every((e) => e.user_id === U2)).toBe(true);
});

test("another user signs in after a sign-out whose clear failed: the first user's app cookies are gone before the inventory renders", async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  const app = await contentFrame(page, RES.a1);
  await plant(app, 'put-off');
  expect(await app.evaluate(async () => (await fetch('/login', { method: 'POST' })).status)).toBe(200);
  await setGlobalHooks(['clear-refuse']);
  try {
    await signOut(page);
    await expect(page.getByText('is still in this browser')).toBeVisible({ timeout: 15_000 });
    expect(await page.evaluate(() => localStorage.getItem('lem.clear-backoff.v1')), 'precondition: the next try is put off').not.toBeNull();
    // Away from the signed-out page, which would try again.
    await page.goto('about:blank');
  } finally {
    await setGlobalHooks([]);
  }
  await page.goto(`${D}/auth/login?as=u2&return_to=%2F`);
  await expect(page.getByRole('list', { name: 'Machines' })).toContainText('gamma');
  expect(await storageOf(await probe(context, RES.a1))).toEqual(empty);
});

test("another user waits for a clear that is still running, and what cannot be cleared goes later without a reload", async ({ page, context }) => {
  test.setTimeout(90_000);
  await signIn(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'kept-failing');
  await setGlobalHooks(['clear-refuse']);
  try {
    await signOut(page);
    await expect(page.getByText('is still in this browser')).toBeVisible({ timeout: 15_000 });
    await page.goto('about:blank');
    let asked = 0;
    page.on('request', (r) => {
      if (new URL(r.url()).pathname === '/__bb/clear') asked = asked || Date.now();
    });
    await page.goto(`${D}/auth/login?as=u2&return_to=%2F`);
    await expect(accountMenu(page), 'the second user is held up for good').toBeVisible({ timeout: 15_000 });
    // A clear that gets no answer is given up after 5 s.
    expect(Date.now() - asked, 'the inventory did not wait for the clear').toBeGreaterThan(4_500);
  } finally {
    await setGlobalHooks([]);
  }
  const first = await probe(context, RES.a1);
  expect((await storageOf(first)).local, 'precondition: the clear failed').toContain('canary-kept-failing');
  await expect.poll(() => storageOf(first), { timeout: 40_000 }).toEqual(empty);
});

test('a failed logout POST keeps its marker, is retried, and the old session ends revoked', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await setHooks(page, ['logout-503']);
  await signOut(page);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  expect(await page.evaluate(() => localStorage.getItem('lem.logout-pending.v1')), 'a failed logout was forgotten').not.toBeNull();
  await expect(page.getByText('Signing out has not reached Lem yet')).toBeVisible();
  await setHooks(page, []);
  const before = (await cpState()).logouts.length;
  await page.reload();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect.poll(async () => (await cpState()).logouts.length).toBeGreaterThan(before);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lem.logout-pending.v1'))).toBeNull();
  expect((await context.request.get(`${D}/v1/machines`)).status(), 'the old session is still live').toBe(401);
});

test('a failed clear stays pending; signing in again stays signed in, and the clear is retried', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'b2');
  await setGlobalHooks(['clear-refuse']);
  try {
    await signOut(page);
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), { timeout: 10_000 }).not.toBeNull();
  } finally {
    await setGlobalHooks([]);
  }
  const logouts = (await cpState()).logouts.length;
  // As if the first retry's 30 s wait had passed.
  await page.evaluate(() => localStorage.removeItem('lem.clear-backoff.v1'));
  await page.goto(`${D}/auth/login?as=u1&return_to=%2F`);
  await expect(accountMenu(page), 'the new session was signed out').toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), { timeout: 15_000 }).toBeNull();
  await page.waitForTimeout(1000);
  await expect(accountMenu(page), 'the new session was signed out').toBeVisible();
  expect((await cpState()).logouts.length, 'a pending clear sent a logout').toBe(logouts);
  expect((await context.request.get(`${D}/v1/machines`, { headers: { 'Lem-User': U1 } })).status()).toBe(200);
  const p = await probe(context, RES.a1);
  expect((await storageOf(p)).local).not.toContain('canary-b2');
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
  expect((await storageOf(p)).local, 'another app made A1 clear').toContain('canary-clr');
  // The same message from D does clear: the frame was listening.
  await page.evaluate((o) => (window as Window & { rtclear?: Window }).rtclear?.postMessage({ v: 1, t: 'clear' }, o), a1o);
  await expect.poll(async () => (await storageOf(p)).local, { timeout: 10_000 }).not.toContain('canary-clr');
});

test('a bookmarked sign-in while a logout is pending keeps the new session', async ({ page, context }) => {
  await signIn(page);
  await setHooks(page, ['logout-503']);
  await signOut(page);
  await expect(page.getByText('Signing out has not reached Lem yet')).toBeVisible({ timeout: 10_000 });
  // Not through the Sign in button: straight to /auth/login, a new session.
  await page.goto(`${D}/auth/login?as=u1&return_to=%2F`);
  await expect(accountMenu(page), 'the pending logout ended the new session').toBeVisible();
  await page.waitForTimeout(500);
  expect((await context.request.get(`${D}/v1/machines`, { headers: { 'Lem-User': U1 } })).status(), 'the new session was revoked').toBe(200);
  expect(await page.evaluate(() => localStorage.getItem('lem.logout-pending.v1'))).toBeNull();
});

test('a logout refused with a final 4xx is given up with a message, not a permanent sign-out', async ({ page }) => {
  await signIn(page);
  await setHooks(page, ['logout-404']);
  await signOut(page);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('lem.logout-pending.v1')), { message: 'the marker stays for good' })
    .toBeNull();
  await expect(page.getByText('Lem did not confirm the sign-out (HTTP 404')).toBeVisible();
  await page.reload();
  await expect(accountMenu(page), 'the dashboard stays signed out').toBeVisible();
});

test('an origin that cannot clear does not hold up the dashboard', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  await setGlobalHooks(['clear-refuse']);
  try {
    await signOut(page);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), { timeout: 15_000 }).not.toBeNull();
    // Due again now, and still failing.
    await page.evaluate(() => localStorage.removeItem('lem.clear-backoff.v1'));
    await page.goto(`${D}/auth/login?as=u1&return_to=%2F`);
    await expect(accountMenu(page), 'the dashboard waited on a clear').toBeVisible({ timeout: 2500 });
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
  await signOut(page);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(1000);
  expect((await storageOf(p)).idb, 'the deletion was blocked').toContain('canary-held');
  expect(await page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), 'an origin not cleared was reported cleared').not.toBeNull();
  const told = page.getByText('is still in this browser');
  await expect(told, 'data was left behind and the user was not told').toBeVisible();
  // Released, the signed-out page finishes it while it stays open: no reload.
  await p.evaluate(() => (window as unknown as { held: IDBDatabase }).held.close());
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), {
      timeout: 15_000,
      message: 'the signed-out page did not finish clearing',
    })
    .toBeNull();
  expect((await storageOf(p)).idb).not.toContain('canary-held');
  await expect(told).toBeHidden();
});

// A version still starting cannot be named, so the origin is told as not cleared until it can be;
// one that never ends its install is wiped as it is. WebKit never ends the install of a version that
// a page asked for once that page is gone, as it is at a sign-out.
for (const [next, by] of [['starting', 'the browser'], ['starting', 'the app'], ['installing', 'the app']] as const) {
  test(`sign-out completes with a next worker that ${by} asked for still ${next}, and the origin is cleared in the end`, async ({ page }) => {
    await signIn(page);
    await open(page, RES.a1);
    const app = await contentFrame(page, RES.a1);
    await setGlobalHooks([`sw-next-${next}`]);
    try {
      await app.evaluate(
        async ([n, who]) => {
          const reg = await navigator.serviceWorker.getRegistration('/');
          const starting = new Promise((resolve) => (new BroadcastChannel('rt-next').onmessage = resolve));
          const installing = new Promise((resolve) => reg?.addEventListener('updatefound', resolve));
          if (who === 'the app') void reg?.update().catch(() => {});
          else {
            // It looks for a new version itself when a page of the origin loads.
            const f = document.createElement('iframe');
            f.src = '/another-page';
            document.body.append(f);
          }
          await (n === 'starting' ? starting : installing);
        },
        [next, by],
      );
      const logouts = (await cpState()).logouts.length;
      await signOut(page);
      await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
      expect((await cpState()).logouts.length, 'the session was not ended').toBeGreaterThan(logouts);
      expect(await page.evaluate(() => localStorage.getItem('lem.logout-pending.v1'))).toBeNull();
      const told = page.getByText('is still in this browser');
      if (next === 'starting') await expect(told, 'an origin not cleared was not told').toBeVisible({ timeout: 10_000 });
      await expect
        .poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), { timeout: 40_000, message: 'no later try cleared the origin' })
        .toBeNull();
      await expect(told).toBeHidden();
    } finally {
      await setGlobalHooks([]);
    }
  });
}

// Retries wait while any tab has frames: the same user may be using an origin again.
test('a signed-out page does not clear while another tab has frames open', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'gate');
  await setGlobalHooks(['clear-refuse']);
  const t3 = await context.newPage();
  try {
    await signOut(page);
    await expect(page.getByText('is still in this browser')).toBeVisible({ timeout: 15_000 });
    await signIn(t3);
    await open(t3, RES.a2);
  } finally {
    await setGlobalHooks([]);
  }
  // Tries come at most 16 s apart this early, plus a refused try's 5 s, so a 25 s window holds
  // at least one. The page is not reloaded: a reload would now be T3's session.
  test.setTimeout(150_000);
  const clears: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/__bb/clear') clears.push(r.url());
  });
  await page.waitForTimeout(25_000);
  expect(clears, 'a signed-out tab cleared while another tab had frames').toEqual([]);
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

// The pending origin arrives after this page's own retry loop has stopped.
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
    await signOut(t3);
    await expect.poll(() => t3.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), { timeout: 15_000 }).not.toBeNull();
    await expect(t3.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
    await t3.close();
    await expect(told, 'data was left behind and this page did not say so').toBeVisible();
  } finally {
    await setGlobalHooks([]);
  }
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('lem.clear-pending.v1')), {
      timeout: 30_000,
      message: 'this signed-out page said it keeps removing the data, and did not',
    })
    .toBeNull();
  expect((await storageOf(await probe(context, RES.a1))).local).not.toContain('canary-kick');
  await expect(told).toBeHidden();
});

const KEYS_ALL = ['lem.origins.v1', 'lem.logout-pending.v1', 'lem.clear-pending.v1'];

// Recording, un-pending or framing the waiting open after sign-out moved the origins to pending
// would leave its data behind, untold.
test('sign-out while an app open waits for lem-frames: the open gives up, the data stays pending and told', async ({ page, context }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await open(page, RES.a2);
  await plant(await contentFrame(page, RES.a2), 'race');
  await setGlobalHooks(['clear-refuse']);
  try {
    await signOut(page);
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => localStorage.removeItem('lem.clear-backoff.v1'));
    // Empty the CP's workspace so A2 is opened from its machine page, not restored.
    expect((await page.request.post(`${D}/__rt/workspaces/reset`)).status()).toBe(204);
    await page.goto(`${D}/auth/login?as=u1&return_to=%2F`);
    await expect(accountMenu(page)).toBeVisible();
    // The load-time pass holds lem-frames on A2 for its refused clear's 5 s.
    await openFromMachine(page, RES.a2);
    await expect(page.getByRole('status').filter({ hasText: 'Waiting for sign-out clean-up' })).toBeVisible();
    await signOut(page);
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 30_000 });
    const keys = () => page.evaluate((k) => k.map((x) => localStorage.getItem(x)), KEYS_ALL);
    await expect.poll(async () => (await keys())[1], { message: 'the logout went through' }).toBeNull();
    // The sign-out's 3 s lock wait can end before the 5 s load-time pass, which only then
    // releases the waiting open: settled once nobody holds or wants lem-frames.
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
    expect((await keys())[0], 'an origin was recorded after sign-out moved them to pending').toBeNull();
    const held = await storageOf(await probe(context, RES.a2));
    expect(held.local, 'precondition: the refused clear left A2 data').toContain('canary-race');
    expect((await keys())[2], 'A2 holds data and nothing is pending').not.toBeNull();
    await expect(page.getByText('is still in this browser'), 'A2 holds data and the user was not told').toBeVisible();
  } finally {
    await setGlobalHooks([]);
  }
});

// T2's main thread is busy for 2 s, so it tears down late; a sign-out that did not wait would
// find T2 still framing A1.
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
  await signOut(t1);
  await expect(t1.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
  // Read before any retry (1 s later), so the sign-out's own clear did it.
  expect(
    await t1.evaluate((k) => k.map((x) => localStorage.getItem(x)), KEYS_ALL),
    "the sign-out's own clear left the app origin pending",
  ).toEqual([null, null, null]);
  const p = await probe(context, RES.a1);
  await expect.poll(() => storageOf(p), { timeout: 5000, message: 'A1 still holds data' }).toEqual(empty);
  await expect(t2.getByRole('link', { name: 'Sign in' }), 'the second tab was not torn down').toBeVisible();
});

/** As "Sign out other browsers" does it from another browser: this one keeps its cookie, which is refused. */
const endSession = async (p: import('@playwright/test').Page) =>
  expect((await p.request.post(`${D}/auth/logout`, { headers: { origin: D } })).status()).toBe(204);

test('the session ends while the dashboard loads: the page leads to sign-in', async ({ page }) => {
  await signIn(page);
  let ended = false;
  await page.route('**/v1/machines?*', async (r) => {
    if (!ended) await endSession(page);
    ended = true;
    await r.continue();
  });
  await page.goto(`${D}/workspaces`);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  expect(ended).toBe(true);
  await expect(page).toHaveURL(`${D}/workspaces`);
});

test('the session ends with a terminal open and nothing being read: the page leads to sign-in', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await endSession(page);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  expect(page.frames().filter((f) => f.url().includes('.u.lem.test')), 'the page kept its frames').toEqual([]);
});
