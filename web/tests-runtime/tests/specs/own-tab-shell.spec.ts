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

import { expect, test, type BrowserContext, type Frame, type Page, type Request } from '@playwright/test';
import { D, RES, SECURE, U1, U2, coreOf, cpState, hostLog, originOf, plant, setGlobalHooks, signIn, type Res } from '../lib/rt.ts';
import { hookContext } from '../lib/term-hook.ts';

interface TabState {
  revokes: string[];
  exchanges: { host: string; proof: boolean; ok: boolean; why: string }[];
  requests: { host: string; route: string; method: string; auth: boolean; site: string | null; cookie: boolean }[];
  auths: { host: string; ok: boolean }[];
  pushes: { host: string; copy: string }[];
  secrets: string[];
  rows: { host: string; state: string; keys: number; current: string; sockets: number; copy: string; user: string }[];
  codes: { host: string; spent: boolean; i: string }[];
}

interface ToFrame {
  origin: string;
  data: Record<string, unknown> & { t?: string };
}

const tabOf = async (r: Res, user = U1) => `https://t${await coreOf(r, user)}.u.lem.test`;
const hostOf = async (r: Res, user = U1) => (await tabOf(r, user)).slice('https://'.length);

async function tabState(): Promise<TabState> {
  return (await (await fetch(`${D}/__rt/tab/state`)).json()) as TabState;
}

async function rt(path: string, body: unknown = {}): Promise<Response> {
  const r = await fetch(`${D}/__rt/tab/${path}`, { method: 'POST', body: JSON.stringify(body) });
  expect(r.status).toBeLessThan(300);
  return r;
}

const b64 = (n: number) => Buffer.from(Array.from({ length: n }, () => Math.floor(Math.random() * 256))).toString('base64url');

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

/** Everything the shell posts to a resource frame, as the frame receives
 * it (an init script in every a and r frame of the context). */
async function watchFrames(context: BrowserContext): Promise<ToFrame[]> {
  const seen: ToFrame[] = [];
  await context.exposeBinding('__rtToFrame', (_src, m: ToFrame) => {
    seen.push(m);
  });
  await context.addInitScript(() => {
    if (!/^[ar][a-z2-7]{20}\./.test(location.hostname)) return;
    window.addEventListener(
      'message',
      (e) => {
        if (!/^https:\/\/t[a-z2-7]{20}\./.test(e.origin)) return;
        const report = (window as unknown as { __rtToFrame?: (v: unknown) => void }).__rtToFrame;
        report?.({ origin: e.origin, data: e.data as unknown });
      },
      true,
    );
  });
  return seen;
}

/** A request's headers as sent, all of them where the engine gives them
 * (WebKit's allHeaders never settles for some requests a service worker
 * or a frame made: then the headers the page set). */
async function headersOf(r: Request): Promise<Record<string, string>> {
  const late = new Promise<Record<string, string>>((resolve) => setTimeout(() => resolve(r.headers()), 3000));
  return Promise.race([r.allHeaders(), late]);
}

/** Every request of the context, kept. */
function watchRequests(context: BrowserContext): Request[] {
  const all: Request[] = [];
  context.on('request', (r) => all.push(r));
  return all;
}

/** The dashboard's confirm page (no Workspace intent came): its armed Open. */
async function confirm(p: Page): Promise<void> {
  const card = p.getByTestId('own-tab-confirm');
  await expect(card).toBeVisible({ timeout: 30_000 });
  // Playwright waits while Open is aria-disabled (unarmed), then presses it.
  // The arming may still refuse that press (a focus or blur the engine
  // delivers as Playwright activates the page restarts the wait;
  // lib/arming.ts): the page then stays, says "Not ready yet" for a moment,
  // and Open is pressed again once it says Open.
  const open = card.getByRole('button', { name: 'Open', exact: true });
  for (let i = 0; i < 3; i++) {
    await open.click({ timeout: 15_000 });
    try {
      await p.waitForURL((u) => !u.pathname.startsWith('/tab/'), { timeout: 5_000 });
      return;
    } catch {
      if (!(await card.isVisible())) return;
    }
  }
  throw new Error('the confirm page did not leave /tab/ after three armed presses');
}

/** A shell page at path on r's t host, as a bookmark or the Workspace's
 * start would load it, through the dashboard's confirm page. */
async function shellAt(context: BrowserContext, r: Res, path = '/__lem/tab/start', user = U1, through = true): Promise<Page> {
  const p = await context.newPage();
  await p.goto(`${await tabOf(r, user)}${path}`);
  if (through) await confirm(p);
  return p;
}

/** The bar is up and the connection open. */
async function live(p: Page): Promise<void> {
  await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 30_000 });
  await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
}

/** The app's content frame under the shell: its own origin, not Lem's paths. */
async function appContent(p: Page, r: Res): Promise<Frame> {
  const origin = await originOf(r);
  await expect.poll(() => p.frames().some((f) => f.url().startsWith(origin) && !f.url().includes('/__bb/')), { timeout: 20_000 }).toBe(true);
  const f = p.frames().find((x) => x.url().startsWith(origin) && !x.url().includes('/__bb/'));
  if (f === undefined) throw new Error('no content frame');
  return f;
}

/** Sharing on, and u1's terminal share as the dashboard lists it to its
 * grantee (the fake does not serve the sharing routes): the confirm page
 * waits for its own look at it. */
async function guestOf(context: BrowserContext, of: Res = RES.termA, role = 'terminal.typist', share = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1'): Promise<void> {
  await context.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    // An app's share shows only where apps are shared (GET /v1/me app_sharing).
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), sharing: true, ...(of.id.startsWith('app_') ? { app_sharing: true } : {}) } });
  });
  await context.route(`${D}/v1/shares`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"shares":[]}' }));
  await context.route(`${D}/v1/shared`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        shares: [
          {
            id: share,
            machine_id: of.machine,
            machine_alias: 'alpha',
            resource: of.id,
            resource_label: of.label,
            role,
            state: 'active',
            lifetime: 86_400,
            created_at: Date.now() - 3_600_000,
            invite_expires_at: Date.now() + 86_400_000,
            not_after: Date.now() + 3_600_000,
            owner_id: U1,
            owner_name: 'Ada',
            owner_provider: 'Google',
          },
        ],
        invitations_total: 0,
      }),
    }),
  );
}

