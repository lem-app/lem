// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, test, type Frame, type Page, type Request } from '@playwright/test';
import { D, RES, U1, cpState, originOf, plant, setGlobalHooks, signIn, type Res } from '../lib/rt.ts';
import { confirm, gotoTab, hostOf, live, shellAt, tabOf, tabRt as rt, tabState, watchRequests } from '../lib/tab-shell.ts';

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

const b64 = (n: number) => Buffer.from(Array.from({ length: n }, () => Math.floor(Math.random() * 256))).toString('base64url');

async function appContent(p: Page, r: Res): Promise<Frame> {
  const origin = await originOf(r);
  await expect.poll(() => p.frames().some((f) => f.url().startsWith(origin) && !f.url().includes('/__bb/')), { timeout: 20_000 }).toBe(true);
  const f = p.frames().find((x) => x.url().startsWith(origin) && !x.url().includes('/__bb/'));
  if (f === undefined) throw new Error('no content frame');
  return f;
}

const canaries = (f: Frame) => f.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('canary-')));
const clearsOf = (all: Request[]) => all.filter((r) => new URL(r.url()).pathname === '/__bb/clear');
const labelRequests = (all: Request[]) => all.filter((r) => /^[ar][a-z2-7]{20}\./.test(new URL(r.url()).host));

test('a code that lands where no open started is burnt at once, and opens nothing', async ({ page, context }) => {
  await signIn(page);
  const host = await hostOf(RES.a1);
  const { code } = (await (await rt('mint', { host, binding: b64(32), open_id: b64(16) })).json()) as { code: string };
  const reqs = watchRequests(context);
  const p = await context.newPage();
  await gotoTab(p, `https://${host}/__lem/tab/land#i=${b64(16)}&c=${code}`);
  await expect(p.getByTestId('tab-used')).toBeVisible();
  expect(new URL(p.url()).hash).toBe('');
  const st = await tabState();
  expect(st.exchanges, 'the code was not burnt').toEqual([expect.objectContaining({ proof: false, ok: false, why: 'no_record' })]);
  expect(st.rows, 'a tab session was made').toEqual([]);
  expect(labelRequests(reqs), 'a frame was loaded').toEqual([]);
  await p.getByRole('button', { name: 'Open again' }).click();
  await confirm(p);
  await live(p);
});

test("a code bound to another open, under this window's open ID, is refused; a doubled fragment is burnt", async ({ page, context }) => {
  await signIn(page);
  const host = await hostOf(RES.a1);
  // Captured in an init script: the page removes the fragment before anything else runs.
  await context.addInitScript(() => {
    if (location.pathname.startsWith('/tab/')) (window as unknown as { __rtHash: string }).__rtHash = location.hash;
  });
  // Held at the confirm page, so this window's open record waits.
  const p = await shellAt(context, RES.a1, '/__lem/tab/start', U1, false);
  await expect(p.getByTestId('own-tab-confirm')).toBeVisible({ timeout: 30_000 });
  const hash = await p.evaluate(() => (window as unknown as { __rtHash: string }).__rtHash);
  const i = new URLSearchParams(hash.slice(1)).get('i') ?? '';
  expect(i).toMatch(/^[A-Za-z0-9_-]{22}$/);
  // The attacker's code, bound to the attacker's own open and key, under the victim's i.
  const { code } = (await (await rt('mint', { host, binding: b64(32), open_id: i })).json()) as { code: string };
  await gotoTab(p, `https://${host}/__lem/tab/land#i=${i}&c=${code}`);
  await expect(p.getByTestId('tab-used')).toBeVisible();
  let st = await tabState();
  expect(st.exchanges.at(-1), 'a code bound to another open was taken').toEqual(expect.objectContaining({ proof: true, ok: false, why: 'binding' }));
  expect(st.rows, "a tab session was made from another open's code").toEqual([]);
  const second = (await (await rt('mint', { host, binding: b64(32), open_id: b64(16) })).json()) as { code: string };
  await gotoTab(p, `https://${host}/__lem/tab/land#i=${b64(16)}&i=${b64(16)}&c=${second.code}`);
  await expect(p.getByTestId('tab-used')).toBeVisible();
  st = await tabState();
  expect(st.exchanges.at(-1), 'a malformed landing was not burnt').toEqual(expect.objectContaining({ proof: false, why: 'no_record' }));
});

