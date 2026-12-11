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
// The tab session: a landing code burnt, a re-key, sign-out and expiry,
// an unknown key, own tabs off, and the refusals (another window's message,
// no Web Locks, another resource's me).

import { expect, test, type Frame, type Page, type Request } from '@playwright/test';
import { D, RES, SECURE, U1, cpState, originOf, plant, setGlobalHooks, signIn, type Res } from '../lib/rt.ts';
import { confirm, hostOf, live, shellAt, tabRt as rt, tabState, watchRequests } from '../lib/tab-shell.ts';

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

const b64 = (n: number) => Buffer.from(Array.from({ length: n }, () => Math.floor(Math.random() * 256))).toString('base64url');

/** The app's content frame under the shell: its own origin, not Lem's paths. */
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

test('TS-04: a code that lands where no open started is burnt at once, and opens nothing', async ({ page, context }) => {
  await signIn(page);
  const host = await hostOf(RES.a1);
  const { code } = (await (await rt('mint', { host, binding: b64(32), open_id: b64(16) })).json()) as { code: string };
  const reqs = watchRequests(context);
  const p = await context.newPage();
  await p.goto(`https://${host}/__lem/tab/land#i=${b64(16)}&c=${code}`);
  await expect(p.getByTestId('tab-used')).toBeVisible();
  expect(new URL(p.url()).hash).toBe('');
  const st = await tabState();
  expect(st.exchanges, `${SECURE} the code was not burnt`).toEqual([expect.objectContaining({ proof: false, ok: false, why: 'no_record' })]);
  expect(st.rows, `${SECURE} a tab session was made`).toEqual([]);
  expect(labelRequests(reqs), `${SECURE} a frame was loaded`).toEqual([]);
  // Open again starts a fresh open of the user's own.
  await p.getByRole('button', { name: 'Open again' }).click();
  await confirm(p);
  await live(p);
});

test("TS-05: a code bound to another open, under this window's open ID, is refused; a doubled fragment is burnt", async ({ page, context }) => {
  await signIn(page);
  const host = await hostOf(RES.a1);
  // The bounce's fragment as the dashboard's page got it (it removes it
  // before anything else runs): the victim's open ID.
  await context.addInitScript(() => {
    if (location.pathname.startsWith('/tab/')) (window as unknown as { __rtHash: string }).__rtHash = location.hash;
  });
  // This window starts an open, held at the dashboard's confirm page: its record waits.
  const p = await shellAt(context, RES.a1, '/__lem/tab/start', U1, false);
  await expect(p.getByTestId('own-tab-confirm')).toBeVisible({ timeout: 30_000 });
  const hash = await p.evaluate(() => (window as unknown as { __rtHash: string }).__rtHash);
  const i = new URLSearchParams(hash.slice(1)).get('i') ?? '';
  expect(i).toMatch(/^[A-Za-z0-9_-]{22}$/);
  // Mallory's code, bound to her own o and key, under the victim's i.
  const { code } = (await (await rt('mint', { host, binding: b64(32), open_id: i })).json()) as { code: string };
  await p.goto(`https://${host}/__lem/tab/land#i=${i}&c=${code}`);
  await expect(p.getByTestId('tab-used')).toBeVisible();
  let st = await tabState();
  expect(st.exchanges.at(-1), `${SECURE} a code bound to another open was taken`).toEqual(expect.objectContaining({ proof: true, ok: false, why: 'binding' }));
  expect(st.rows, `${SECURE} a tab session was made from another open's code`).toEqual([]);
  // A doubled member: the fragment is not the CP's, the code is burnt.
  const second = (await (await rt('mint', { host, binding: b64(32), open_id: b64(16) })).json()) as { code: string };
  await p.goto(`https://${host}/__lem/tab/land#i=${b64(16)}&i=${b64(16)}&c=${second.code}`);
  await expect(p.getByTestId('tab-used')).toBeVisible();
  st = await tabState();
  expect(st.exchanges.at(-1), `${SECURE} a malformed landing was not burnt`).toEqual(expect.objectContaining({ proof: false, why: 'no_record' }));
});