const canaries = (f: Frame) => f.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('canary-')));
const clearsOf = (all: Request[]) => all.filter((r) => new URL(r.url()).pathname === '/__bb/clear');
const labelRequests = (all: Request[]) => all.filter((r) => /^[ar][a-z2-7]{20}\./.test(new URL(r.url()).host));

/** No secret the fake issued or was sent (codes, read tokens, nonces, key
 * thumbprints, open secrets, signatures) is in what the frames received. */
async function noSecretPosted(toFrame: ToFrame[], what: string): Promise<void> {
  const { secrets } = await tabState();
  expect(secrets.length).toBeGreaterThan(0);
  const text = JSON.stringify(toFrame);
  for (const s of secrets) expect(text.includes(s), `${SECURE} a tab secret was posted to the ${what} frame`).toBe(false);
}

test('TS-01: an owner opens an app in its own tab: one way in, the bar, the frame, the address /', async ({ page, context }) => {
  const reqs = watchRequests(context);
  const toFrame = await watchFrames(context);
  await signIn(page);
  const t0 = Date.now();
  const p = await shellAt(context, RES.a1);
  await live(p);
  expect(new URL(p.url()).pathname + new URL(p.url()).search + new URL(p.url()).hash, `${SECURE} the tab's address is not /`).toBe('/');
  // The user's own: no mark at all, as in the Workspace.
  await expect(p.getByTestId('tab-shared-mark'), `${SECURE} the user's own app was marked shared`).toHaveCount(0);
  await expect(p.getByTestId('guest-marker'), `${SECURE} the user's own app was marked shared`).toHaveCount(0);
  await expect(p.getByTestId('tab-resource')).toHaveText('app one');
  await expect(p.getByTestId('tab-machine')).toHaveText('alpha');
  await expect(p.getByTestId('tab-account')).toHaveText('Ada');
  await expect(p).toHaveTitle('app one · alpha');
  const ws = p.getByTestId('tab-workspace');
  await expect(ws).toHaveText('Workspaces');
  await expect(ws).toHaveAttribute('href', `${D}/workspace?m=${RES.a1.machine}&r=${RES.a1.id}`);
  await expect(ws).toHaveAttribute('target', '_blank');
  await expect(ws, `${SECURE} the Workspaces link keeps an opener`).toHaveAttribute('rel', 'noopener noreferrer');
  // The frame, as the dashboard frames an app: its sandbox, clipboard-write only.
  const frame = p.locator('iframe[title="App: app one"]');
  await expect(frame).toHaveAttribute('allow', 'clipboard-write; fullscreen');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals');
  await expect(frame).toHaveAttribute('src', `${await originOf(RES.a1)}/__bb/start`);
  await expect.poll(async () => (await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id).map((l) => l.path), { timeout: 20_000 }).toContain('/');
  const st = await tabState();
  expect(st.exchanges).toEqual([expect.objectContaining({ proof: true, ok: true })]);
  expect(st.rows).toEqual([expect.objectContaining({ host: await hostOf(RES.a1), state: 'live', keys: 1 })]);
  // OT-07: no secret leaves the t origin's own API, and no cookie or
  // referrer goes to it.
  const t = await hostOf(RES.a1);
  const sent = await Promise.all(reqs.map(async (r) => ({ r, h: await headersOf(r) })));
  for (const { r, h } of sent) {
    const u = new URL(r.url());
    u.hash = '';
    if (u.host === t && u.pathname.startsWith('/__lem/tab/')) {
      if (r.resourceType() === 'fetch') expect(h.referer, `${SECURE} the tab API was sent a referrer`).toBeUndefined();
      continue;
    }
    const seen = `${u.href} ${JSON.stringify(h)} ${r.postData() ?? ''}`;
    for (const s of st.secrets) expect(seen.includes(s), `${SECURE} a tab secret went to ${u.host}${u.pathname}`).toBe(false);
  }
  for (const r of st.requests) expect(r.cookie, `${SECURE} a cookie reached the tab API`).toBe(false);
  // Nothing posted to the frame carries a token, key, signature, nonce, code or secret.
  expect(toFrame.length).toBeGreaterThan(0);
  await noSecretPosted(toFrame, 'app');
  const init = toFrame.find((m) => m.data.t === 'init');
  expect(Object.keys(init?.data ?? {}).sort()).toEqual(['kind', 'machine_id', 'resource_id', 't', 'upstream', 'user_id', 'v']);
  for (const m of toFrame) expect(m.origin).toBe(await tabOf(RES.a1));
});

test('TS-02: a terminal in its own tab takes no path, and its frame is told nothing secret', async ({ page, context }) => {
  const toFrame = await watchFrames(context);
  await signIn(page);
  const p = await shellAt(context, RES.termA, '/some/path?x=1#y');
  await live(p);
  await expect(p.getByTestId('tab-interstitial')).toHaveCount(0);
  expect(new URL(p.url()).pathname).toBe('/');
  const init = toFrame.find((m) => m.data.t === 'init');
  expect(init?.data.path, `${SECURE} a terminal was given a path`).toBeUndefined();
  expect(init?.data.copy).toBe(false);
  expect(init?.data.copy_off).toBeUndefined();
  // Whatever the shell posts while the tab is up, not only at its start.
  await p.waitForTimeout(2000);
  await noSecretPosted(toFrame, 'terminal');
  await expect(p.locator('iframe[title="Terminal: shell"]')).toHaveAttribute('allow', 'clipboard-write');
});

