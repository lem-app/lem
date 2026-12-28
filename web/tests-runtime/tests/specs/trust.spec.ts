// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// "Trust this browser?": asked once, right after a sign-in, and what a browser that is not trusted
// keeps. The control plane's side is internal/cp/auth/short_session_test.go.

import { mkdtempSync, rmSync } from 'node:fs';
import { chromium, firefox, webkit, type BrowserContext, type Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { shareAnswers, shareForm } from '../lib/sharing.ts';
import { machineLink } from '../lib/machine-link.ts';
import { confirm, gotoTab, live, shellAt, tabOf, tabRt, tabState } from '../lib/tab-shell.ts';
import { D, RES, accountMenu, contentFrame, cpState, open, plant, probe, setGlobalHooks, setHooks, signIn, signOut, storageOf } from '../lib/rt.ts';

const HOUR = 3600_000;

async function shortFor(context: BrowserContext, ms = 12 * HOUR): Promise<void> {
  await context.addCookies([{ name: 'rt-short', value: String(ms), url: D }]);
}

const card = (page: Page) => page.getByRole('region', { name: 'Trust this browser?' });
const answer = (page: Page, name: string) => card(page).getByRole('button', { name, exact: true });

async function signInByHand(page: Page, path = '/'): Promise<void> {
  await page.goto(D + path);
  await page.getByRole('link', { name: 'Sign in' }).click();
}

const inside = (page: Page) => expect(accountMenu(page)).toBeVisible();
const trustByHand = (page: Page) => page.request.post(`${D}/v1/session/trust`, { headers: { Origin: D } });
const isShort = async (page: Page) => 'short_session' in ((await (await page.request.get(`${D}/v1/me`)).json()) as object);

test('the question comes before a deep link, by keyboard, and Trust signs in again and goes on to it', async ({ page, context }) => {
  await shortFor(context);
  await signInByHand(page, '/settings/security');
  await expect(card(page)).toBeVisible();
  await expect(page.getByRole('main')).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement === document.body), 'a button was focused in advance').toBe(true);
  expect((await trustByHand(page)).status(), 'the sign-in alone was enough').toBe(401);
  await answer(page, 'Trust').focus();
  await Promise.all([page.waitForRequest(/\/auth\/step-up/), page.keyboard.press('Enter')]);
  await expect(page.getByText('You trust this browser.')).toBeVisible();
  expect(page.url()).toBe(`${D}/settings/security`);
  await expect(card(page)).toHaveCount(0);
  expect(await isShort(page)).toBe(false);
});

for (const [how, back] of [
  ['by Back', (page: Page) => page.goBack()],
  // The control plane's page for a step-up that failed leaves the query out.
  ['by the way back its page gives', (page: Page) => page.goto(D + (new URL(page.url()).searchParams.get('return_to') ?? '').split('?')[0])],
] as const) {
  test(`the sign-in for Trust given up ${how}: nothing is trusted, whatever the person signs in for next`, async ({ page, context }) => {
    await shortFor(context);
    await signInByHand(page, '/settings/security');
    await expect(card(page)).toBeVisible();
    await page.route('**/auth/step-up*', (r) => r.fulfill({ contentType: 'text/html', body: '<h1>Provider</h1>' }));
    await answer(page, 'Trust').click();
    await expect(page.getByRole('heading', { name: 'Provider' })).toBeVisible();
    await page.unroute('**/auth/step-up*');
    await back(page);
    await expect(card(page)).toBeVisible();
    await expect(card(page).getByRole('alert')).toHaveCount(0);
    await page.goto(`${D}/auth/step-up?return_to=%2Fsettings%2Fsecurity`);
    await expect(card(page)).toBeVisible();
    expect(await isShort(page)).toBe(true);
    await answer(page, 'Trust').click();
    await expect(page.getByText('You trust this browser.')).toBeVisible();
  });
}