test("the shell takes no message from another window, and a frame reaches none of the shell's state", async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  const content = await appContent(p, RES.a1);
  const cid = (await cpState()).connections.at(-1)?.cid ?? '';
  const got = await content.evaluate(async (c) => {
    const out: string[] = [];
    // From the app's window, with the live connection's real cid.
    window.top?.postMessage({ v: 1, t: 'state', cid: c, s: 'failed' }, '*');
    try {
      out.push(String(window.top?.document.title));
    } catch {
      out.push('document refused');
    }
    try {
      out.push(String(window.top?.localStorage.length));
    } catch {
      out.push('storage refused');
    }
    const names = typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).map((d) => d.name) : [];
    out.push(names.includes('lem-tab') ? 'lem-tab seen' : 'no lem-tab');
    return out;
  }, cid);
  expect(got, "the app reached the shell's document, storage or key store").toEqual(['document refused', 'storage refused', 'no lem-tab']);
  await p.waitForTimeout(1000);
  await expect(p.getByTestId('tab-status'), 'the shell took a state message from another window').toHaveAttribute('data-status', 'open');
});

test('an open in another window re-keys the tab session; a superseded key opens again and never clears', async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  const p1 = await shellAt(context, RES.a1);
  await live(p1);
  await plant(await appContent(p1, RES.a1), 'ts07');
  await p1.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const q = indexedDB.open('lem-tab', 1);
      q.onsuccess = () => resolve(q.result);
    });
    const cur = await new Promise((resolve) => {
      const q = db.transaction('current').objectStore('current').get('current');
      q.onsuccess = () => resolve(q.result);
    });
    (window as unknown as { __saved: unknown }).__saved = cur;
  });
  const p2 = await shellAt(context, RES.a1);
  await live(p2);
  await expect.poll(async () => (await tabState()).rows[0]?.keys).toBe(2);
  await live(p1);
  // Restoring the old key plays a window that closed between its exchange
  // and its write.
  await p1.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const q = indexedDB.open('lem-tab', 1);
      q.onsuccess = () => resolve(q.result);
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction('current', 'readwrite');
      tx.objectStore('current').put((window as unknown as { __saved: unknown }).__saved, 'current');
      tx.oncomplete = () => resolve();
    });
  });
  await p1.reload();
  await confirm(p1);
  await live(p1);
  expect((await tabState()).rows[0]?.keys).toBe(3);
  expect(clearsOf(reqs), 'a re-key cleared the app').toEqual([]);
  expect(await canaries(await appContent(p1, RES.a1)), "a re-key lost the app's data").toContain('canary-ts07');
});

test('a connection made just before another window opens, and opened just after, connects under the new key', async ({ page, context }) => {
  await signIn(page);
  const p1 = await context.newPage();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await p1.routeWebSocket(/\/__lem\/tab\/signaling$/, async (ws) => {
    await held;
    ws.connectToServer();
  });
  const before = (await cpState()).connections.length;
  await gotoTab(p1, `${await tabOf(RES.a1)}/__lem/tab/start`);
  await confirm(p1);
  await expect.poll(async () => (await cpState()).connections.length).toBe(before + 1);
  const cid = (await cpState()).connections.at(-1)?.cid;
  const p2 = await shellAt(context, RES.a1);
  await live(p2);
  release();
  await live(p1);
  const { signaling_in } = await cpState();
  expect(signaling_in.filter((m) => m.cid === cid).map((m) => m.type), 'the first connection was not opened late').toEqual(['connection.open']);
});

test('signed out, the tab clears the app before it says so; expired keeps it', async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  await plant(await appContent(p, RES.a1), 'ts08');
  await rt('end', { state: 'expired' });
  await expect(p.getByTestId('tab-ended')).toHaveAttribute('data-end', 'expired');
  await expect(p.getByTestId('tab-ended')).toHaveText('Your Lem session ended');
  expect(clearsOf(reqs), 'an expiry cleared the app').toEqual([]);
  await p.getByRole('button', { name: 'Sign in' }).click();
  await confirm(p);
  await live(p);
  expect(await canaries(await appContent(p, RES.a1)), "an expiry lost the app's data").toContain('canary-ts08');
  expect((await page.request.post(`${D}/auth/logout`, { headers: { Origin: D } })).status()).toBe(204);
  await expect(p.getByTestId('tab-ended')).toHaveAttribute('data-end', 'signed_out', { timeout: 20_000 });
  await expect(p.getByTestId('tab-ended')).toHaveText('Signed out of Lem');
  expect(clearsOf(reqs).length, 'a sign-out did not clear the app').toBeGreaterThan(0);
  await signIn(page);
  await p.getByRole('button', { name: 'Sign in' }).click();
  await confirm(p);
  await live(p);
  expect(await canaries(await appContent(p, RES.a1)), 'the app kept its data past a sign-out').toEqual([]);
});