test("TS-06: the shell takes no message from another window, and a frame reaches none of the shell's state", async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  const content = await appContent(p, RES.a1);
  const cid = (await cpState()).connections.at(-1)?.cid ?? '';
  const got = await content.evaluate(async (c) => {
    const out: string[] = [];
    // The app's own window (not the frame the shell holds), same origin:
    // the live connection's own cid, failed.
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
  expect(got, `${SECURE} the app reached the shell's document, storage or key store`).toEqual(['document refused', 'storage refused', 'no lem-tab']);
  await p.waitForTimeout(1000);
  await expect(p.getByTestId('tab-status'), `${SECURE} the shell took a state message from another window`).toHaveAttribute('data-status', 'open');
});

test('TS-07: an open in another window re-keys the tab session; a superseded key opens again and never clears', async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  const p1 = await shellAt(context, RES.a1);
  await live(p1);
  await plant(await appContent(p1, RES.a1), 'ts07');
  // The key this window's open made current, kept aside.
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
  // p1 was re-keyed (4000) and goes on with the current key.
  await expect.poll(async () => (await tabState()).rows[0]?.keys).toBe(2);
  await live(p1);
  // A window that closed between its exchange and its write: the record
  // names a superseded key. The reload asks, hears rekeyed twice, opens again.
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
  expect(clearsOf(reqs), `${SECURE} a re-key cleared the app`).toEqual([]);
  expect(await canaries(await appContent(p1, RES.a1)), `${SECURE} a re-key lost the app's data`).toContain('canary-ts07');
});

test('TS-08: signed out, the tab clears the app before it says so; expired keeps it', async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  await plant(await appContent(p, RES.a1), 'ts08');
  // Expired: kept.
  await rt('end', { state: 'expired' });
  await expect(p.getByTestId('tab-ended')).toHaveAttribute('data-end', 'expired');
  await expect(p.getByTestId('tab-ended')).toHaveText('Your Lem session ended');
  expect(clearsOf(reqs), `${SECURE} an expiry cleared the app`).toEqual([]);
  await p.getByRole('button', { name: 'Sign in' }).click();
  await confirm(p);
  await live(p);
  expect(await canaries(await appContent(p, RES.a1)), `${SECURE} an expiry lost the app's data`).toContain('canary-ts08');
  // Signed out: cleared, then said.
  expect((await page.request.post(`${D}/auth/logout`, { headers: { Origin: D } })).status()).toBe(204);
  await expect(p.getByTestId('tab-ended')).toHaveAttribute('data-end', 'signed_out', { timeout: 20_000 });
  await expect(p.getByTestId('tab-ended')).toHaveText('Signed out of Lem');
  expect(clearsOf(reqs).length, `${SECURE} a sign-out did not clear the app`).toBeGreaterThan(0);
  await signIn(page);
  await p.getByRole('button', { name: 'Sign in' }).click();
  await confirm(p);
  await live(p);
  expect(await canaries(await appContent(p, RES.a1)), `${SECURE} the app kept its data past a sign-out`).toEqual([]);
});

test('TS-09: a key no tab session holds clears, and the tab opens again', async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  await plant(await appContent(p, RES.a1), 'ts09');
  await rt('forget');
  await expect(p.getByTestId('tab-ended')).toHaveAttribute('data-end', 'unknown', { timeout: 20_000 });
  expect(clearsOf(reqs).length, `${SECURE} an unknown key did not clear the app`).toBeGreaterThan(0);
  await p.getByRole('button', { name: 'Open again' }).click();
  await confirm(p);
  await live(p);
  expect(await canaries(await appContent(p, RES.a1)), `${SECURE} the app kept its data past an unknown key`).toEqual([]);
});