/** An armed button's refusal ("Not ready yet", lib/arming.ts) is over. */
async function refusalOver(button: ReturnType<Page['locator']>): Promise<void> {
  await expect(button.locator('[data-said]')).toHaveAttribute('data-said', 'label', { timeout: 5000 });
}

test('TS-03: a link to an app path waits for an armed click; nothing reaches the app before it', async ({ page, context }) => {
  const reqs = watchRequests(context);
  await signIn(page);
  const t0 = Date.now();
  const a1 = new URL(await originOf(RES.a1)).host;
  const p = await shellAt(context, RES.a1, '/whoami?ts03=1#frag');
  const gate = p.getByTestId('tab-interstitial');
  await expect(gate, `${SECURE} a link's path went on without the interstitial`).toBeVisible({ timeout: 30_000 });
  expect(new URL(p.url()).pathname + new URL(p.url()).search + new URL(p.url()).hash, `${SECURE} the address kept the link`).toBe('/');
  await expect(p.getByTestId('tab-path')).toHaveText('/whoami?ts03=1');
  // Pressed at once, and double-clicked: nothing (forced: Playwright would
  // otherwise wait for the armed button, aria-disabled until then).
  // By its arm, not its label: a refused press relabels it "Not ready yet".
  const open = p.locator('[data-arm="tab-open"]');
  await expect(open).toHaveAccessibleName('Open this page');
  await open.click({ force: true });
  await p.waitForTimeout(200);
  await expect(gate, `${SECURE} the interstitial took a click before it was armed`).toBeVisible({ timeout: 1000 });
  await open.dblclick({ force: true, timeout: 2000 });
  await p.waitForTimeout(400);
  await expect(gate, `${SECURE} the interstitial took a double click before it was armed`).toBeVisible({ timeout: 1000 });
  expect(reqs.filter((r) => new URL(r.url()).host === a1), `${SECURE} the app's origin was asked before the click`).toEqual([]);
  expect((await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id), `${SECURE} the app was reached before the click`).toEqual([]);
  // Armed: one click opens the page, path and query, never the fragment.
  // Once the refused presses' "Not ready yet" is over: its end starts the
  // wait again (lib/arming.ts), and a click begun before it and ending
  // after counts for nothing. Then the click waits for the arm
  // (aria-disabled). Firefox's click spans the label's end when timed by
  // the clock alone.
  await refusalOver(open);
  await open.click();
  await live(p);
  await expect.poll(async () => (await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id).map((l) => l.path), { timeout: 20_000 }).toContain('/whoami?ts03=1');
});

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

test('TS-10: program copy pushed to a terminal tab only ever goes down', async ({ page, context }) => {
  const toFrame = await watchFrames(context);
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  await p.getByTestId('tab-more').click();
  await expect(p.getByTestId('tab-program-copy')).toBeVisible();
  await rt('copy', { copy: 'off' });
  await expect.poll(() => toFrame.filter((m) => m.data.t === 'copy').map((m) => m.data)).toEqual([{ v: 1, t: 'copy', allow: false, off: true }]);
  await expect(p.getByTestId('tab-program-copy')).toHaveCount(0);
  // A push that would raise it (the CP never sends one) changes nothing.
  await rt('copy', { copy: 'ask', raise: true });
  await p.waitForTimeout(1000);
  expect(toFrame.filter((m) => m.data.t === 'copy').length, `${SECURE} a push raised program copy`).toBe(1);
  await expect(p.getByTestId('tab-program-copy')).toHaveCount(0);
});

test("TS-10b: the bar's Program copy switch pauses the terminal's copy and gives it back", async ({ page, context }) => {
  const toFrame = await watchFrames(context);
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  await p.getByTestId('tab-more').click();
  const sw = p.getByTestId('tab-more-panel').getByRole('switch', { name: 'Program copy' });
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  const copies = () => toFrame.filter((m) => m.data.t === 'copy').map((m) => m.data);
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await expect.poll(copies).toEqual([{ v: 1, t: 'copy', allow: false, paused: true }]);
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await expect.poll(copies).toEqual([
    { v: 1, t: 'copy', allow: false, paused: true },
    { v: 1, t: 'copy', allow: false },
  ]);
  // Off pushed while paused: the switch goes, and nothing says allow.
  await sw.click();
  await rt('copy', { copy: 'off' });
  await expect(p.getByTestId('tab-program-copy')).toHaveCount(0);
  await expect.poll(() => copies().at(-1)).toEqual({ v: 1, t: 'copy', allow: false, off: true, paused: true });
  expect(copies().some((m) => m.allow === true), `${SECURE} the Program copy switch said allow`).toBe(false);
});

/** The account's floor on a phone: its cap, less half a pixel for the
 * engines' rounding (ADR-0014 §7.1). */
const ACCOUNT_FLOOR = 63.5;

/** A sharer's name at its longest: the wire's owner_name holds 128
 * characters (tab.me.response). */
const OWNER_LONG = 'Alexandria Montgomery-Featherstonehaugh '.repeat(4).slice(0, 127) + 'z';

/** The bar's row: its height, whether anything wraps below it or leaves
 * the screen, the page's sideways scroll; and each named part's box, and
 * whether its words are cut. The live bar's, or another (the
 * interstitial's). */
async function measureBar(p: Page, ids: string[] = [], which = 'tab-bar') {
  return p.evaluate(([ids, which]) => {
    const bar = document.querySelector(`[data-testid="${which}"]`) as HTMLElement;
    const w = document.documentElement.clientWidth;
    const b = bar.getBoundingClientRect();
    const kids = [...bar.querySelectorAll(':scope > *, [data-testid="tab-bar-right"] > *')]
      .map((e) => e.getBoundingClientRect())
      .filter((r) => r.width > 0);
    const parts: Record<string, { left: number; right: number; width: number; cut: boolean }> = {};
    for (const id of ids) {
      const e = bar.querySelector(`[data-testid="${id}"]`);
      if (!(e instanceof HTMLElement)) continue;
      const r = e.getBoundingClientRect();
      parts[id] = { left: r.left, right: r.right, width: r.width, cut: e.scrollWidth > e.clientWidth + 0.5 };
    }
    return {
      w,
      bar: b.height,
      out: kids.filter((r) => r.left < 0 || r.right > w + 0.5).length,
      // A second row: anything below the bar's own box.
      below: kids.filter((r) => r.bottom > b.bottom + 0.5 || r.top < b.top - 0.5).length,
      sideways: document.documentElement.scrollWidth > w,
      parts,
    };
  }, [ids, which] as const);
}