test('a Trust that is refused all the same: the question again, saying so', async ({ page, context }) => {
  await shortFor(context);
  await signInByHand(page);
  await page.route('**/v1/session/trust', (r) => r.fulfill({ status: 503, contentType: 'application/problem+json', body: JSON.stringify({ type: 'about:blank', title: 'Unavailable', status: 503, code: 'unavailable' }) }));
  await answer(page, 'Trust').click();
  await expect(card(page).getByRole('alert')).toHaveText("This browser couldn't be trusted. Try again.");
  await page.unroute('**/v1/session/trust');
  await answer(page, 'Trust').click();
  await inside(page);
  expect(await isShort(page)).toBe(false);
});

test('not answered: a reload asks again, and another tab goes on with the short session', async ({ page, context }) => {
  await shortFor(context);
  await signInByHand(page);
  await expect(card(page)).toBeVisible();
  await page.reload();
  await expect(card(page)).toBeVisible();
  const other = await context.newPage();
  await other.goto(D);
  await inside(other);
  await expect(card(other)).toHaveCount(0);
  expect(await isShort(other)).toBe(true);
});

test('Not now is the last word until the person signs in again', async ({ page, context }) => {
  await shortFor(context);
  await signInByHand(page);
  await answer(page, 'Not now').click();
  await inside(page);
  await page.reload();
  await inside(page);
  await expect(card(page)).toHaveCount(0);
  expect((await trustByHand(page)).status()).toBe(401);
  await page.goto(`${D}/settings/security`);
  await Promise.all([page.waitForRequest(/\/auth\/step-up/), page.getByRole('button', { name: 'Trust this browser' }).click()]);
  await expect(page.getByText('You trust this browser.')).toBeVisible();
});

test('Not now that did not get through is the last word once the page loads again', async ({ page, context }) => {
  await shortFor(context);
  await signInByHand(page);
  await page.route('**/v1/session/untrust', (r) => r.abort());
  await answer(page, 'Not now').click();
  await inside(page);
  // The page's own timers end with it: from here only the next load can send it.
  await page.goto('about:blank');
  await page.unroute('**/v1/session/untrust');
  await page.goto(D);
  await inside(page);
  await expect(card(page)).toHaveCount(0);
  expect((await trustByHand(page)).status(), 'Trust was taken after Not now').toBe(401);
  expect(await isShort(page)).toBe(true);
});

