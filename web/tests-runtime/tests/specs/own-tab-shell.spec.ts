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
// "lem-shell" are on. The dashboard's /tab/<label> is a harness page there
// (fakecp/tab/d-tab.html), standing for step 5's: it mints and bounces back
// at once, as after the user's confirm.

import { expect, test, type BrowserContext, type Frame, type Page, type Request } from '@playwright/test';
import { D, RES, SECURE, U1, U2, coreOf, cpState, hostLog, originOf, plant, setGlobalHooks, signIn, type Res } from '../lib/rt.ts';

interface TabState {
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
const kindOf = (r: Res) => (r.id.startsWith('trm_') ? 'terminal' : 'app');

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

/** Every request of the context, kept. */
function watchRequests(context: BrowserContext): Request[] {
  const all: Request[] = [];
  context.on('request', (r) => all.push(r));
  return all;
}

/** A shell page at path on r's t host, as a bookmark or the Workspace's
 * start would load it. */
async function shellAt(context: BrowserContext, r: Res, path = '/__lem/tab/start', user = U1): Promise<Page> {
  const p = await context.newPage();
  await p.goto(`${await tabOf(r, user)}${path}`);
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

const canaries = (f: Frame) => f.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('canary-')));
const clearsOf = (all: Request[]) => all.filter((r) => new URL(r.url()).pathname === '/__bb/clear');

test('TS-01: an owner opens an app in its own tab: one way in, the bar, the frame, the address /', async ({ page, context }) => {
  const reqs = watchRequests(context);
  const toFrame = await watchFrames(context);
  await signIn(page);
  const t0 = Date.now();
  const p = await shellAt(context, RES.a1);
  await live(p);
  expect(new URL(p.url()).pathname + new URL(p.url()).search + new URL(p.url()).hash, `${SECURE} the tab's address is not /`).toBe('/');
  await expect(p.getByTestId('tab-yours')).toHaveText('Yours');
  await expect(p.getByTestId('tab-resource')).toHaveText('app one');
  await expect(p.getByTestId('tab-machine')).toHaveText('alpha');
  await expect(p.getByTestId('tab-account')).toHaveText('Ada');
  await expect(p).toHaveTitle('app one · alpha');
  const ws = p.getByTestId('tab-workspace');
  await expect(ws).toHaveText('Workspaces');
  await expect(ws).toHaveAttribute('href', `${D}/workspace?m=${RES.a1.machine}&r=${RES.a1.id}`);
  await expect(ws).toHaveAttribute('target', '_blank');
  await expect(ws, `${SECURE} the Workspace link keeps an opener`).toHaveAttribute('rel', 'noopener noreferrer');
  // The frame, as the dashboard frames an app: its sandbox, clipboard-write only.
  const frame = p.locator('iframe[title="App: app one"]');
  await expect(frame).toHaveAttribute('allow', 'clipboard-write; fullscreen');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals');
  await expect.poll(async () => (await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id).map((l) => l.path), { timeout: 20_000 }).toContain('/');
  const st = await tabState();
  expect(st.exchanges).toEqual([expect.objectContaining({ proof: true, ok: true })]);
  expect(st.rows).toEqual([expect.objectContaining({ host: await hostOf(RES.a1), state: 'live', keys: 1 })]);
  // OT-07: no secret leaves the t origin's own API, and no cookie or
  // referrer goes to it.
  const t = await hostOf(RES.a1);
  for (const r of reqs) {
    const u = new URL(r.url());
    u.hash = '';
    if (u.host === t && u.pathname.startsWith('/__lem/tab/')) continue;
    const seen = `${u.href} ${JSON.stringify(await r.allHeaders())} ${r.postData() ?? ''}`;
    for (const s of st.secrets) expect(seen.includes(s), `${SECURE} a tab secret went to ${u.host}${u.pathname}`).toBe(false);
  }
  for (const r of st.requests) expect(r.cookie, `${SECURE} a cookie reached the tab API`).toBe(false);
  for (const r of reqs.filter((x) => new URL(x.url()).host === t && new URL(x.url()).pathname.startsWith('/__lem/tab/') && x.resourceType() === 'fetch'))
    expect((await r.allHeaders()).referer, `${SECURE} the tab API was sent a referrer`).toBeUndefined();
  // Nothing posted to the frame carries a token, key, signature, nonce, code or secret.
  expect(toFrame.length).toBeGreaterThan(0);
  const text = JSON.stringify(toFrame);
  for (const s of st.secrets) expect(text.includes(s), `${SECURE} a tab secret was posted to the frame`).toBe(false);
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
  const st = await tabState();
  const text = JSON.stringify(toFrame);
  for (const s of st.secrets) expect(text.includes(s), `${SECURE} a tab secret was posted to the terminal frame`).toBe(false);
  await expect(p.locator('iframe[title="Terminal: shell"]')).toHaveAttribute('allow', 'clipboard-write');
});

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
  const open = p.getByRole('button', { name: 'Open this page' });
  await open.click({ force: true });
  await p.waitForTimeout(200);
  await expect(gate, `${SECURE} the interstitial took a click before it was armed`).toBeVisible({ timeout: 1000 });
  await open.dblclick({ force: true, timeout: 2000 });
  await p.waitForTimeout(400);
  await expect(gate, `${SECURE} the interstitial took a double click before it was armed`).toBeVisible({ timeout: 1000 });
  expect(reqs.filter((r) => new URL(r.url()).host === a1), `${SECURE} the app's origin was asked before the click`).toEqual([]);
  expect((await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id), `${SECURE} the app was reached before the click`).toEqual([]);
  // Armed: one click opens the page, path and query, never the fragment.
  await p.waitForTimeout(1000);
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
  expect(reqs.filter((r) => /^[ar][a-z2-7]{20}\./.test(new URL(r.url()).host)), `${SECURE} a frame was loaded`).toEqual([]);
  // Open again starts a fresh open of the user's own.
  await p.getByRole('button', { name: 'Open again' }).click();
  await live(p);
});

