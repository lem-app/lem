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

// Own tabs (ADR-0014, build step 6) against the real control plane, the
// real engines and real browsers: a resource opened from the Workspace in
// a tab of its own, on its t<core> host under the frames' suffix
// (lemhost.test, another site than the dashboard, as lemhosted.app is beside
// app.lem.gg), framing the resource's unchanged a or r origin. Where own
// tabs are off (the samesite lane: the switch on, the frames same-site, so
// the site check keeps them off) the dashboard offers none and the routes
// answer as they did before the feature. The protocol side (OT-19, the
// switch off on a cross-site control plane) is the probe's TestOwnTabs.

import path from 'node:path';
import type { BrowserContext, Frame, Locator, Page, Request } from '@playwright/test';
import { test, expect, SECURE } from '../lib/people.ts';
import {
  D,
  OWN_TABS,
  SUFFIX,
  ask,
  asPage,
  connectApp,
  contentFrame,
  createTerminal,
  expectProbeSees,
  go,
  machineId,
  originOf,
  plant,
  relayHandleOf,
  relayHeld,
  relayHeldSince,
  relaySessions,
  resourceFrame,
  seen,
  sleep,
  storageOf,
  tab,
  typeIn,
  uniq,
  workspace,
  workspaceDoc,
  type Res,
} from '../lib/lem.ts';

const OFF = 'own tabs are off on this lane (the samesite lane: frames same-site with the dashboard)';

/** Playwright's WebKit stops with "Assertion error" (no stack, the page
 * closed) when the window the Workspace opens goes from the dashboard's
 * browsing context group into the shell's (docs/adr/0014-measurements.md):
 * in CI every attempt of OT-E01 to OT-E06 stopped at that click. A limit of
 * the harness's WebKit, not of the layout; own tabs are not proven on
 * WebKit here (Safari is the manual check's). */
const WEBKIT_SWAP =
  "Playwright's WebKit stops (\"Assertion error\") on the Workspace window's swap into the shell's browsing context group: own tabs are not proven on WebKit";

/** r's tab origin for the signed-in user of page: its own a or r origin,
 * prefix t (ADR-0014 §3.1). */
async function tabOriginOf(page: Page, r: Res): Promise<string> {
  return (await originOf(page, r)).replace(/^https:\/\/[ar]/, 'https://t');
}

/** The pane head's "Open in its own tab" for r, in page's Workspace. */
async function ownTabItem(page: Page, r: Res): Promise<Locator> {
  await go(page, '/workspace');
  await tab(page, r).click();
  return workspace(page).getByRole('button', { name: `Open in its own tab: ${r.label}`, exact: true });
}

/** The bar is up and the connection open. */
async function live(p: Page): Promise<void> {
  await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 45_000 });
  await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
}

/** Opens r in its own tab from page's Workspace (the pane head's button), as
 * a person does: the window it opens goes to the t host's start, the
 * dashboard's /tab/<label> takes the Workspace's intent and mints, and the
 * land page exchanges the code. Resolves with the tab, live. */
async function ownTab(page: Page, r: Res): Promise<Page> {
  const item = await ownTabItem(page, r);
  // Enabled once its t label is computed (useTabLabel).
  await expect(item).toBeEnabled({ timeout: 15_000 });
  const opened = page.context().waitForEvent('page');
  await item.click();
  const p = await opened;
  p.on('pageerror', (e) => console.log(`[tab pageerror] ${e.message}`));
  await live(p);
  expect(new URL(p.url()).origin, `${SECURE} the tab is not on r's own t host`).toBe(await tabOriginOf(page, r));
  const u = new URL(p.url());
  expect(u.pathname + u.search + u.hash, `${SECURE} the tab's address kept the code or the open`).toBe('/');
  return p;
}

/** The pane of r in page's Workspace, open in its own tab: Use here, and
 * it is connected there again. */
async function useHere(page: Page, r: Res): Promise<void> {
  await go(page, '/workspace');
  await tab(page, r).click();
  await workspace(page).getByTestId('pane-elsewhere').getByRole('button', { name: 'Use here' }).click();
  await expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
}

/** Whether page holds a frame of r (its pane's). */
async function framed(page: Page, r: Res): Promise<boolean> {
  const src = `${await originOf(page, r)}${r.kind === 'terminal' ? '/__bb/term' : '/__bb/start'}`;
  return page.frames().some((f) => f.url() === src);
}

const SCREENS = path.resolve('results/own-tab-screens');

/** r's terminal frame under the tab p. */
async function termFrame(p: Page, page: Page, r: Res): Promise<Frame> {
  const src = `${await originOf(page, r)}/__bb/term`;
  await expect.poll(() => p.frames().some((f) => f.url() === src), { timeout: 30_000 }).toBe(true);
  const f = p.frames().find((x) => x.url() === src);
  if (f === undefined) throw new Error('no terminal frame under the tab');
  await expect(f.locator('.xterm-screen')).toBeVisible({ timeout: 30_000 });
  await expect(f.locator('.lem-test-rows')).toBeAttached({ timeout: 30_000 });
  return f;
}

/** A frame of r's app origin's /__bb/clear inside the tab page p, to read
 * the app's storage in the partition the tab's app frame uses (a framed
 * page under this t host: same-site with it, so the app's first-party
 * partition, on every engine). /__bb/clear acts only on its parent's
 * message; this one is sent none. */
async function probeUnderTab(p: Page, origin: string): Promise<Frame> {
  const src = `${origin}/__bb/clear`;
  await p.evaluate((u) => {
    for (const old of Array.from(document.querySelectorAll('iframe[data-e2e-probe]'))) old.remove();
    const f = document.createElement('iframe');
    f.dataset.e2eProbe = '1';
    f.src = u;
    f.style.display = 'none';
    document.body.appendChild(f);
  }, src);
  await expect.poll(() => p.frames().some((f) => f.url() === src)).toBe(true);
  const f = p.frames().find((x) => x.url() === src);
  if (f === undefined) throw new Error('no probe frame');
  await f.waitForLoadState('load');
  return f;
}