test('a key no tab session holds clears, and the tab opens again', async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  await plant(await appContent(p, RES.a1), 'ts09');
  await rt('forget');
  await expect(p.getByTestId('tab-ended')).toHaveAttribute('data-end', 'unknown', { timeout: 20_000 });
  expect(clearsOf(reqs).length, 'an unknown key did not clear the app').toBeGreaterThan(0);
  await p.getByRole('button', { name: 'Open again' }).click();
  await confirm(p);
  await live(p);
  expect(await canaries(await appContent(p, RES.a1)), 'the app kept its data past an unknown key').toEqual([]);
});

test('a browser without Web Locks is refused plainly, and asks nothing', async ({ page, context }) => {
  await signIn(page);
  await context.addInitScript(() => {
    if (location.hostname.startsWith('t')) Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined, configurable: true });
  });
  const p = await shellAt(context, RES.a1, '/__lem/tab/start', U1, false);
  await expect(p.getByTestId('tab-refused'), 'the shell ran without Web Locks').toContainText("can't open Lem in its own tab");
  expect(new URL(p.url()).pathname).toBe('/');
  expect((await tabState()).requests, 'the refused shell asked the tab API').toEqual([]);
});

test("a tab session that names another resource is refused: the frame is only ever this host's own", async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  // Same user and machine, so only the core tells the resources apart.
  await rt('me-lie', { machine: RES.a2.machine, resource: RES.a2.id });
  const p = await shellAt(context, RES.a1);
  await expect(p.getByTestId('tab-failed'), "the shell took another resource's me").toHaveText(
    "This tab doesn't match what it was opened for. Open it again from Workspaces.",
    { timeout: 30_000 },
  );
  await p.waitForTimeout(1000);
  expect(labelRequests(reqs), 'a frame was loaded for another resource').toEqual([]);
  await expect(p.locator('iframe')).toHaveCount(0);
});

test('own tabs switched off and on again: a 404 clears nothing, the tab says so and comes back with its data', async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  await plant(await appContent(p, RES.a1), 'ts17');
  await rt('off', { off: true });
  await p.reload();
  // Whichever comes first, so a wrong clear is caught rather than outwaited.
  const failed = p.getByTestId('tab-failed');
  await expect.poll(async () => clearsOf(reqs).length > 0 || (await failed.isVisible()), { timeout: 30_000 }).toBe(true);
  expect(clearsOf(reqs), 'a 404 from the tab API cleared the app').toEqual([]);
  await expect(failed).toHaveText("This tab isn't available right now. It tries again by itself.");
  await rt('off', { off: false });
  await live(p);
  expect(clearsOf(reqs), 'a 404 from the tab API cleared the app').toEqual([]);
  expect(await canaries(await appContent(p, RES.a1)), "switching own tabs off lost the app's data").toContain('canary-ts17');
});

// Both sides send COOP same-origin, and WebKit sometimes never commits such a
// bounce: the server answers, the old page stays. A 204 after the real fetch
// plays that stall; retrying must spend nothing.
test('a bounce the browser never finishes is asked for again, to the dashboard and to the land page, and spends nothing', async ({ page, context }) => {
  const asked: Record<string, number> = {};
  const stallFirst = async (name: string, pattern: string) => {
    asked[name] = 0;
    await context.route(pattern, async (r) => {
      if (!r.request().isNavigationRequest()) return r.fallback();
      asked[name] = (asked[name] ?? 0) + 1;
      if (asked[name] > 1) return r.fallback();
      await r.fetch();
      return r.fulfill({ status: 204 });
    });
  };
  await signIn(page);
  await stallFirst('dashboard', `${D}/tab/**`);
  await stallFirst('land', 'https://t*.u.lem.test/__lem/tab/land');
  const p = await shellAt(context, RES.a1);
  await live(p);
  expect(asked.dashboard, 'the bounce to /tab/<label> was not asked for again').toBeGreaterThanOrEqual(2);
  expect(asked.land, 'the bounce to the land page was not asked for again').toBeGreaterThanOrEqual(2);
  const st = await tabState();
  expect(st.requests.filter((r) => r.route === '/session' && r.method === 'POST'), 'asking again made a second exchange').toHaveLength(1);
  expect(st.exchanges.map((e) => ({ ok: e.ok, why: e.why })), 'asking again burnt or spent the code').toEqual([{ ok: true, why: '' }]);
});