test("TS-05: a code bound to another open, under this window's open ID, is refused; a doubled fragment is burnt", async ({ page, context }) => {
  await signIn(page);
  const host = await hostOf(RES.a1);
  // This window starts an open, held at the dashboard: its record waits.
  await page.evaluate(() => localStorage.setItem('rt.tab.hold', '1'));
  const p = await shellAt(context, RES.a1);
  await expect(p.locator('#out')).toHaveText('held');
  const minted = (await p.locator('#out').getAttribute('data-minted')) ?? '';
  const i = new URLSearchParams(new URL(minted).hash.slice(1)).get('i') ?? '';
  await page.evaluate(() => localStorage.removeItem('rt.tab.hold'));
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
  await live(p);
  expect(await canaries(await appContent(p, RES.a1)), `${SECURE} an expiry lost the app's data`).toContain('canary-ts08');
  // Signed out: cleared, then said.
  expect((await page.request.post(`${D}/auth/logout`, { headers: { Origin: D } })).status()).toBe(204);
  await expect(p.getByTestId('tab-ended')).toHaveAttribute('data-end', 'signed_out', { timeout: 20_000 });
  await expect(p.getByTestId('tab-ended')).toHaveText('Signed out of Lem');
  expect(clearsOf(reqs).length, `${SECURE} a sign-out did not clear the app`).toBeGreaterThan(0);
  await signIn(page);
  await p.getByRole('button', { name: 'Sign in' }).click();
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
  await live(p);
  expect(await canaries(await appContent(p, RES.a1)), `${SECURE} the app kept its data past an unknown key`).toEqual([]);
});

test('TS-10: program copy pushed to a terminal tab only ever goes down', async ({ page, context }) => {
  const toFrame = await watchFrames(context);
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  await expect(p.getByTestId('tab-copy-off')).toBeVisible();
  await rt('copy', { copy: 'off' });
  await expect.poll(() => toFrame.filter((m) => m.data.t === 'copy').map((m) => m.data)).toEqual([{ v: 1, t: 'copy', allow: false, off: true }]);
  await expect(p.getByTestId('tab-copy-off')).toHaveCount(0);
  // A push that would raise it (the CP never sends one) changes nothing.
  await rt('copy', { copy: 'ask', raise: true });
  await p.waitForTimeout(1000);
  expect(toFrame.filter((m) => m.data.t === 'copy').length, `${SECURE} a push raised program copy`).toBe(1);
  await expect(p.getByTestId('tab-copy-off')).toHaveCount(0);
});

test("TS-11: a guest's tab says whose it is, and program copy is off", async ({ page, context }) => {
  const toFrame = await watchFrames(context);
  await signIn(page, 'u2');
  const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
  await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 30_000 });
  await expect(p.getByTestId('guest-marker')).toHaveText("Someone else's terminal");
  await expect(p.getByTestId('tab-machine')).toHaveText("Ada's alpha · Can type");
  await expect(p.getByTestId('tab-account')).toHaveText('Bob');
  await expect(p.getByTestId('tab-copy-off'), `${SECURE} a guest's tab offers program copy`).toHaveCount(0);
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
  const p = await shellAt(context, RES.a1);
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

test(`TS-14: ${kindOf(RES.a1)} frame origin comes from the tab session and must be this host's own`, async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  const src = await p.locator('iframe[title="App: app one"]').getAttribute('src');
  expect(src).toBe(`${await originOf(RES.a1)}/__bb/start`);
});