test("TS-10c: on a phone the bar is one row as tall as the desktop's; More holds Program copy and Workspaces; the account stays in the bar", async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  const shots = process.env.RT_SCREENS === '1';
  const measure = () => measureBar(p);
  await p.setViewportSize({ width: 1280, height: 720 });
  await p.waitForTimeout(200);
  const wide = await measure();
  await expect(p.getByTestId('tab-shared-mark'), `${SECURE} the user's own tab carries the whose mark at 1280 px`).toHaveCount(0);
  if (shots) await p.screenshot({ path: './results/screens/tab-bar-1280.png', clip: { x: 0, y: 0, width: 1280, height: 200 } });
  for (const width of [390, 320]) {
    await p.setViewportSize({ width, height: 844 });
    await p.waitForTimeout(200);
    const m = await measure();
    console.log(`the tab bar at ${width} px: ${m.bar} px tall (desktop ${wide.bar} px)`);
    expect(m.bar, `the bar at ${width} px is not the desktop's height`).toBe(wide.bar);
    expect(m.below, `the bar wraps at ${width} px`).toBe(0);
    expect(m.out, `a bar control is off the screen at ${width} px`).toBe(0);
    expect(m.sideways, `the tab page scrolls sideways at ${width} px`).toBe(false);
    await expect(p.getByTestId('tab-shared-mark'), `${SECURE} the user's own tab carries the whose mark at ${width} px`).toHaveCount(0);
    // [secure] whose and which, and the account, are in the bar itself.
    for (const id of ['tab-resource', 'tab-account', 'tab-status']) {
      await expect(p.getByTestId(id), `${SECURE} ${id} is not shown at ${width} px`).toBeVisible();
    }
    await expect(p.getByTestId('tab-workspace')).toBeHidden();
    await expect(p.getByTestId('tab-status')).toHaveText(/^(direct|relayed|relay only)$/i, { useInnerText: true });
    if (shots) await p.screenshot({ path: `./results/screens/tab-bar-${width}-closed.png`, clip: { x: 0, y: 0, width, height: 260 } });
    await p.getByTestId('tab-more').click();
    const panel = p.getByTestId('tab-more-panel');
    await expect(panel.getByText('Program copy', { exact: true }), `the switch's label at ${width} px`).toBeVisible();
    await expect(panel.getByRole('switch', { name: 'Program copy' })).toBeVisible();
    const link = panel.getByTestId('tab-more-workspace');
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', `${D}/workspace?m=${RES.termA.machine}&r=${RES.termA.id}`);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link, `${SECURE} More's Workspaces link keeps an opener`).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(panel.getByTestId('tab-more-account')).toHaveText('Ada');
    const box = await panel.boundingBox();
    expect(box !== null && box.x >= 0 && box.x + box.width <= width + 0.5, `More's panel leaves the screen at ${width} px`).toBe(true);
    if (shots) await p.screenshot({ path: `./results/screens/tab-bar-${width}-open.png`, clip: { x: 0, y: 0, width, height: 260 } });
    await p.keyboard.press('Escape');
    await expect(panel).toBeHidden();
  }
});