const hasCanary = (s: { local: string[]; idb: string[]; caches: string[] }, tag: string) =>
  [...s.local, ...s.idb, ...s.caches].some((k) => k === `canary-${tag}`);

/** Every request of a context, kept. */
function watchRequests(context: BrowserContext): Request[] {
  const all: Request[] = [];
  context.on('request', (r) => all.push(r));
  return all;
}

const labelHost = (u: string) => /^[ar][a-z2-7]{20}\./.test(new URL(u).hostname);

// ---- sharing (as sharing.spec.ts and sharing-apps.spec.ts do it) -----------

/** The owner invites bob to r by email with role (a sign-in first when the
 * control plane asks); bob accepts and has access at once. */
async function share(owner: Page, grantee: Page, r: Res, role: RegExp): Promise<void> {
  await go(owner, '/workspace');
  await tab(owner, r).click();
  await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await owner.getByRole('menuitem', { name: 'Share…' }).click();
  const d = owner.getByRole('dialog', { name: `Share "${r.label}"` });
  await expect(d).toBeVisible();
  const pick = d.getByRole('radio', { name: role });
  if ((await pick.count()) > 0) await pick.check({ force: true });
  await d.getByRole('textbox', { name: 'Email' }).fill('bob@lem.test');
  await d.getByRole('button', { name: 'Invite' }).click();
  const created = owner.getByRole('dialog', { name: 'Send this link to bob@lem.test' });
  const idp = owner.locator('button[data-sub="alice"]');
  await expect(created.or(idp)).toBeVisible({ timeout: 30_000 });
  if (await idp.isVisible()) {
    await idp.click();
    const resumed = owner.getByRole('dialog', { name: `Share "${r.label}"` });
    await expect(resumed.getByTestId('share-resumed')).toBeVisible({ timeout: 30_000 });
    await resumed.getByRole('button', { name: 'Invite' }).click();
  }
  const link = await created.getByRole('textbox', { name: 'Invitation link' }).inputValue({ timeout: 30_000 });
  await owner.keyboard.press('Escape');
  await expect(created).toBeHidden();
  await grantee.goto(link);
  await grantee.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(grantee.getByRole('heading', { name: 'You accepted. You have access now.' })).toBeVisible({ timeout: 30_000 });
}