test('TS-12: a browser without Web Locks is refused plainly, and asks nothing', async ({ page, context }) => {
  await signIn(page);
  await context.addInitScript(() => {
    if (location.hostname.startsWith('t')) Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined, configurable: true });
  });
  const p = await shellAt(context, RES.a1, '/__lem/tab/start', U1, false);
  await expect(p.getByTestId('tab-refused'), `${SECURE} the shell ran without Web Locks`).toContainText("can't open Lem in its own tab");
  expect(new URL(p.url()).pathname).toBe('/');
  expect((await tabState()).requests, `${SECURE} the refused shell asked the tab API`).toEqual([]);
});

test("TS-14: a tab session that names another resource is refused: the frame is only ever this host's own", async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  // The tab session at app one's host answers me for app two, of the same
  // user and machine: another core than this host's.
  await rt('me-lie', { machine: RES.a2.machine, resource: RES.a2.id });
  const p = await shellAt(context, RES.a1);
  await expect(p.getByTestId('tab-failed'), `${SECURE} the shell took another resource's me`).toHaveText(
    "This tab doesn't match what it was opened for. Open it again from Workspaces.",
    { timeout: 30_000 },
  );
  await p.waitForTimeout(1000);
  expect(labelRequests(reqs), `${SECURE} a frame was loaded for another resource`).toEqual([]);
  await expect(p.locator('iframe')).toHaveCount(0);
});

test('TS-17: own tabs switched off and on again: a 404 clears nothing, the tab says so and comes back with its data', async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  await plant(await appContent(p, RES.a1), 'ts17');
  // Off: every tab API route answers not_found, the nonce route first.
  await rt('off', { off: true });
  await p.reload();
  // Whichever comes first: what the tab says, or a clear (which it must
  // never make for a 404).
  const failed = p.getByTestId('tab-failed');
  await expect.poll(async () => clearsOf(reqs).length > 0 || (await failed.isVisible()), { timeout: 30_000 }).toBe(true);
  expect(clearsOf(reqs), `${SECURE} a 404 from the tab API cleared the app`).toEqual([]);
  await expect(failed).toHaveText("This tab isn't available right now. It tries again by itself.");
  // On again: it asks again by itself, with the key it kept.
  await rt('off', { off: false });
  await live(p);
  expect(clearsOf(reqs), `${SECURE} a 404 from the tab API cleared the app`).toEqual([]);
  expect(await canaries(await appContent(p, RES.a1)), `${SECURE} switching own tabs off lost the app's data`).toContain('canary-ts17');
});

// The dashboard and a t host both send COOP same-origin, so each bounce
// between them switches browsing context groups, and WebKit sometimes
// never commits such a navigation: the server answers, the old page stays
// (WebKit bug 327297). Each bounce asks again while its page stays
// (lib/replace.ts). Here the first request of each reaches the fake CP,
// which answers it, and the page is then given a 204: the old page stays,
// as in the stall. Asking again must spend nothing: one exchange, no burn.
test('TS-20: a bounce the browser never finishes is asked for again, to the dashboard and to the land page, and spends nothing', async ({ page, context }) => {
  const asked: Record<string, number> = {};
  const stallFirst = async (name: string, pattern: string) => {
    asked[name] = 0;
    await context.route(pattern, async (r) => {
      if (!r.request().isNavigationRequest()) return r.fallback();
      asked[name] = (asked[name] ?? 0) + 1;
      if (asked[name] > 1) return r.fallback();
      // The CP serves it, as in the stall; the browser does not show it.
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
  expect(st.requests.filter((r) => r.route === '/session' && r.method === 'POST'), `${SECURE} asking again made a second exchange`).toHaveLength(1);
  expect(st.exchanges.map((e) => ({ ok: e.ok, why: e.why })), `${SECURE} asking again burnt or spent the code`).toEqual([{ ok: true, why: '' }]);
});