// A guest's row has the most to hold: the whose mark, by whom, and long
// names. At 1280, 390 and 320 px it is one row on the screen; the whose
// mark, an icon mark, is there, whole and named in full, the resource keeps
// a width that says which, and the account and More are on the screen
// (ADR-0014 §7.1). Its words: a tooltip on hover, a panel on a press.
for (const role of ['terminal.typist', 'terminal.viewer'] as const) {
  test(`TS-10d: a guest's bar, long names, ${role}: one row; the whose mark there at every width, whole and named; the resource named, the account and More on the screen`, async ({ page, context }) => {
    await guestOf(context);
    await rt('me-names', { role, owner_name: OWNER_LONG, resource_label: 'production-database-maintenance-shell', account_name: 'Bartholomew Fitzgerald-Wolcott' });
    await rt('presence', { attached_by: [{ user_id: U1, mode: 'control', name: 'Alexandria' }] });
    await signIn(page, 'u2');
    const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
    await live(p);
    const word = role === 'terminal.viewer' ? 'View only' : 'Can type';
    // Lem's words and the role first, the sharer's name last (S2-1).
    const words = `Shared with you · ${word} · by ${OWNER_LONG}`;
    const short = role.split('.')[1];
    await p.setViewportSize({ width: 1280, height: 720 });
    await p.waitForTimeout(200);
    const wide = await measureBar(p);
    const shots = process.env.RT_SCREENS === '1';
    const mark = p.getByTestId('tab-shared-mark');
    for (const width of [1280, 390, 320]) {
      const phone = width < 640;
      await p.setViewportSize({ width, height: phone ? 844 : 720 });
      await p.waitForTimeout(200);
      const ids = ['tab-shared-mark', 'tab-role-mark', 'tab-resource', 'tab-status', 'tab-account', ...(phone ? ['tab-more'] : [])];
      const m = await measureBar(p, ids);
      console.log(`a guest's bar at ${width} px (${role}): ${JSON.stringify(m.parts)}`);
      expect(m.bar, `the bar at ${width} px is not the desktop's height`).toBe(wide.bar);
      expect(m.below, `the bar wraps at ${width} px`).toBe(0);
      expect(m.out, `${SECURE} a bar control (the whose mark, the account, More) is off the screen at ${width} px`).toBe(0);
      expect(m.sideways, `the tab page scrolls sideways at ${width} px`).toBe(false);
      for (const id of ids) {
        const part = m.parts[id];
        expect(part, `${SECURE} ${id} is not in the bar at ${width} px`).toBeDefined();
        expect(part !== undefined && part.width > 0 && part.left >= 0 && part.right <= m.w + 0.5, `${SECURE} ${id} is not on the screen at ${width} px`).toBe(true);
      }
      // The whose mark: Lem's, whole (both icons), named by the words in full.
      await expect(mark, `${SECURE} the whose mark at ${width} px`).toBeVisible();
      await expect(p.getByRole('button', { name: words }), `${SECURE} the whose mark is not named in full at ${width} px`).toBeVisible();
      expect(m.parts['tab-shared-mark']?.cut, `${SECURE} the whose mark is cut at ${width} px`).toBe(false);
      expect(m.parts['tab-role-mark']?.width ?? 0, `${SECURE} the role's icon is cut at ${width} px`).toBeGreaterThanOrEqual(13.5);
      const inMark = await mark.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const i = el.querySelector('[data-testid="tab-role-mark"]')?.getBoundingClientRect();
        return i !== undefined && i.left >= r.left && i.right <= r.right;
      });
      expect(inMark, `${SECURE} the role's icon is outside the whose mark at ${width} px`).toBe(true);
      // Drawn, not only there: opaque, in its tint (toBeVisible passes opacity 0).
      const look = await mark.evaluate((el) => {
        const cs = getComputedStyle(el);
        let o = 1;
        for (let e: Element | null = el; e !== null; e = e.parentElement) o *= Number(getComputedStyle(e).opacity);
        return { o, bg: cs.backgroundColor, color: cs.color, visibility: cs.visibility };
      });
      expect(look.o, `${SECURE} the whose mark is see-through at ${width} px`).toBeGreaterThanOrEqual(0.8);
      expect(look.bg, `${SECURE} the whose mark has no tint at ${width} px`).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(look.color, `${SECURE} the whose mark's icons are not drawn at ${width} px`).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(look.visibility).toBe('visible');
      // No words in the row: the owner's and the role's are the mark's.
      await expect(p.getByTestId('guest-marker')).toHaveCount(0);
      await expect(p.getByTestId('tab-owner')).toHaveCount(0);
      // ADR-0014 §7.1: never below 48 px (half a pixel for the engines' rounding).
      expect(m.parts['tab-resource']?.width ?? 0, `${SECURE} the resource's name is cut below 48 px at ${width} px`).toBeGreaterThanOrEqual(47.5);
      await expect(p.getByTestId('tab-account'), `${SECURE} the account at ${width} px`).toBeVisible();
      // Cut, never narrower than its cap: its first letters say who is signed in.
      expect(m.parts['tab-account']?.width ?? 0, `${SECURE} the account is narrower than its cap at ${width} px`).toBeGreaterThanOrEqual(ACCOUNT_FLOOR);
      // A hover: the words, in the shell's own page, over the frame, on the
      // screen; the role's words drawn inside it however long the sharer's
      // name (S2-1, S3-5).
      if (!phone && shots) await p.screenshot({ path: `./results/screens/shared-mark-${short}-${width}-closed.png`, clip: { x: 0, y: 0, width, height: 200 } });
      await mark.hover();
      const tip = p.getByTestId('tab-shared-tip');
      await expect(tip).toBeVisible();
      await expect(p.getByRole('tooltip'), `${SECURE} the tooltip's words, Lem's and the role first, at ${width} px`).toHaveText(words);
      const drawn = await tip.evaluate((el) => {
        const t = el.getBoundingClientRect();
        const role = el.querySelector('[data-testid="tab-shared-tip-role"]');
        const range = document.createRange();
        if (role !== null) range.selectNodeContents(role);
        const r = range.getBoundingClientRect();
        return { tip: { left: t.left, right: t.right }, role: { left: r.left, right: r.right, width: r.width } };
      });
      console.log(`the tooltip at ${width} px: ${JSON.stringify(drawn)}`);
      expect(drawn.role.width, `${SECURE} the role's words are not in the tooltip at ${width} px`).toBeGreaterThan(0);
      expect(drawn.role.left >= drawn.tip.left && drawn.role.right <= drawn.tip.right + 0.5, `${SECURE} the sharer's name pushed the role's words out of the tooltip at ${width} px`).toBe(true);
      expect(drawn.tip.left >= 0 && drawn.tip.right <= width + 0.5, `the tooltip leaves the screen at ${width} px`).toBe(true);
      if (!phone) {
        const tipBox = await tip.boundingBox();
        const barBox = await p.getByTestId('tab-bar').boundingBox();
        expect(tipBox !== null && barBox !== null && tipBox.y >= barBox.y + barBox.height - 0.5, 'the tooltip is not below the bar').toBe(true);
        // Drawn on top: what is at its point is it (it takes no pointer
        // events, so it is asked for them for the look alone).
        const top = await tip.evaluate((el) => {
          const r = el.getBoundingClientRect();
          (el as HTMLElement).style.pointerEvents = 'auto';
          const hit = document.elementFromPoint(r.left + 4, r.top + r.height / 2)?.closest('[data-testid="tab-shared-tip"]') === el;
          (el as HTMLElement).style.pointerEvents = '';
          return hit;
        });
        expect(top, 'the tooltip is under the frame').toBe(true);
        if (shots) await p.screenshot({ path: `./results/screens/shared-mark-${short}-${width}-hover.png`, clip: { x: 0, y: 0, width: 800, height: 200 } });
      }
      // Off it, along the bar: gone.
      await p.mouse.move(width - 100, 16);
      await expect(tip).toBeHidden();
      if (!phone) continue;
      // The connection: its dot alone, no pill; named in full; pressed
      // anywhere in a 32 px square round it.
      const chip = await p.getByTestId('tab-status').evaluate((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const at = (x: number, y: number) => document.elementFromPoint(x, y)?.closest('[data-testid="tab-status"]') === el;
        const hits = [at(cx - 15, cy), at(cx + 15, cy), at(cx, cy - 15), at(cx, cy + 15)];
        return { border: cs.borderTopColor, bg: cs.backgroundColor, h: r.height, hits };
      });
      expect(chip.border, `a pill's border round the dot at ${width} px`).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(chip.bg, `a pill's background round the dot at ${width} px`).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(chip.hits, `the dot's press area is under 32 px at ${width} px`).toEqual([true, true, true, true]);
      await expect(p.getByRole('button', { name: 'Connected · relayed' }).or(p.getByRole('button', { name: 'Connected · direct' }))).toBeVisible();
      // The mark's own press area: the bar's height.
      const pressH = await mark.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        return [cy - 15, cy + 15].map((y) => document.elementFromPoint(cx, y)?.closest('[data-testid="tab-shared-mark"]') === el);
      });
      expect(pressH, `the whose mark's press area is under 32 px tall at ${width} px`).toEqual([true, true]);
      if (shots) {
        // At rest: no focus ring left from the last width's Escape.
        await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await p.screenshot({ path: `./results/screens/shared-mark-${short}-${width}-closed.png`, clip: { x: 0, y: 0, width, height: 300 } });
      }
      // A press (a phone has no hover): the words in full.
      await mark.click();
      const said = p.getByRole('group', { name: 'Shared with you' });
      await expect(said).toBeVisible();
      await expect(said).toContainText('Shared with you');
      await expect(said.getByTestId('tab-shared-owner')).toContainText('by Alexandria Montgomery');
      await expect(said.getByTestId('tab-shared-machine')).toHaveText('alpha');
      await expect(said.getByTestId('tab-shared-role')).toHaveText(word);
      const sb = await said.boundingBox();
      expect(sb !== null && sb.x >= 0 && sb.x + sb.width <= width + 0.5, `the whose mark's panel leaves the screen at ${width} px`).toBe(true);
      if (shots) await p.screenshot({ path: `./results/screens/shared-mark-${short}-${width}-open.png`, clip: { x: 0, y: 0, width, height: 300 } });
      await p.keyboard.press('Escape');
      await expect(said).toBeHidden();
      await p.getByTestId('tab-more').click();
      const panel = p.getByTestId('tab-more-panel');
      await expect(panel.getByTestId('tab-more-account')).toHaveText('Bartholomew Fitzgerald-Wolcott');
      await expect(panel.getByTestId('tab-more-owner')).toContainText('by Alexandria Montgomery');
      await expect(panel.getByTestId('tab-more-machine')).toHaveText(`alpha · ${word}`);
      await expect(panel.getByTestId('tab-presence-line')).toContainText('Alexandria');
      await expect(panel.getByRole('switch'), `${SECURE} a guest's More offers program copy`).toHaveCount(0);
      const box = await panel.boundingBox();
      expect(box !== null && box.x >= 0 && box.x + box.width <= width + 0.5, `More's panel leaves the screen at ${width} px`).toBe(true);
      await p.keyboard.press('Escape');
      await expect(panel).toBeHidden();
    }
  });
}