/** The guest opens r from Shared with me, in his Workspace. */
async function openShared(grantee: Page, r: Res): Promise<void> {
  await go(grantee, '/shared');
  await grantee.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${r.label}` }).click({ timeout: 30_000 });
  await expect(grantee).toHaveURL(`${D}/workspace`);
  await expect(tab(grantee, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
}

/** The owner's Stop sharing for r, from its pane's More menu. */
async function stopSharing(owner: Page, r: Res): Promise<void> {
  await go(owner, '/workspace');
  await tab(owner, r).click();
  await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await owner.getByRole('menuitem', { name: 'Stop sharing' }).click();
}

// ---- own tabs on ------------------------------------------------------------

test.describe('own tabs on (cross-site lanes)', () => {
  test.skip(!OWN_TABS, OFF);
  test.skip(({ browserName }) => browserName === 'webkit', WEBKIT_SWAP);

  test('OT-E01: the owner opens a terminal in its own tab from the Workspace, types, and reads its output', async ({ people: { owner } }) => {
    const a = await machineId(owner, 'a');
    const r = await createTerminal(owner, a, uniq('ownt'));
    const p = await ownTab(owner, r);
    await expect(p.getByTestId('tab-shared-mark'), `${SECURE} the owner's own terminal was marked shared`).toHaveCount(0);
    await expect(p.getByTestId('guest-marker'), `${SECURE} the owner's own terminal was marked shared`).toHaveCount(0);
    await expect(p.getByTestId('tab-bar'), `${SECURE} the owner's own terminal says it is shared`).not.toContainText('Shared with you');
    await expect(p.getByTestId('tab-resource')).toHaveText(r.label);
    await expect(p.getByTestId('tab-machine')).toContainText('machine-a');
    await expect(p).toHaveTitle(`${r.label} · machine-a`);
    const f = await termFrame(p, owner, r);
    const word = uniq('own');
    await typeIn(p, f, `echo ${word}-$((6*7))\r`, `${word}-42`);
    // Its pane let go of its connection and kept its place (OT-E12 has the
    // rest). The same shell as the Workspace's: used there again, what the
    // tab ran is in it.
    await expect(tab(owner, r)).toHaveAttribute('data-status', 'elsewhere', { timeout: 15_000 });
    await useHere(owner, r);
    const mine = await resourceFrame(owner, r);
    await expect(mine.locator('.lem-test-rows')).toContainText(`${word}-42`, { timeout: 20_000 });
    // N3: while the cover of a bfcache restore's check is up, the page under
    // it is inert, so keys typed then (the terminal had the focus) never
    // reach the shell. The live tab holds a peer connection, which keeps it
    // out of the bfcache, so the restore is the pageshow the shell listens
    // for, and its check is held at the token route until the keys are in.
    let release: () => void = () => {};
    const held = new Promise<void>((res) => {
      release = res;
    });
    const tokenRoute = `${new URL(p.url()).origin}/__lem/tab/token`;
    await p.route(tokenRoute, async (route) => {
      await held;
      await route.continue();
    });
    await p.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(p.getByTestId('tab-checking')).toBeVisible({ timeout: 10_000 });
    const under = uniq('inert');
    await p.keyboard.type(`echo ${under}\r`);
    await sleep(2000);
    release();
    await expect(p.getByTestId('tab-checking')).toBeHidden({ timeout: 20_000 });
    await p.unroute(tokenRoute);
    // A positive control on the same frame: keys typed now arrive.
    const later = uniq('later');
    await typeIn(p, f, `echo ${later}\r`, later);
    expect(await f.locator('.lem-test-rows').innerText(), `${SECURE} keys typed under the cover reached the terminal (N3)`).not.toContain(under);
  });

  test('OT-E02: the owner opens an app in its own tab: it works, keeps its sign-in across a reload, and opens a deep path after the interstitial', async ({ people: { owner } }) => {
    test.setTimeout(240_000);
    const a = await machineId(owner, 'a');
    const r = await connectApp(owner, a, uniq('owna'));
    const p = await ownTab(owner, r);
    await expect(p.getByTestId('tab-shared-mark'), `${SECURE} the owner's own app was marked shared`).toHaveCount(0);
    await expect(p.getByTestId('guest-marker'), `${SECURE} the owner's own app was marked shared`).toHaveCount(0);
    await expect(p.getByTestId('tab-bar'), `${SECURE} the owner's own app says it is shared`).not.toContainText('Shared with you');
    const frame = p.locator(`iframe[title="App: ${r.label}"]`);
    await expect(frame).toHaveAttribute('src', `${await originOf(owner, r)}/__bb/start`);
    let app = await contentFrame(p, r);
    // The app's own sign-in (a cookie) and storage, then a reload of the tab.
    expect(await app.evaluate(async () => (await fetch('/login', { cache: 'no-store' })).status)).toBe(200);
    await plant(app, 'ote02');
    await p.reload();
    await live(p);
    app = await contentFrame(p, r);
    expect(await app.evaluate(async () => (await (await fetch('/me', { cache: 'no-store' })).json()) as { auth: boolean }), 'the app kept its sign-in across the reload').toEqual(
      expect.objectContaining({ auth: true }),
    );
    expect(hasCanary(await storageOf(app), 'ote02'), "the app's storage across the reload").toBe(true);
    expect(await app.evaluate(() => new Promise<string>((res) => {
      const ws = new WebSocket(`wss://${location.host}/ws`);
      ws.onopen = () => ws.send('own-tab-echo');
      ws.onmessage = (e) => { res(String(e.data)); ws.close(); };
      ws.onerror = () => res('error');
    })), 'a WebSocket through the tab').toBe('own-tab-echo');
    // A deep link (a bookmark of the t host) in the same browser: the tab
    // session this browser holds goes on (no new open), and the armed
    // interstitial comes before the app sees the path.
    const t0 = Date.now();
    const deep = await p.context().newPage();
    await deep.goto(`${await tabOriginOf(owner, r)}/landed?ote02=1#frag`);
    const gate = deep.getByTestId('tab-interstitial');
    await expect(gate, `${SECURE} a link's path went on without the interstitial`).toBeVisible({ timeout: 30_000 });
    await expect(deep.getByTestId('tab-path')).toHaveText('/landed?ote02=1');
    expect((await seen(app, t0)).filter((s) => s.path === '/landed'), `${SECURE} the app saw the path before the click`).toEqual([]);
    const go2 = deep.locator('[data-arm="tab-open"]');
    for (let i = 0; i < 3 && (await gate.isVisible()); i++) {
      await go2.click({ timeout: 15_000 });
      await expect(gate).toBeHidden({ timeout: 5_000 }).catch(() => {});
    }
    await live(deep);
    const conn = await resourceFrame(deep, r);
    await expect.poll(() => conn.childFrames()[0]?.url() ?? '', { timeout: 30_000 }).toMatch(/\/landed\?ote02=1$/);
    const landed = conn.childFrames()[0];
    if (landed === undefined) throw new Error('no content frame');
    await expect(landed.locator('#title')).toHaveText('Landed');
    expect((await seen(landed, t0)).map((s) => `${s.path}?${s.query}`), 'the app got the path and query, never the fragment').toContain('/landed?ote02=1');
  });

  test('OT-E03: a guest who can use an app opens it in his own tab, marked as shared by its owner; Stop sharing ends it and clears its data (OT-17)', async ({ people: { owner, grantee } }) => {
    test.setTimeout(300_000);
    const a = await machineId(owner, 'a');
    const r = await connectApp(owner, a, uniq('shareda'));
    await share(owner, grantee, r, /Can use/);
    await openShared(grantee, r);
    const p = await ownTab(grantee, r);
    const reqs = watchRequests(p.context());
    await expect(p.getByTestId('tab-shared-mark'), `${SECURE} a guest's tab is not marked shared`).toBeVisible();
    await expect(p.getByTestId('tab-shared-mark'), `${SECURE} a guest's tab is not marked shared`).toHaveAccessibleName('Shared with you · Can use · by Alice');
    await expect(p.getByTestId('tab-account')).toHaveText('Bob');
    await expect(p.getByTestId('tab-stop-sharing'), `${SECURE} a guest's tab offers Stop sharing`).toHaveCount(0);
    // On his own label, never the owner's.
    const mine = await originOf(owner, r);
    const his = await originOf(grantee, r);
    expect(his, `${SECURE} the guest's app frame is on the owner's label`).not.toBe(mine);
    const app = await contentFrame(p, r);
    await plant(app, 'ote03');
    const before = await probeUnderTab(p, his);
    await expectProbeSees(before, 'ote03');
    // The owner stops sharing: the guest's tab ends, and his copy of the
    // app's data goes with it.
    await stopSharing(owner, r);
    const ended = p.getByTestId('tab-ended');
    await expect(ended).toHaveAttribute('data-end', 'share_ended', { timeout: 20_000 });
    await expect(ended).toHaveText('This app is no longer shared with you');
    expect(reqs.some((q) => q.url() === `${his}/__bb/clear`), `${SECURE} a share's end did not frame the clear`).toBe(true);
    await expect(p.locator(`iframe[src="${his}/__bb/start"]`), `${SECURE} the app's frame outlived the share`).toHaveCount(0);
    const after = await storageOf(await probeUnderTab(p, his));
    expect(hasCanary(after, 'ote03'), `${SECURE} the app's data outlived the share (${JSON.stringify(after)})`).toBe(false);
  });

  test("OT-E04: a guest who may only view a terminal opens it in his own tab: what he types never reaches the owner's shell", async ({ people: { owner, grantee } }) => {
    test.setTimeout(300_000);
    const a = await machineId(owner, 'a');
    const r = await createTerminal(owner, a, uniq('viewt'));
    await share(owner, grantee, r, /Can view/);
    await openShared(grantee, r);
    const p = await ownTab(grantee, r);
    await expect(p.getByTestId('tab-shared-mark'), `${SECURE} a guest's tab is not marked shared`).toBeVisible();
    await expect(p.getByTestId('tab-shared-mark')).toHaveAccessibleName('Shared with you · View only · by Alice');
    const theirs = await termFrame(p, grantee, r);
    const mine = await resourceFrame(owner, r);
    const shown = uniq('shown');
    await typeIn(owner, mine, `echo ${shown}\r`, shown);
    await expect(theirs.locator('.lem-test-rows'), "the owner's output in the guest's tab").toContainText(shown, { timeout: 20_000 });
    const typed = uniq('typed');
    await theirs.locator('.xterm').click();
    await p.keyboard.type(`echo ${typed}\r`);
    await sleep(3000);
    const after = uniq('after');
    await typeIn(owner, mine, `echo ${after}\r`, after);
    await expect(theirs.locator('.lem-test-rows')).toContainText(after, { timeout: 20_000 });
    expect(await mine.locator('.lem-test-rows').innerText(), `${SECURE} a viewer's keys from his own tab reached the owner's terminal`).not.toContain(typed);
  });

  test('OT-E05: signing out of the dashboard ends the tab (signed_out) and clears its app; the signed-out tab cannot be used (OT-17)', async ({ people: { owner } }) => {
    test.setTimeout(240_000);
    const a = await machineId(owner, 'a');
    const r = await connectApp(owner, a, uniq('signout'));
    const p = await ownTab(owner, r);
    const reqs = watchRequests(p.context());
    const origin = await originOf(owner, r);
    const app = await contentFrame(p, r);
    await plant(app, 'ote05');
    await expectProbeSees(await probeUnderTab(p, origin), 'ote05');
    await owner.getByRole('button', { name: 'Sign out', exact: true }).click();
    const ended = p.getByTestId('tab-ended');
    await expect(ended).toHaveAttribute('data-end', 'signed_out', { timeout: 20_000 });
    await expect(ended).toHaveText('Signed out of Lem');
    expect(reqs.some((q) => q.url() === `${origin}/__bb/clear`), `${SECURE} the sign-out did not frame the clear`).toBe(true);
    await expect(p.locator(`iframe[src="${origin}/__bb/start"]`), `${SECURE} the app's frame outlived the sign-out`).toHaveCount(0);
    const after = await storageOf(await probeUnderTab(p, origin));
    expect(hasCanary(after, 'ote05'), `${SECURE} the app's data outlived the sign-out (${JSON.stringify(after)})`).toBe(false);
    // Reloaded, the signed-out tab is not a way in: no bar, no frame, no
    // request to the app's origin.
    const n = reqs.length;
    await p.reload();
    await sleep(8000);
    await expect(p.getByTestId('tab-bar'), `${SECURE} a signed-out tab came back live`).toHaveCount(0);
    // The clear page and its own scripts may load again (a clear is owed
    // until done); the app's frame (/__bb/start) and the app may not.
    const reached = reqs.slice(n).filter((q) => {
      const u = new URL(q.url());
      if (u.origin !== origin) return false;
      return u.pathname === '/__bb/start' || !(u.pathname.startsWith('/__bb/') || u.pathname.startsWith('/__bitbang__/'));
    });
    expect(reached.map((q) => q.url()), `${SECURE} a signed-out tab reached the app or its frame`).toEqual([]);
  });

  test("OT-E06: a tab's address copied into another browser profile gets nothing: no key, no session, no frame (OT-04)", async ({ people: { owner, stranger }, browser }) => {
    test.setTimeout(240_000);
    const a = await machineId(owner, 'a');
    const r = await createTerminal(owner, a, uniq('copied'));
    const p = await ownTab(owner, r);
    const url = p.url();
    // A profile signed in to nothing.
    const fresh = await browser.newContext();
    try {
      const reqs = watchRequests(fresh);
      const q = await fresh.newPage();
      await q.goto(url);
      await expect(q.getByRole('link', { name: 'Sign in with Test IdP' }), 'the dashboard asks to sign in').toBeVisible({ timeout: 30_000 });
      expect(new URL(q.url()).origin).toBe(D);
      await sleep(2000);
      expect(reqs.filter((x) => labelHost(x.url())).map((x) => x.url()), `${SECURE} a copied tab address reached a resource origin`).toEqual([]);
      expect(reqs.filter((x) => x.method() === 'POST' && x.url() === `${D}/v1/tabs`), `${SECURE} a profile signed in to nothing minted a code`).toEqual([]);
      await expect(q.getByTestId('tab-bar'), `${SECURE} a copied tab address came up live`).toHaveCount(0);
    } finally {
      await fresh.close();
    }
    // The stranger's own profile, signed in: the dashboard knows no such
    // resource of his, mints nothing and sends him to no t host.
    const reqs = watchRequests(stranger.context());
    const mints: number[] = [];
    stranger.context().on('response', (res) => {
      if (res.request().method() === 'POST' && res.url() === `${D}/v1/tabs`) mints.push(res.status());
    });
    const q = await stranger.context().newPage();
    await q.goto(url);
    await expect(q.getByRole('heading', { name: 'Page not found' })).toBeVisible({ timeout: 30_000 });
    await sleep(2000);
    expect(mints.filter((s) => s < 300), `${SECURE} another user minted a code for the owner's tab`).toEqual([]);
    expect(reqs.filter((x) => labelHost(x.url())).map((x) => x.url()), `${SECURE} another user's profile reached the owner's resource origin`).toEqual([]);
    await expect(q.getByTestId('tab-bar'), `${SECURE} another user's profile came up live`).toHaveCount(0);
    // The owner's tab is untouched.
    await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'open');
  });

  test("OT-E07: over the relay, the owner's tab draws on his own pool and a guest's on his shared pool (OT-23)", async ({ people: { owner, grantee, ids } }) => {
    test.skip(test.info().project.name !== 'chromium', 'the relay path once, on Chromium');
    test.setTimeout(300_000);
    // Machine c is behind NAT: every connection to it is relayed.
    const c = await machineId(owner, 'c');
    const r = await createTerminal(owner, c, uniq('relayt'));
    // Can view: Can type asks the owner to confirm the risk and sign in
    // again; the pool is the same for either role.
    await share(owner, grantee, r, /Can view/);
    const own = relayHandleOf(ids.owner);
    const hisShared = relayHandleOf(ids.grantee, 'shared');
    const hisOwn = relayHandleOf(ids.grantee);
    // The Workspace's own connection to r is relayed too: what the tab
    // adds is counted from there, once it holds still.
    const steady = async (h: string) => {
      let last = -1;
      await expect
        .poll(() => {
          const n = relayHeld(h);
          const same = n === last;
          last = n;
          return same;
        }, { timeout: 30_000, intervals: [2000] })
        .toBe(true);
      return last;
    };
    // The tab's allocation is a coturn session made after its click: the
    // Workspace pane's (let go once the tab opened, perhaps not yet
    // released) was made before, and does not count.
    await steady(own);
    const ownSeen = relaySessions(own).seen;
    const p = await ownTab(owner, r);
    await typeIn(p, await termFrame(p, owner, r), `echo relay-$((40+2))\r`, 'relay-42');
    await expect
      .poll(() => relayHeldSince(own, ownSeen), { timeout: 20_000, message: "the owner's tab's allocation, a new session on his own handle" })
      .toBeGreaterThan(0);
    await openShared(grantee, r);
    const sharedBefore = await steady(hisShared);
    expect(sharedBefore, "precondition: the guest's Workspace connection is relayed on his shared handle").toBeGreaterThan(0);
    const hisSeen = relaySessions(hisShared).seen;
    const g = await ownTab(grantee, r);
    const word = uniq('guest');
    await typeIn(p, await termFrame(p, owner, r), `echo ${word}\r`, word);
    await expect((await termFrame(g, grantee, r)).locator('.lem-test-rows'), "the owner's output in the guest's relayed tab").toContainText(word, { timeout: 20_000 });
    // The guest's tab is relayed, on his shared handle: so the check below,
    // that his own pool holds nothing, is about a relayed tab.
    await expect
      .poll(() => relayHeldSince(hisShared, hisSeen), { timeout: 20_000, message: "the guest's tab's allocation, a new session on his shared handle" })
      .toBeGreaterThan(0);
    expect(relayHeld(hisOwn), `${SECURE} a guest's tab of a shared terminal drew on his own pool`).toBe(0);
  });

  test("OT-E12: Open in its own tab: a blocked window leaves the pane connected; an opened tab leaves it in place holding no connection and no relay, across a reload, until Use here", async ({ people: { owner, ids } }) => {
    test.skip(test.info().project.name !== 'chromium', 'once, on Chromium');
    test.setTimeout(300_000);
    // Machine c is behind NAT: the pane's connection is relayed, so letting
    // it go shows on the owner's relay handle.
    const c = await machineId(owner, 'c');
    const r = await createTerminal(owner, c, uniq('moved'));
    const own = relayHandleOf(ids.owner);
    // A blocked window, as a popup blocker answers: window.open gives null
    // and no window opens. The pane stays, connected.
    const item = await ownTabItem(owner, r);
    await expect(item).toBeEnabled({ timeout: 15_000 });
    await owner.evaluate(() => {
      window.open = () => null;
    });
    const pages = owner.context().pages().length;
    await item.click();
    await sleep(3000);
    expect(owner.context().pages().length, 'a window opened where it was blocked').toBe(pages);
    await expect(tab(owner, r)).toHaveCount(1);
    await expect(tab(owner, r)).toHaveAttribute('data-status', 'open');
    // Opened: the tab is live; the pane keeps its place, in the Workspace
    // and in the stored workspace, and holds no frame, no connection and no
    // relay allocation.
    //
    // The pane's allocations are the ones made after the reload, on the
    // owner's handle: whatever was held before it (an earlier spec's
    // allocation, or one a first try of this test left, which coturn keeps
    // until its lifetime ends) is not the pane's, and is not counted.
    const prior = relaySessions(own).seen;
    await owner.reload();
    await expect(tab(owner, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    const paneHeld = () => [...relaySessions(own).held].filter((s) => !prior.has(s));
    // Its connection's allocations, once they stop changing.
    let pane: string[] = [];
    await expect
      .poll(
        () => {
          const now = paneHeld();
          const same = now.length > 0 && now.length === pane.length && now.every((s) => pane.includes(s));
          pane = now;
          return same;
        },
        { timeout: 30_000, intervals: [2000], message: "the pane's relayed connection, made after the reload" },
      )
      .toBe(true);
    const before = relaySessions(own).seen;
    const p = await ownTab(owner, r);
    await expect(tab(owner, r)).toHaveAttribute('data-status', 'elsewhere', { timeout: 15_000 });
    // Its mark in place of the dot, named: the tab's button says it.
    await expect(tab(owner, r).getByTestId('tab-elsewhere')).toBeVisible();
    await expect(tab(owner, r).getByRole('button').first()).toHaveAccessibleName(new RegExp(`^${r.label} machine-c In its own tab$`));
    await expect(workspace(owner).getByRole('button', { name: `Connection: ${r.label}` }), 'a connection chip on a pane with no connection').toHaveCount(0);
    // The head's button is Use here now, in Open in its own tab's place.
    await expect(workspace(owner).getByRole('button', { name: `Use here: ${r.label}`, exact: true })).toBeVisible();
    await expect(workspace(owner).getByRole('button', { name: `Open in its own tab: ${r.label}`, exact: true })).toHaveCount(0);
    const placeholder = workspace(owner).getByTestId('pane-elsewhere');
    await expect(placeholder).toHaveText('In its own tabUse here');
    expect(await framed(owner, r), "the pane kept its frame").toBe(false);
    await expect
      .poll(async () => (await workspaceDoc(owner)).state.tabs.some((t) => t.ref === r.id), { timeout: 15_000 })
      .toBe(true);
    await expect
      .poll(() => pane.filter((s) => relaySessions(own).held.has(s)), {
        timeout: 60_000,
        message: "the pane's relay allocations, released: only the tab's are held",
      })
      .toEqual([]);
    expect(relayHeldSince(own, before), "the tab's own allocation").toBeGreaterThan(0);
    await owner.screenshot({ path: path.join(SCREENS, 'placeholder-desktop.png') });
    await owner.setViewportSize({ width: 390, height: 844 });
    await sleep(500);
    await owner.screenshot({ path: path.join(SCREENS, 'placeholder-390.png') });
    await owner.setViewportSize({ width: 1280, height: 800 });
    // A reload connects no second copy.
    await owner.reload();
    await expect(tab(owner, r)).toHaveAttribute('data-status', 'elsewhere', { timeout: 30_000 });
    await sleep(3000);
    expect(await framed(owner, r), 'a reload connected the pane again').toBe(false);
    await expect(tab(owner, r)).toHaveAttribute('data-status', 'elsewhere');
    // The tab's Workspaces link opens the Workspace, the pane in place, unconnected.
    const back = p.context().waitForEvent('page');
    await p.getByTestId('tab-workspace').click();
    const w = await back;
    await expect(w).toHaveURL(new RegExp(`^${D}/workspace`), { timeout: 30_000 });
    await expect(tab(w, r)).toHaveAttribute('data-status', 'elsewhere', { timeout: 30_000 });
    await w.close();
    // Use here: the pane is connected again.
    await useHere(owner, r);
    expect(await framed(owner, r)).toBe(true);
    await expect(workspace(owner).getByTestId('pane-elsewhere')).toHaveCount(0);
    await p.close();
  });

  test("OT-E13: the pane head: Open in its own tab is a button of its own, not in More too; at 390 and 320 px every control stays on one row and the name still shows", async ({ people: { owner } }) => {
    test.skip(test.info().project.name !== 'chromium', 'once, on Chromium');
    test.setTimeout(240_000);
    const a = await machineId(owner, 'a');
    const t = await createTerminal(owner, a, uniq('headterm'));
    const app = await connectApp(owner, a, uniq('headapp'));
    for (const r of [t, app]) {
      await owner.setViewportSize({ width: 1280, height: 800 });
      const own = await ownTabItem(owner, r);
      await expect(own).toBeEnabled({ timeout: 15_000 });
      await expect(tab(owner, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
      // One entry for one action: More has no own-tab item.
      await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
      await expect(owner.getByRole('menu')).toBeVisible();
      await expect(owner.getByRole('menuitem', { name: /own tab/ })).toHaveCount(0);
      await owner.keyboard.press('Escape');
      const head = workspace(owner).getByTestId('pane-head').filter({ has: owner.getByRole('button', { name: `Open in its own tab: ${r.label}`, exact: true }) });
      const beside = head.getByTestId('pane-beside');
      await expect(beside).toHaveAccessibleName(r.kind === 'app' ? `Open ${r.label} in another tab` : 'New terminal on machine-a');
      const buttons = [
        beside,
        own,
        head.getByRole('button', { name: `Full screen: ${r.label}`, exact: true }),
        head.getByRole('button', { name: `More: ${r.label}`, exact: true }),
      ];
      for (const width of [1280, 390, 320]) {
        await owner.setViewportSize({ width, height: 844 });
        await sleep(400);
        const box = await head.boundingBox();
        if (box === null) throw new Error(`no pane head at ${width} px`);
        expect(await head.evaluate((e) => e.scrollWidth - e.clientWidth), `the pane head overflows at ${width} px`).toBeLessThanOrEqual(0);
        expect(box.x + box.width, `the pane head is wider than the screen at ${width} px`).toBeLessThanOrEqual(width);
        // Every control on the head's one row, inside it.
        for (const b of buttons) {
          await expect(b).toBeVisible();
          const bb = await b.boundingBox();
          if (bb === null) throw new Error('a head button has no box');
          expect(bb.x + bb.width, `a head button leaves the head at ${width} px`).toBeLessThanOrEqual(box.x + box.width + 0.5);
          expect(Math.abs(bb.y + bb.height / 2 - (box.y + box.height / 2)), `a head button wrapped at ${width} px`).toBeLessThan(4);
        }
        // The name gives way last: some of it always shows.
        const name = await head.getByTestId('pane-name').evaluate((e) => e.clientWidth);
        expect(name, `the resource's name cut to nothing at ${width} px`).toBeGreaterThanOrEqual(40);
        if (width !== 320) await owner.screenshot({ path: path.join(SCREENS, `pane-head-${r.kind}-${width === 1280 ? 'desktop' : width}.png`) });
      }
    }
    await owner.setViewportSize({ width: 1280, height: 800 });
  });

  // The field report of 2026-12-08: a guest whose path needs the relay
  // opened a shared app in its own tab: "Couldn't connect", where his
  // Workspace connected over the relay. Machine c with its UDP blocked: only
  // the relay-only fallback (connection.ts, 11) connects, in the Workspace
  // and in the tab alike. Each tab connection request is logged with its
  // answer, so a refusal says what it was.
  async function ownTabRelayed(page: Page, r: Res, who: string): Promise<{ p: Page; answers: string[] }> {
    const item = await ownTabItem(page, r);
    await expect(item).toBeEnabled({ timeout: 15_000 });
    const opened = page.context().waitForEvent('page');
    await item.click();
    const p = await opened;
    const answers: string[] = [];
    p.on('response', (res) => {
      if (!res.url().endsWith('/__lem/tab/connections')) return;
      void res.text().then(
        (t) => {
          const line = `${Date.now()} ${res.status()} ${res.status() === 201 ? '(permit)' : t}`;
          answers.push(line);
          console.log(`[${who} tab connections] ${line}`);
        },
        () => {},
      );
    });
    p.on('pageerror', (e) => console.log(`[${who} tab pageerror] ${e.message}`));
    await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 45_000 });
    return { p, answers };
  }

  for (const who of ['owner', 'guest'] as const) {
    test(`OT-E09 (${who}): an app on a machine only the relay-only fallback reaches opens in its own tab from the Workspace, whose pane lets go of it`, async ({ people: { owner, grantee } }) => {
      test.skip(test.info().project.name !== 'chromium', 'the relay path once, on Chromium');
      test.setTimeout(300_000);
      const c = await machineId(owner, 'c');
      const r = await connectApp(owner, c, uniq(`rel${who[0]}`));
      const page = who === 'owner' ? owner : grantee;
      if (who === 'guest') await share(owner, grantee, r, /Can use/);
      await ask('udp-block c');
      try {
        if (who === 'guest') await openShared(grantee, r);
        else {
          // The Workspace's own tab of r reconnects under the block.
          await go(owner, '/workspace');
          await tab(owner, r).click();
        }
        await expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 60_000 });
        await expect(tab(page, r)).toHaveAttribute('data-path', 'relay');
        const { p, answers } = await ownTabRelayed(page, r, who);
        const status = p.getByTestId('tab-status');
        await expect
          .poll(async () => status.getAttribute('data-status'), { timeout: 60_000, intervals: [500] })
          .toMatch(/^(open|failed|closed|limited)$/);
        // Settled: whatever the fallback does next.
        await sleep(20_000);
        const end = await status.getAttribute('data-status');
        console.log(`MEASURE ot-e09: ${who}'s own tab ended ${end}; its tab connection answers: ${JSON.stringify(answers)}`);
        expect(end, `the ${who}'s own tab over the relay (answers: ${answers.join(' | ')})`).toBe('open');
        await contentFrame(p, r);
        await p.close();
      } finally {
        await ask('udp-open c');
      }
    });
  }

  test('OT-E10: a guest has a shared app open in two dashboard pages on a machine only the relay-only fallback reaches: both connect', async ({ people: { owner, grantee } }) => {
    test.skip(test.info().project.name !== 'chromium', 'the relay path once, on Chromium');
    test.setTimeout(300_000);
    const c = await machineId(owner, 'c');
    const r = await connectApp(owner, c, uniq('relw'));
    await share(owner, grantee, r, /Can use/);
    await ask('udp-block c');
    const second = await grantee.context().newPage();
    try {
      // Each page's fallback replaces its own 'auto' attempt: neither
      // finds the other's given-up attempt still counted (connection.ts, 14).
      await openShared(grantee, r);
      await expect(tab(grantee, r)).toHaveAttribute('data-path', 'relay');
      await openShared(second, r);
      await expect(tab(second, r)).toHaveAttribute('data-path', 'relay');
    } finally {
      await second.close();
      await ask('udp-open c');
    }
  });

  test("OT-E11: a guest's third place is refused, and his tab says why and what to do; closing one, Reconnect connects", async ({ people: { owner, grantee } }) => {
    test.skip(test.info().project.name !== 'chromium', 'once, on Chromium');
    test.setTimeout(300_000);
    const a = await machineId(owner, 'a');
    const r = await connectApp(owner, a, uniq('third'));
    await share(owner, grantee, r, /Can use/);
    await openShared(grantee, r);
    const second = await grantee.context().newPage();
    await openShared(second, r);
    // A third dashboard page's pane is refused too; the own tab is opened
    // from that pane, so the two open places stay open whether or not the
    // pane stays once its tab opens.
    const third = await grantee.context().newPage();
    await go(third, '/shared');
    await third.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${r.label}` }).click({ timeout: 30_000 });
    await expect(tab(third, r)).toHaveAttribute('data-status', 'failed', { timeout: 45_000 });
    const { p } = await ownTabRelayed(third, r, 'third');
    await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'failed', { timeout: 45_000 });
    const down = p.getByTestId('tab-down');
    await expect(down.getByTestId('tab-down-text')).toHaveText(
      'You already have this app open in two places. Close one of them, then reconnect.',
    );
    // As the text says: one of the two closed (the third page, whose pane
    // holds nothing, stays), Reconnect connects, and the words go.
    await second.close();
    await down.getByRole('button', { name: 'Reconnect' }).click();
    await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    await expect(down).toHaveCount(0);
    await contentFrame(p, r);
    await p.close();
    await third.close();
  });

  test("OT-E14: the tab bar's connection state opens the Workspace's Connection dialog: direct on machine a, relayed on machine c; Reconnect and Relay only work, on the tab's own routes", async ({ people: { owner } }) => {
    test.skip(test.info().project.name !== 'chromium', 'the relay path once, on Chromium');
    test.setTimeout(300_000);
    // What the tab's page asks of the dashboard's origin (D, where the
    // cookie session lives) while its dialog works: nothing.
    const onD = (p: Page): string[] => {
      const seen: string[] = [];
      p.on('request', (q) => {
        if (new URL(q.url()).origin === D) seen.push(`${q.method()} ${q.url()}`);
      });
      return seen;
    };
    const dialogOf = async (p: Page) => {
      await p.getByTestId('tab-status').click();
      const d = p.getByRole('dialog', { name: 'Connection' });
      await expect(d).toBeVisible();
      return d;
    };
    // Machine a: direct.
    const a = await machineId(owner, 'a');
    const r = await createTerminal(owner, a, uniq('connt'));
    const p = await ownTab(owner, r);
    const fromA = onD(p);
    const status = p.getByTestId('tab-status');
    await expect(status).toHaveText('Connected · direct', { timeout: 30_000 });
    // Keys while the dialog is open stay out of the terminal: the terminal
    // has the focus (its shell answers), the dialog opens from the chip, a
    // word and Escape are typed; the dialog closes and the shell never saw
    // the word.
    const f = await termFrame(p, owner, r);
    await typeIn(p, f, `echo focus-$((6*7))\r`, 'focus-42');
    await status.click();
    await expect(p.getByRole('dialog', { name: 'Connection' })).toBeVisible();
    const kept = uniq('kept');
    await p.keyboard.type(kept);
    await p.keyboard.press('Escape');
    await expect(p.getByRole('dialog', { name: 'Connection' }), 'Escape left the dialog open').toBeHidden();
    await p.waitForTimeout(1000);
    await expect(f.locator('.lem-test-rows'), `${SECURE} keys typed into the dialog reached the terminal`).not.toContainText(kept);
    // The dialog gone, the keys are back in the terminal, which had them
    // when it opened: typing goes on without a click (ADR-0015 §6).
    await expect.poll(() => f.evaluate(() => document.hasFocus()), { timeout: 5_000 }).toBe(true);
    await p.keyboard.type(`echo back-$((6*7))\r`);
    await expect(f.locator('.lem-test-rows'), 'typing after the dialog closed did not reach the terminal').toContainText('back-42');
    let d = await dialogOf(p);
    await expect(d.getByTestId('connection-path')).toHaveText('Direct');
    await expect(d).toContainText(`${r.label} on machine-a`);
    // Relay only: the tab reconnects through the relay.
    await d.getByRole('button', { name: 'Relay only' }).click();
    await expect(d).toBeHidden();
    await expect(status).toHaveText('Connected · relay only', { timeout: 45_000 });
    await typeIn(p, await termFrame(p, owner, r), `echo relay-only-$((6*7))\r`, 'relay-only-42');
    // Allow direct, then Reconnect: connected again each time, and the shell
    // still answers.
    d = await dialogOf(p);
    await expect(d.getByTestId('connection-path')).toHaveText('Relay only');
    await d.getByRole('button', { name: 'Allow direct' }).click();
    await expect(status).toHaveText('Connected · direct', { timeout: 45_000 });
    d = await dialogOf(p);
    await d.getByRole('button', { name: /^Reconnect \(\d+\)$/ }).click();
    await expect(d).toBeHidden();
    await expect(status).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    await typeIn(p, await termFrame(p, owner, r), `echo again-$((6*7))\r`, 'again-42');
    expect(fromA, `${SECURE} the tab's dialog called the dashboard's cookie origin`).toEqual([]);
    await p.close();
    // Machine c, behind NAT: relayed.
    const c = await machineId(owner, 'c');
    const rc = await createTerminal(owner, c, uniq('connc'));
    const pc = await ownTab(owner, rc);
    const fromC = onD(pc);
    await expect(pc.getByTestId('tab-status')).toHaveText('Connected · relayed', { timeout: 45_000 });
    d = await dialogOf(pc);
    await expect(d.getByTestId('connection-path')).toHaveText('Relayed');
    await d.getByRole('button', { name: /^Reconnect \(\d+\)$/ }).click();
    await expect(pc.getByTestId('tab-status')).toHaveText('Connected · relayed', { timeout: 45_000 });
    await pc.screenshot({ path: test.info().outputPath('tab-status-relayed.png') });
    d = await dialogOf(pc);
    await pc.screenshot({ path: test.info().outputPath('tab-connection-dialog.png') });
    await pc.setViewportSize({ width: 390, height: 844 });
    await pc.keyboard.press('Escape');
    await expect(pc.getByTestId('tab-status')).toBeVisible();
    await pc.screenshot({ path: test.info().outputPath('tab-bar-390.png') });
    expect(fromC, `${SECURE} the tab's dialog called the dashboard's cookie origin`).toEqual([]);
    await pc.close();
  });
});

// ---- own tabs off -----------------------------------------------------------

test.describe('own tabs off (the samesite lane)', () => {
  test.skip(OWN_TABS, 'own tabs are on in this lane');

  test('OT-E08: no way into a tab: no menu item, /tab/<label> is not a page, and a t host top-level is the refusal page (OT-19)', async ({ people: { owner } }) => {
    const a = await machineId(owner, 'a');
    const r = await createTerminal(owner, a, uniq('offt'));
    const me = await owner.request.get(`${D}/v1/me`, { headers: await asPage(owner) });
    expect(((await me.json()) as { own_tab?: boolean }).own_tab, `${SECURE} me.response offers own tabs where they are off`).not.toBe(true);
    await go(owner, '/workspace');
    await tab(owner, r).click();
    await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
    await expect(owner.getByRole('menu')).toBeVisible();
    await expect(owner.getByRole('menuitem', { name: /^Open in its own tab/ }), `${SECURE} the Workspace offers an own tab where they are off`).toHaveCount(0);
    await expect(workspace(owner).getByRole('button', { name: /^Open in its own tab/ }), `${SECURE} the Workspace offers an own tab where they are off`).toHaveCount(0);
    await owner.keyboard.press('Escape');
    const t = await tabOriginOf(owner, r);
    const label = new URL(t).hostname.split('.')[0] ?? '';
    await owner.goto(`${D}/tab/${label}`);
    await expect(owner.getByRole('heading', { name: 'Page not found' }), `${SECURE} /tab/<label> is a page where own tabs are off`).toBeVisible({ timeout: 20_000 });
    const top = await owner.context().newPage();
    const reqs = watchRequests(owner.context());
    await top.goto(`${t}/`);
    await expect(top.locator('body'), `${SECURE} a t host served the shell where own tabs are off`).toContainText('only works inside the Lem dashboard');
    await sleep(1500);
    expect(reqs.filter((q) => new URL(q.url()).pathname.startsWith('/__lem/tab/')).map((q) => q.url()), `${SECURE} the t host ran the shell where own tabs are off`).toEqual([]);
    expect(SUFFIX).toBe('u.lem.test');
  });
});