test('a sign-in to confirm something else does not ask', async ({ page, context }) => {
  await shortFor(context);
  await signInByHand(page);
  await answer(page, 'Not now').click();
  await inside(page);
  await page.goto(`${D}/auth/step-up?return_to=%2Fsettings%2Fsecurity`);
  await expect(page.getByRole('button', { name: 'Trust this browser' })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
});

const freshly = async (page: Page) => ((await (await page.request.get(`${D}/v1/me`)).json()) as { step_up_fresh: boolean }).step_up_fresh;

for (const heard of [true, false]) {
  test(`adding a machine after Not now${heard ? '' : ' that did not get through'}: one more sign-in, said before it, and one press adds it`, async ({ page, context }) => {
    await shortFor(context);
    await signInByHand(page, await machineLink());
    if (!heard) await page.route('**/v1/session/untrust', (r) => r.abort());
    await answer(page, 'Not now').click();
    const add = page.getByRole('button', { name: 'Sign in and add' });
    await expect(add).toBeVisible();
    // Going to sign in and coming back is quick here: the page that comes back is the one that must not send it.
    await Promise.all([
      page.waitForRequest(/\/auth\/step-up/).then(() => page.unroute('**/v1/session/untrust')),
      add.click(),
    ]);
    await expect(page.getByRole('heading', { name: 'Added build-box' })).toBeVisible();
    await expect(card(page)).toHaveCount(0);
    await page.waitForTimeout(1500); // wait-ok: past the first retry, that nothing is sent has no event
    expect(await freshly(page), 'the sign-in was taken back').toBe(true);
    expect(await isShort(page)).toBe(true);
  });
}

test('after Trust a machine is added with no second sign-in', async ({ page, context }) => {
  await shortFor(context);
  await signInByHand(page, await machineLink());
  await answer(page, 'Trust').click();
  await expect(page.getByRole('heading', { name: 'Add this machine?' })).toBeVisible();
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Added build-box' })).toBeVisible();
});

test('Add machine from Home after Not now: asks for the sign-in, and comes back with a line to run', async ({ page, context }) => {
  await shortFor(context);
  await signInByHand(page);
  await answer(page, 'Not now').click();
  await page.getByRole('button', { name: 'Create', exact: true }).first().click();
  await page.getByRole('button', { name: /^Connect a machine/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Add machine' });
  await expect(dialog.getByText('Sign in again to add a machine.')).toBeVisible();
  await dialog.getByRole('button', { name: "Confirm it's you" }).click();
  await expect(dialog.locator('code', { hasText: 'lem1_' })).toBeVisible();
  await expect(page).toHaveURL(`${D}/`);
});

test('sharing after Not now: one more sign-in, said in the form, which comes back filled in', async ({ page, context }) => {
  await shareAnswers(page);
  await shortFor(context);
  await signInByHand(page);
  await answer(page, 'Not now').click();
  await inside(page);
  const d = await shareForm(page);
  await d.getByRole('textbox', { name: 'Email' }).fill('bob@example.com');
  await expect(d.getByText("You'll confirm it's you before it's sent.")).toBeVisible();
  await d.getByRole('button', { name: 'Invite' }).click();
  await expect(d.getByText('You signed in again. Invite them to go on.')).toBeVisible();
  await expect(d.getByRole('textbox', { name: 'Email' })).toHaveValue('bob@example.com');
  await d.getByRole('button', { name: 'Invite' }).click();
  await expect(page.getByRole('dialog', { name: 'Send this link to bob@example.com' })).toBeVisible();
});

for (const width of [320, 390]) {
  test(`at ${width} px the two buttons share one row and nothing is cut off`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 640 });
    await shortFor(context);
    await signInByHand(page);
    const [yes, no] = await Promise.all([answer(page, 'Trust').boundingBox(), answer(page, 'Not now').boundingBox()]);
    if (yes === null || no === null) throw new Error('no buttons');
    expect(no.y).toBe(yes.y);
    expect(Math.min(yes.height, no.height)).toBeGreaterThanOrEqual(36);
    expect(no.x + no.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

for (const width of [320, 390]) {
  test(`at ${width} px the bar of the last ten minutes is one line, with its button beside it`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 640 });
    await shortFor(context, 5 * 60_000);
    await signIn(page);
    const bar = page.getByTestId('ending-soon');
    const line = bar.locator('p');
    await expect(line).toBeVisible();
    // The longest time there is to show.
    await line.evaluate((e) => (e.textContent = (e.textContent ?? '').replace(/ at .*[^.]/, ' at 12:58 PM')));
    const lines = await line.evaluate((e) => e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight));
    expect(Math.round(lines)).toBe(1);
    const [text, button] = await Promise.all([line.boundingBox(), bar.getByRole('button', { name: 'Sign in again' }).boundingBox()]);
    if (text === null || button === null) throw new Error('no bar');
    expect(button.x).toBeGreaterThanOrEqual(text.x + text.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test('Sign out leaves nothing of the account that Lem can clear', async ({ page, context, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  await shortFor(context);
  await signInByHand(page);
  await answer(page, 'Not now').click();
  await inside(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'borrowed');
  await page.evaluate(() => localStorage.setItem('lem.look.v1', '{}'));
  await signOut(page);
  await expect(page.getByText("You're signed out, and your account was removed from this browser.")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/^You may still be signed in to /)).toBeVisible();
  const left = await page.evaluate(async () => {
    const idb: Record<string, number> = {};
    for (const { name } of await indexedDB.databases()) {
      if (name === undefined) continue;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open(name);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(new Error(name));
      });
      let n = 0;
      for (const s of db.objectStoreNames)
        n += await new Promise<number>((resolve) => {
          const r = db.transaction(s).objectStore(s).count();
          r.onsuccess = () => resolve(r.result);
        });
      db.close();
      if (n > 0) idb[name] = n;
    }
    return {
      local: Object.keys(localStorage),
      session: Object.keys(sessionStorage),
      idb,
      caches: await caches.keys(),
      workers: (await navigator.serviceWorker.getRegistrations()).length,
    };
  });
  // lem.running says that a page runs here, the signed-out one too, and nothing of anyone.
  expect(left).toEqual({ local: ['lem.lock-outs.v1'], session: ['lem.running'], idb: {}, caches: [], workers: 0 });
  expect(await storageOf(await probe(context, RES.a1))).toEqual({ local: [], idb: [], caches: [], workers: [] });
});

test('the server ends the session under an open terminal: the signed-out page, and nothing is asked after', async ({ page, context }) => {
  await shortFor(context, 20_000);
  await signIn(page);
  await expect(page.getByTestId('ending-soon')).toBeVisible();
  await open(page, RES.termA);
  await expect(page.getByText(/^You were signed out at .*\d.*\.$/)).toBeVisible({ timeout: 40_000 });
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  expect(page.frames().filter((f) => f.url().includes('.u.lem.test')), 'a terminal stayed').toEqual([]);
  const before = (await cpState()).requests.length;
  await page.waitForTimeout(3000); // wait-ok: that nothing is asked has no event
  expect((await cpState()).requests.length - before, 'the signed-out page keeps asking').toBeLessThanOrEqual(1);
});

test('a session that ended with no page open is cleared at the next visit', async ({ page, context }) => {
  await shortFor(context);
  await signIn(page);
  await page.goto(`${D}/settings/security`);
  await page.evaluate(() => localStorage.setItem('lem.look.v1', '{}'));
  await page.close();
  await context.clearCookies({ name: '__Host-lem_session' });
  const next = await context.newPage();
  await next.goto(D);
  await expect(next.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect.poll(() => next.evaluate(() => Object.keys(localStorage))).toEqual(['lem.lock-outs.v1']);
});

test('no notifications are offered where the browser is not trusted', async ({ page, context }) => {
  await shortFor(context);
  await signIn(page);
  await setHooks(page, ['agent-view']);
  await page.goto(`${D}/settings/notifications`);
  await expect(page.getByText('Only in a browser you trust.')).toBeVisible();
  await expect(page.getByRole('switch', { name: /notifications/i })).toHaveCount(0);
});

// In a profile on disk: closing it and launching on the same directory is a browser restart.
const restarts = test.extend<{ launch: () => Promise<BrowserContext> }>({
  launch: async ({ browserName, settled }, use) => {
    const dir = mkdtempSync('/tmp/lem-trust-');
    const { launchOptions, ignoreHTTPSErrors, viewport } = test.info().project.use;
    const type = { chromium, firefox, webkit }[browserName];
    let open: BrowserContext | null = null;
    try {
      await use(async () => {
        await open?.close();
        open = await type.launchPersistentContext(dir, { ...launchOptions, ignoreHTTPSErrors: ignoreHTTPSErrors ?? false, viewport: viewport ?? null });
        settled(open);
        return open;
      });
    } finally {
      await (open as BrowserContext | null)?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
});

restarts.describe('a terminal in its own tab', () => {
  restarts.beforeEach(async () => {
    await setGlobalHooks(['own-tab', 'lem-shell']);
    await tabRt('reset');
  });
  restarts.afterEach(() => setGlobalHooks([]));

  const RUN = '__Host-lem-run';
  const at = async (context: BrowserContext): Promise<Page> => {
    const p = await context.newPage();
    await gotoTab(p, await tabOf(RES.termA));
    return p;
  };
  const runOf = async (context: BrowserContext) => (await context.cookies(await tabOf(RES.termA))).find((c) => c.name === RUN);
  const opened = async (context: BrowserContext): Promise<Page> => {
    await signIn(await context.newPage());
    const p = await shellAt(context, RES.termA);
    await live(p);
    return p;
  };
  const keys = (p: Page) =>
    p.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const q = indexedDB.open('lem-tab', 1);
        q.onsuccess = () => resolve(q.result);
      });
      const all = ['pending', 'current'].map(
        (s) =>
          new Promise((resolve) => {
            const q = db.transaction(s).objectStore(s).getAll();
            q.onsuccess = () => resolve(q.result);
          }),
      );
      return JSON.stringify([await Promise.all(all), { ...localStorage }, { ...sessionStorage }]);
    });
  const opensNothing = async (context: BrowserContext) => {
    const before = (await cpState()).connections.length;
    const p = await at(context);
    await expect(p.getByTestId('tab-ended')).toHaveAttribute('data-end', 'signed_out', { timeout: 30_000 });
    expect(await keys(p), 'the key went with the browser: nothing was tried').toContain('jkt');
    await p.waitForTimeout(1500); // wait-ok: that nothing connects has no event
    expect((await cpState()).connections.length, 'the tab connected').toBe(before);
  };

  restarts('not trusted: its address opens it until the browser closes, and nothing after', async ({ launch }) => {
    const first = await launch();
    await shortFor(first);
    const p = await opened(first);
    const run = await runOf(first);
    expect(run).toMatchObject({ expires: -1, secure: true, sameSite: 'Strict', path: '/' });
    expect(run?.value).toHaveLength(22);
    expect(await keys(p), 'what the browser forgets is stored beside the key').not.toContain(run?.value);
    await p.close();
    await live(await at(first));
    const next = await launch();
    expect((await tabState()).rows.map((r) => r.state), 'the sign-in ended with the browser').toEqual(['live']);
    await opensNothing(next);
  });

  restarts('not trusted: signing in after the browser closed, and out, does not bring the tab before back', async ({ launch }) => {
    const first = await launch();
    await shortFor(first);
    await opened(first);
    const next = await launch();
    await shortFor(next);
    const page = await next.newPage();
    await signIn(page);
    await signOut(page);
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
    await opensNothing(next);
  });

  restarts('trusted: its address opens it after the browser closed', async ({ launch }) => {
    const first = await launch();
    await opened(first);
    expect(await runOf(first)).toBeDefined();
    const next = await launch();
    expect(await runOf(next), 'the browser did not forget').toBeUndefined();
    await live(await at(next));
  });
});

test('not trusted: one address landing in two windows at once stays open in both', async ({ page, context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  try {
    await tabRt('reset');
    await shortFor(context);
    await signIn(page);
    const a = await shellAt(context, RES.termA, '/__lem/tab/start', undefined, false);
    const b = await shellAt(context, RES.termA, '/__lem/tab/start', undefined, false);
    let landed = () => {};
    const both = new Promise<void>((resolve) => (landed = resolve));
    await a.route('**/__lem/tab/session', async (r) => {
      await both;
      await r.continue();
    });
    await a.bringToFront();
    await confirm(a);
    await b.bringToFront();
    await confirm(b);
    landed();
    for (const p of [a, b]) await live(p);
    for (const p of [a, b]) {
      await p.reload();
      await live(p);
    }
  } finally {
    await setGlobalHooks([]);
  }
});

test('two windows opening at once: the one that began first and is kept last leaves the other its open', async ({ page, context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  try {
    await tabRt('reset');
    await signIn(page);
    const a = await context.newPage();
    const b = await context.newPage();
    await a.addInitScript(() => {
      if (location.pathname !== '/__lem/tab/start') return;
      const make = crypto.subtle.generateKey.bind(crypto.subtle);
      const go = new Promise<void>((resolve) => ((window as unknown as { __go: () => void }).__go = resolve));
      crypto.subtle.generateKey = (async (...x: Parameters<typeof make>) => {
        await go;
        return make(...x);
      }) as typeof make;
    });
    const url = `${await tabOf(RES.termA)}/__lem/tab/start`;
    await gotoTab(a, url);
    await a.waitForFunction(() => '__go' in window);
    await gotoTab(b, url);
    await expect(b.getByTestId('own-tab-confirm')).toBeVisible();
    await a.evaluate(() => (window as unknown as { __go: () => void }).__go());
    await expect(a.getByTestId('own-tab-confirm')).toBeVisible();
    for (const p of [a, b]) {
      await p.bringToFront();
      await confirm(p);
      await live(p);
    }
  } finally {
    await setGlobalHooks([]);
  }
});