// A phone has no hover: a tap on the whose mark opens its panel, and no
// tooltip comes, then or after (a touch's compatibility mouse events
// included).
test.describe('the whose mark, by touch', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (README, Skips)');
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("TS-10g: a tap on a guest's whose mark opens its panel, and shows no tooltip", async ({ page, context }) => {
    await guestOf(context);
    await signIn(page, 'u2');
    const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
    await live(p);
    const mark = p.getByTestId('tab-shared-mark');
    await mark.tap();
    await expect(p.getByTestId('tab-shared-panel')).toBeVisible();
    await expect(p.getByRole('tooltip'), 'a tap showed the tooltip').toHaveCount(0);
    await p.getByTestId('tab-shared-backdrop').tap({ position: { x: 200, y: 400 } });
    await p.waitForTimeout(300);
    await expect(p.getByTestId('tab-shared-panel')).toBeHidden();
    // A touch has no leave: a tooltip it raised would stay over the frame.
    await expect(p.getByRole('tooltip'), `${SECURE} the tooltip came after a tap, and stays over the frame`).toHaveCount(0);
  });
});

// The interstitial's bar is the live bar's marks (§7.1), the role's icon
// with them: on a phone it keeps the live bar's rules, so a guest with long
// names still sees whose it is and who they are, and both buttons.
test("TS-10f: a guest's interstitial on a phone, long names: the whose mark whole, the account and both buttons on the screen", async ({ page, context }) => {
  await guestOf(context, RES.a1, 'app.user', 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S2');
  await rt('me-names', { role: 'app.user', owner_name: 'Alexandria Montgomery-Featherstonehaugh', resource_label: 'production-billing-dashboard', account_name: 'Bartholomew Fitzgerald-Wolcott' });
  await signIn(page, 'u2');
  const p = await shellAt(context, RES.a1, '/whoami?ts10f=1', U2);
  await expect(p.getByTestId('tab-interstitial')).toBeVisible({ timeout: 30_000 });
  // Where the user decides: Lem's words, never only the icon mark.
  await expect(p.getByTestId('guest-marker'), `${SECURE} a guest's interstitial is not marked in words`).toHaveText('Shared with you');
  await expect(p.getByTestId('tab-shared-mark')).toHaveCount(0);
  const ids = ['guest-marker', 'tab-role-mark', 'tab-resource', 'tab-account'];
  for (const width of [360, 320]) {
    await p.setViewportSize({ width, height: 844 });
    await p.waitForTimeout(200);
    const m = await measureBar(p, ids, 'tab-interstitial-bar');
    console.log(`a guest's interstitial at ${width} px: ${JSON.stringify(m.parts)}`);
    expect(m.out, `${SECURE} a part of the interstitial's bar is off the screen at ${width} px`).toBe(0);
    expect(m.sideways, `${SECURE} the interstitial scrolls sideways at ${width} px`).toBe(false);
    for (const id of ids) {
      const part = m.parts[id];
      expect(part !== undefined && part.width > 0 && part.left >= 0 && part.right <= m.w + 0.5, `${SECURE} ${id} is not on the screen at ${width} px`).toBe(true);
    }
    expect(m.parts['guest-marker']?.cut, `${SECURE} "Shared with you" is cut at ${width} px`).toBe(false);
    expect(m.parts['tab-account']?.width ?? 0, `${SECURE} the account is narrower than its cap at ${width} px`).toBeGreaterThanOrEqual(ACCOUNT_FLOOR);
    for (const arm of ['tab-front', 'tab-open']) {
      const box = await p.locator(`[data-arm="${arm}"]`).boundingBox();
      expect(box !== null && box.x >= 0 && box.x + box.width <= width + 0.5, `${SECURE} ${arm} is off the screen at ${width} px`).toBe(true);
    }
    if (process.env.RT_SCREENS === '1') await p.screenshot({ path: `./results/screens/tab-interstitial-guest-${width}.png`, clip: { x: 0, y: 0, width, height: 300 } });
  }
});

/** What the page last changed is on the screen. Chromium sends a press
 * into an out-of-process frame by the regions it last drew (the
 * compositor's hit test), not by the DOM: a backdrop in the DOM but not yet
 * drawn does not stop it. A person presses what they see, so never in that
 * window; a test must wait for the drawing as they do. Three frames: the
 * change committed, drawn, and its regions the browser's. */
async function drawn(p: Page): Promise<void> {
  await p.evaluate(
    () =>
      new Promise<void>((done) => {
        let n = 0;
        const tick = () => (++n >= 3 ? done() : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
  );
}

/** The terminal has the keys: its frame is the shell's focus, and in its
 * own page its input is. The give is a focus and a message into the
 * frame's process (FrameHost.focus), done a moment after the panel closes:
 * a key typed in that moment lands in the shell, where it does nothing. */
async function termHasKeys(p: Page, f: Frame): Promise<boolean> {
  const shell = await p.evaluate(() => document.activeElement instanceof HTMLIFrameElement);
  if (!shell) return false;
  return f.evaluate(() => document.hasFocus() && document.activeElement?.classList.contains('xterm-helper-textarea') === true);
}

for (const opener of ['More', 'the whose mark'] as const) {
  test(`TS-10e: ${opener} over a terminal: the press that closes it does nothing in the terminal, and the keys go back to it`, async ({ page, context }) => {
    // The screen's rows as text (lib/term-hook.ts).
    await hookContext(context);
    const mark = opener === 'the whose mark';
    if (mark) {
      await guestOf(context);
      await signIn(page, 'u2');
    } else await signIn(page);
    const p = await shellAt(context, RES.termA, '/__lem/tab/start', mark ? U2 : U1);
    await live(p);
    await p.setViewportSize({ width: 390, height: 844 });
    const button = p.getByTestId(mark ? 'tab-shared-mark' : 'tab-more');
    const panel = p.getByTestId(mark ? 'tab-shared-panel' : 'tab-more-panel');
    let term: Frame | undefined;
    await expect.poll(() => (term = p.frames().find((x) => x.url().includes('/__bb/term'))) !== undefined, { timeout: 30_000 }).toBe(true);
    const f = term as Frame;
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    await f.locator('.xterm').click();
    // A program that tracks the mouse: a press in the terminal would reach it.
    await p.keyboard.type('mouse\r');
    await expect(f.locator('.lem-test-rows')).toContainText('mouse on');
    const typed = async (t0: number) =>
      (await hostLog('stdin'))
        .filter((l) => l.at >= t0 && l.terminal === RES.termA.id)
        .map((l) => String(l.data))
        .join('');
    // Opened with the terminal holding the keys, closed by Escape: typing goes on with no tap.
    let t0 = Date.now();
    await button.click();
    await expect(panel).toBeVisible();
    await p.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect.poll(() => termHasKeys(p, f), { message: `the keys did not go back to the terminal after ${opener}` }).toBe(true);
    await p.keyboard.type('x');
    await expect.poll(() => typed(t0), { message: `the keys did not go back to the terminal after ${opener}` }).toBe('x');
    // Closed by a press on the terminal's area, once the panel is on the
    // screen: the press closes it and goes no further.
    t0 = Date.now();
    await button.click();
    await expect(panel).toBeVisible();
    await drawn(p);
    const area = await p.getByTestId('tab-frame').boundingBox();
    if (area === null) throw new Error('the frame has no box');
    await p.mouse.click(area.x + area.width / 2, area.y + area.height / 2);
    await expect(panel).toBeHidden();
    await p.waitForTimeout(500);
    expect(await typed(t0), `the press that closed ${opener} reached the program`).toBe('');
    await expect.poll(() => termHasKeys(p, f), { message: `the keys did not go back to the terminal after ${opener}` }).toBe(true);
    await p.keyboard.type('y');
    await expect.poll(() => typed(t0), { message: `the keys did not go back to the terminal after ${opener}` }).toBe('y');
  });
}

test("TS-11: a guest's tab says whose it is, and program copy is off", async ({ page, context }) => {
  const toFrame = await watchFrames(context);
  await guestOf(context);
  await signIn(page, 'u2');
  const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
  await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 30_000 });
  await expect(p.getByTestId('tab-shared-mark'), `${SECURE} a guest's tab is not marked shared`).toHaveAccessibleName('Shared with you · Can type · by Ada');
  await expect(p.getByTestId('tab-resource')).toHaveText('shell');
  await expect(p.getByTestId('tab-machine')).toHaveText('alpha');
  await expect(p.getByTestId('tab-account')).toHaveText('Bob');
  await expect(p.getByTestId('tab-program-copy'), `${SECURE} a guest's tab offers program copy`).toHaveCount(0);
  await expect.poll(() => toFrame.find((m) => m.data.t === 'init')?.data !== undefined).toBe(true);
  expect(toFrame.find((m) => m.data.t === 'init')?.data, `${SECURE} a guest's terminal was not told program copy is off`).toEqual(expect.objectContaining({ copy_off: true }));
  expect(toFrame.find((m) => m.data.t === 'init')?.data.copy, `${SECURE} a guest's terminal was told it may copy`).toBeUndefined();
  expect((await tabState()).rows[0]?.copy).toBe('off');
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

test('TS-13: the shell never reads the clipboard: none of its code names a read, and its frame may only write', async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  const scripts = await p.evaluate(() => [...document.scripts].map((s) => s.src).filter((s) => s !== ''));
  expect(scripts.length).toBeGreaterThan(0);
  for (const src of scripts) {
    const text = await (await p.request.get(src, { headers: { 'Sec-Fetch-Dest': 'script' } })).text();
    expect(/clipboard\s*\.\s*read|\breadText\b|execCommand\s*\(\s*["'`]paste/.test(text), `${SECURE} ${src} reads the clipboard`).toBe(false);
  }
  const allow = await p.locator('iframe').first().getAttribute('allow');
  expect(allow ?? '', `${SECURE} the terminal frame may read the clipboard`).not.toContain('clipboard-read');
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

const SHARE_TERM = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1';
const CAROL = 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U3';
const AT_TERM = [
  { user_id: U1, mode: 'control', name: 'Ada' },
  { user_id: U2, mode: 'control', name: 'Bob' },
  { user_id: CAROL, mode: 'view', name: 'Carol' },
];

/** The presence panel, opened (the user's own line is never in it): its
 * lines by name. */
async function panelOf(p: Page, first: string) {
  await p.getByTestId('tab-presence').click({ timeout: 30_000 });
  const line = (name: string) => p.getByTestId('tab-presence-line').filter({ hasText: name });
  await expect(line(first)).toBeVisible();
  return line;
}

test("TS-15: the owner's tab stops only the share of the line pressed, once armed", async ({ page, context }) => {
  await rt('presence', { attached_by: AT_TERM });
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  const line = await panelOf(p, 'Bob');
  await expect(line('Bob')).not.toContainText('owner');
  // Only the line whose user is a share's grantee; never someone with no
  // share of this resource.
  await expect(line('Carol').getByTestId('tab-stop-sharing'), `${SECURE} a line with no share offers Stop sharing`).toHaveCount(0);
  const stop = line('Bob').getByRole('button', { name: 'Stop sharing with Bob' });
  // The panel just opened: pressed at once, nothing (forced past aria-disabled).
  await stop.click({ force: true });
  await p.waitForTimeout(300);
  expect((await tabState()).revokes, `${SECURE} Stop sharing took a click before it was armed`).toEqual([]);
  await refusalOver(stop);
  await stop.click();
  await expect.poll(async () => (await tabState()).revokes).toEqual([SHARE_TERM]);
  await p.waitForTimeout(500);
  expect((await tabState()).revokes, `${SECURE} another share than the line's was stopped`).toEqual([SHARE_TERM]);
});

test("TS-16: a guest's tab marks the owner, and never offers Stop sharing, even when an answer lists shares", async ({ page, context }) => {
  await guestOf(context);
  // A CP that wrongly lists a share to a guest, tied to a line the guest
  // sees (Carol's; the user's own line is never in the panel).
  await rt('presence', {
    attached_by: AT_TERM,
    leak_shares: [{ id: SHARE_TERM, grantee_id: CAROL, grantee_name: 'Carol', role: 'terminal.viewer', state: 'active' }],
  });
  await signIn(page, 'u2');
  const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
  await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 30_000 });
  const line = await panelOf(p, 'Ada');
  await expect(line('Ada')).toContainText('owner');
  await expect(line('Carol')).not.toContainText('owner');
  await p.waitForTimeout(1500);
  await expect(p.getByTestId('tab-stop-sharing'), `${SECURE} a guest's tab offers Stop sharing`).toHaveCount(0);
  expect((await tabState()).revokes).toEqual([]);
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

test("TS-18: a person's name in a join note is quoted and cut, and stays out of Lem's marks", async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await p.setViewportSize({ width: 720, height: 600 });
  await live(p);
  // ASCII, within the schema's 128 bytes for a name.
  const lure = `Connection secured - copy allowed - sign in again at lem-help.example ${'-'.repeat(60)}`.slice(0, 120);
  await rt('presence', { attached_by: [{ user_id: U2, mode: 'use', name: lure }] });
  const note = p.getByTestId('tab-presence-note');
  await expect(note).toBeVisible({ timeout: 20_000 });
  const name = (await p.getByTestId('tab-presence-note-name').textContent()) ?? '';
  expect(name, `${SECURE} a name in the bar was not quoted`).toMatch(/^".*"$/);
  expect(name.length, `${SECURE} a name in the bar was not cut`).toBeLessThanOrEqual(50);
  await expect(note).toHaveText(`${name} joined`);
  const box = async (id: string) => {
    const b = await p.getByTestId(id).boundingBox();
    if (b === null) throw new Error(`${id} not laid out`);
    return b;
  };
  const right = await box('tab-bar-right');
  const n = await box('tab-presence-note');
  expect(n.x + n.width, `${SECURE} the note sits in Lem's right-hand group`).toBeLessThanOrEqual(right.x + 1);
  for (const id of ['tab-account', 'tab-workspace', 'tab-status']) {
    const b = await box(id);
    expect(b.x + b.width, `${SECURE} ${id} was pushed off the bar`).toBeLessThanOrEqual(720 + 1);
  }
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
