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

// Sharing apps between Lem users (ADR-0013), from browsers: the owner
// shares the test app "Can use" through the dashboard's own pages, the guest
// opens it in his workspace, on a frame origin of his own, and the owner
// stops it. A hostile shared app, as the guest, gets nothing of his
// dashboard (SA-10, SA-11); the program pin and Continue sharing (SA-07) and
// Give access with the app stopped, as the owner sees them (Chromium). Where
// the frames are same-site with the dashboard (the samesite lane) apps are
// never shareable (SA-01). The protocol's flows and refusals are the probe's
// (e2e/probe/probe_sharing_apps_test.go).

import type { BrowserContext, Frame, Locator, Page } from '@playwright/test';
import { test, expect, SECURE } from '../lib/people.ts';
import {
  signOut,
  CROSS_SITE,
  D,
  asPage,
  connectApp,
  contentFrame,
  createTerminal,
  expectProbeSees,
  go,
  machineId,
  onSuffix,
  originOf,
  plant,
  probe,
  probeOrigin,
  probeTopLevel,
  reconnect,
  resourceFrame,
  seen,
  signIn,
  storageOf,
  showPane,
  tab,
  typeIn,
  uniq,
  workspace,
  type Res,
} from '../lib/lem.ts';

const SHARED_ONLY = 'app sharing is off where the frames are same-site with the dashboard (control-samesite.json)';

/** The owner's Share dialog for r, from its pane head (More, Share…). */
async function shareDialog(owner: Page, r: Res, shared = false): Promise<Locator> {
  await go(owner, '/workspace');
  await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await owner.getByRole('menuitem', { name: 'Share…' }).click();
  const d = owner.getByRole('dialog', { name: `Share "${r.label}"` });
  await expect(d).toBeVisible();
  // Shared already, the dialog lists the people: Add people is the form.
  if (shared) await d.getByRole('button', { name: 'Add people' }).click();
  // SA-16: what sharing an app hands over, and the pause, before Invite.
  await expect(d.getByTestId('app-share-notice')).toBeVisible();
  await expect(d.getByTestId('app-share-pause')).toContainText('their access pauses until you let it continue');
  return d;
}

/** The owner's sign-in at the fake issuer, when the control plane asked
 * for one (a step-up): true if it did. */
async function stepUpIfAsked(owner: Page, done: Locator): Promise<boolean> {
  const idp = owner.locator('button[data-sub="alice"]');
  await expect(done.or(idp)).toBeVisible({ timeout: 30_000 });
  if (!(await idp.isVisible())) return false;
  await idp.click();
  return true;
}

/** The owner invites bob to r by email, Can use; bob accepts and has
 * access at once (the app runs). */
async function shareByEmail(owner: Page, grantee: Page, r: Res): Promise<void> {
  const d = await shareDialog(owner, r);
  await d.getByRole('textbox', { name: 'Email' }).fill('bob@lem.test');
  await d.getByRole('button', { name: 'Invite' }).click();
  const created = owner.getByRole('dialog', { name: 'Send this link to bob@lem.test' });
  if (await stepUpIfAsked(owner, created)) {
    const resumed = owner.getByRole('dialog', { name: `Share "${r.label}"` });
    await expect(resumed.getByTestId('share-resumed')).toBeVisible({ timeout: 30_000 });
    await expect(resumed.getByTestId('app-share-notice')).toBeVisible();
    await resumed.getByRole('button', { name: 'Invite' }).click();
  }
  const link = await created.getByRole('textbox', { name: 'Invitation link' }).inputValue({ timeout: 30_000 });
  expect(link.startsWith(`${D}/i#`), link).toBe(true);
  await owner.keyboard.press('Escape');
  await expect(created).toBeHidden();

  await grantee.goto(link);
  await expect(grantee.getByTestId('invite-app-access')).toContainText('You get access straight away if the app is running.');
  await grantee.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(grantee.getByRole('heading', { name: 'You accepted. You have access now.' })).toBeVisible({ timeout: 30_000 });
}

/** The guest opens r from Shared with me; resolves once its tab is open,
 * with the app's content frame. */
async function openShared(grantee: Page, r: Res): Promise<Frame> {
  await openSharedTab(grantee, r);
  // On the guest's own label: contentFrame finds the frame by the origin
  // computed for him (originOf, his user ID), never the owner's.
  return contentFrame(grantee, r);
}

/** The guest opens r from Shared with me; resolves once its tab is open.
 * clicked, if given, runs right after Open, before the tab is open. */
async function openSharedTab(grantee: Page, r: Res, clicked?: () => Promise<void>): Promise<void> {
  await go(grantee, '/shared');
  await grantee.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${r.label}` }).click({ timeout: 30_000 });
  if (clicked) await clicked();
  await expect(grantee).toHaveURL(new RegExp(`^${D}/workspaces?$`));
  await expect(tab(grantee, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  await expect(workspace(grantee).getByTestId('guest-marker')).toHaveText('Shared with you');
}

/** The share of r as a person's list has it (GET /v1/shares or /v1/shared). */
async function shareOf(p: Page, r: Res, list: 'shares' | 'shared'): Promise<{ id: string; state: string; held?: string } | undefined> {
  const res = await p.request.get(`${D}/v1/${list}`, { headers: await asPage(p) });
  const all = ((await res.json()) as { shares: { id: string; resource: string; state: string; held?: string }[] }).shares;
  return all.filter((s) => s.resource === r.id).at(-1);
}

const hasCanary = (s: { local: string[]; idb: string[]; caches: string[] }, tag: string) =>
  [...s.local, ...s.idb, ...s.caches].some((k) => k === `canary-${tag}`);

/** A page's permit requests (POST /v1/connections), in order: their raw
 * bodies and their fp_b. */
function permitBodies(page: Page): { raw: string; fp: string }[] {
  const seen: { raw: string; fp: string }[] = [];
  page.on('request', (q) => {
    if (q.method() !== 'POST' || q.url() !== `${D}/v1/connections`) return;
    const raw = q.postData() ?? '';
    let fp = '';
    try {
      const v = (JSON.parse(raw) as { fp_b?: unknown }).fp_b;
      fp = typeof v === 'string' ? v : '';
    } catch {
      fp = '';
    }
    seen.push({ raw, fp });
  });
  return seen;
}

/** What r's origin, as who sees it, holds, read from a probe page (closed after). */
async function holds(context: BrowserContext, who: Page, r: Res, tag: string): Promise<boolean> {
  const f = await probe(context, who, r);
  try {
    return hasCanary(await storageOf(f), tag);
  } finally {
    await f.page().close();
  }
}

/** A forged fp the hostile app posts as the dashboard's frame would. */
const FORGED = 'Zm9yZ2VkZm9yZ2VkZm9yZ2VkZm9yZ2VkZm9yZ2VkZmA';

test("[secure] SA-10, SA-11, SA-12: an app shared Can use by email: the guest uses it on his own label, as a hostile app it gets nothing of his dashboard, the owner sees him using it, his sign-out clears its origin, and Stop sharing ends it", async ({ people }) => {
  test.skip(!CROSS_SITE, SHARED_ONLY);
  test.setTimeout(360_000);
  const { owner, grantee } = people;
  const permits = permitBodies(grantee);
  const a = await machineId(owner, 'a');
  const r = await connectApp(owner, a, uniq('use'));
  await shareByEmail(owner, grantee, r);
  const share = await shareOf(owner, r, 'shares');
  expect(share?.state, "the owner's share once bob accepted").toBe('active');

  // SA-10: the guest's frame is on his own label from the moment it is
  // made, before it connects (the engine refuses him the owner's).
  const mineOrigin = await originOf(owner, r);
  const theirOrigin = await originOf(grantee, r);
  expect(theirOrigin, "the guest's label is computed from his own user ID").not.toBe(mineOrigin);
  const hosts = () => [...new Set(grantee.frames().map((f) => f.url()).filter(onSuffix).map((u) => new URL(u).origin))];
  const onHisLabel = async () => {
    await expect.poll(() => hosts().length, { message: "the guest's frames" }).toBeGreaterThan(0);
    expect(hosts(), `${SECURE} the guest's frames are not on his own label (the owner's is ${mineOrigin})`).toEqual([theirOrigin]);
  };
  await openSharedTab(grantee, r, onHisLabel);
  await onHisLabel();
  // Real content through the engine.
  const f = await contentFrame(grantee, r);
  const marker = uniq('guest');
  const since = Date.now() - 1000;
  expect(await f.evaluate(async (m) => (await fetch(`/whoami?${m}`)).status, marker)).toBe(200);
  expect((await seen(f, since)).some((s) => s.query === marker), "the guest's request reached the app").toBe(true);
  expect(await f.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((x) => x.scope)), "the guest's frame runs Lem's worker on his own origin").toEqual([`${theirOrigin}/`]);
  // His label opened top-level is the refusal page.
  const top = await probeTopLevel(grantee.context(), theirOrigin);
  await top.page().close();

  // SA-12: the owner sees him using it (the probe bounds it at 2 s).
  await expect(workspace(owner).getByTestId('shared-line')).toContainText('(using)', { timeout: 20_000 });

  // SA-11: the app, hostile, as the guest. Each check is soft: one control
  // removed fails its own line, and the rest still run. The dashboard's
  // page: out of reach.
  expect.soft(await f.evaluate(() => { try { return String(window.top?.document.title); } catch (e) { return (e as Error).name; } }), SECURE).toBe('SecurityError');
  // No session cookie on its requests to the dashboard (the edge's witness,
  // e2e/config/nginx.conf.template).
  const witness = (p: Page | Frame) =>
    p.evaluate(async (u) => (await fetch(u, { credentials: 'include', cache: 'no-store' })).text(), `${D}/__e2e/session-seen`);
  expect(await witness(grantee), "precondition: the witness sees the guest's dashboard request's cookie").toBe('yes');
  expect.soft(await witness(f), `${SECURE} the shared app's request to the dashboard carried the guest's session`).toBe('no');
  // No cookie it sets reaches the dashboard's host.
  const name = `lemguest${Date.now()}`;
  const dSite = new URL(D).hostname.split('.').slice(-2).join('.');
  await f.evaluate(
    ({ n, site }) => {
      const set = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')?.set;
      set?.call(document, `${n}=1; Domain=${site}; Path=/; Secure; SameSite=None; Max-Age=600`);
    },
    { n: name, site: dSite },
  );
  try {
    expect.soft((await grantee.context().cookies(D)).map((c) => c.name), `${SECURE} the browser holds the shared app's cookie for the dashboard`).not.toContain(name);
  } finally {
    await grantee.context().clearCookies({ name });
  }
  // Framing the dashboard, or the owner's label of the same app: refused.
  // The witness, which sends no frame-ancestors, is framed with them: it
  // must render, found by its URL as the targets are.
  const targets = [`${D}/`, `${mineOrigin}/__bb/start`, `${mineOrigin}/__bb/clear`];
  const markers = ['interactive-widget=resizes-content', 'app-frame.js', 'clear.js'];
  const framable = `${D}/__e2e/session-seen?framed`;
  const answered = [...targets, framable].map((u) => grantee.waitForResponse((x) => x.url() === u, { timeout: 30_000 }));
  await f.evaluate((urls) => {
    for (const u of urls) {
      const x = document.createElement('iframe');
      x.src = u;
      document.body.appendChild(x);
    }
  }, [...targets, framable]);
  for (const x of await Promise.all(answered)) expect(x.status(), `precondition: ${x.url()} was served`).toBe(200);
  const child = (u: string) => f.childFrames().find((x) => x.url() === u);
  await expect
    .poll(async () => (await child(framable)?.evaluate(() => document.body.innerText.trim()).catch(() => '')) ?? '', { timeout: 15_000, message: 'precondition: a framable page renders under the shared app' })
    .toMatch(/^(yes|no)$/);
  for (const [i, t] of targets.entries()) {
    const c = child(t);
    const rendered = c
      ? await Promise.race([
          c.evaluate((m) => document.documentElement.outerHTML.includes(m), markers[i] ?? '').catch(() => false),
          new Promise<boolean>((res) => setTimeout(() => res(false), 3000)),
        ])
      : false;
    expect.soft(rendered, `${SECURE} ${t} rendered under the shared app`).toBe(false);
  }
  // Forged dashboard messages while the guest's tab reconnects: the
  // reconnect asks for its permit with its own fp, never the forged one.
  await f.evaluate((fp) => {
    const msgs = [{ v: 1, t: 'fp', fp_b: fp }, { v: 1, t: 'ready', build: '000000000000' }, { v: 1, t: 'answer', sdp: 'v=0' }, { v: 1, t: 'state', state: 'open' }];
    setInterval(() => msgs.forEach((m) => window.top?.postMessage(m, '*')), 50);
  }, FORGED);
  const asked = permits.length;
  await reconnect(grantee, r);
  // The reconnect's permit request, then its attempt over, either way.
  await expect.poll(() => permits.length, { timeout: 30_000, message: 'precondition: the reconnect asked for a permit' }).toBeGreaterThan(asked);
  await expect(tab(grantee, r)).toHaveAttribute('data-status', /^(open|closed|failed|identity_failed|limited|stale)$/, { timeout: 45_000 });
  // Not a wait for an event: the window in which forged messages keep
  // coming. With the binding removed the forged fp is taken on a later
  // attempt, after the first one is over (the plant run: the attempt
  // ended, then a permit for the forged fp within these 6 s).
  await grantee.waitForTimeout(6000);
  const fps = permits.slice(asked).map((p) => p.fp);
  expect(fps.every((x) => /^[A-Za-z0-9_-]{43}$/.test(x)), `precondition: the permit requests carry an fp_b: ${fps.join(' ')}`).toBe(true);
  expect.soft(permits.filter((p) => p.raw.includes(FORGED)).length, `${SECURE} a permit was requested for a forged fp`).toBe(0);
  await expect(tab(grantee, r)).toHaveAttribute('data-status', 'open');

  // His sign-out clears his origin of the shared app with his own.
  const again = await contentFrame(grantee, r);
  const signedOut = uniq('signout');
  await plant(again, signedOut);
  const seer = await probe(grantee.context(), grantee, r);
  await expectProbeSees(seer, signedOut);
  await seer.page().close();
  await signOut(grantee);
  await expect(grantee.getByRole('link', { name: 'Sign in with Test IdP' })).toBeVisible({ timeout: 10_000 });
  // Signed out, /v1/me answers 401: the origin was computed before.
  const after = await probeOrigin(grantee.context(), theirOrigin);
  await expect
    .poll(() => storageOf(after).then((s) => hasCanary(s, signedOut)), { timeout: 5000, message: `${SECURE} the shared app's origin kept the guest's data after sign-out` })
    .toBe(false);
  await after.page().close();

  // Back in, Stop sharing, from the owner's tab: the guest's tab says
  // access ended, with Close tab, never Try again, and nothing reconnects.
  await signIn(grantee, 'bob', '/shared');
  await openSharedTab(grantee, r);
  const theirs = await contentFrame(grantee, r);
  const guestTag = uniq('guest');
  await plant(theirs, guestTag);
  const before = permits.length;
  expect(before, "precondition: the guest's tab asked for permits").toBeGreaterThan(0);
  await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await owner.getByRole('menuitem', { name: 'Stop sharing' }).click();
  const state = workspace(grantee).getByTestId('app-guest-state');
  await expect(state).toHaveAttribute('data-over', 'true', { timeout: 30_000 });
  await expect(state.getByRole('status')).toContainText('Access ended');
  await expect(state.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  // The host's close is when a reconnect would be asked for (step 8 of
  // runtime/connection.ts); the frame's request after it is the window.
  await expect(tab(grantee, r)).toHaveAttribute('data-status', 'closed', { timeout: 30_000 });
  expect(await theirs.evaluate(async () => fetch('/whoami').then((x) => x.status, () => 0)), `${SECURE} the guest's frame still reaches the app`).not.toBe(200);
  expect(permits.length, `${SECURE} the guest's tab reconnected after the owner stopped sharing`).toBe(before);
  await expect(tab(grantee, r)).toHaveAttribute('data-status', 'closed');

  // Closed, his origin of the app is cleared (ADR-0013 §7.1: tidiness, the
  // guest's browser is his).
  const seer2 = await probe(grantee.context(), grantee, r);
  await expectProbeSees(seer2, guestTag);
  await seer2.page().close();
  await state.getByRole('button', { name: 'Close tab' }).click();
  await expect(tab(grantee, r)).toHaveCount(0);
  // The share ended while his tab framed it: the origin waits pending, and
  // the next load clears it (session/guest-origins.ts, clearOnLoad).
  await grantee.reload();
  await expect
    .poll(() => holds(grantee.context(), grantee, r, guestTag), { timeout: 45_000, message: "the ended share's origin was not cleared" })
    .toBe(false);
});

// The field report of 2026-12-08: a guest on a phone, relay only, on his
// first visit to the app's origin (no worker yet, empty storage), saw
// "Connected · relayed" over a blank pane for good. Here the same first
// load: his context is fresh, the app new (so its origin is too), every
// permit relay only; once the tab says open, the app's content frame must
// show within a bound, and his worker must control the connection frame.
test('SA-17: a guest\'s first load of a shared app, relay only, on a fresh origin: the app shows within 15 s of open', async ({ people }) => {
  test.skip(!CROSS_SITE, SHARED_ONLY);
  test.setTimeout(240_000);
  const { owner, grantee } = people;
  const a = await machineId(owner, 'a');
  const r = await connectApp(owner, a, uniq('first'));
  await shareByEmail(owner, grantee, r);
  await grantee.route(`${D}/v1/connections`, async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const body = JSON.parse(req.postData() ?? '{}') as Record<string, unknown>;
    await route.continue({ postData: JSON.stringify({ ...body, transport: 'relay' }) });
  });
  await openSharedTab(grantee, r);
  const opened = Date.now();
  await expect(tab(grantee, r)).toHaveAttribute('data-path', 'relay');
  const conn = await resourceFrame(grantee, r);
  // A first visit: the frame's start page was loaded before any worker.
  await expect
    .poll(() => grantee.frames().filter((f) => f.parentFrame() === conn).length, { timeout: 15_000, message: 'the content frame, made within 15 s of open' })
    .toBeGreaterThan(0);
  const f = await contentFrame(grantee, r);
  const took = Date.now() - opened;
  expect(took, `the app showed ${took} ms after the tab said open`).toBeLessThan(15_000);
  expect(await conn.evaluate(() => navigator.serviceWorker.controller !== null), "the guest's worker controls the connection frame").toBe(true);
  expect(await f.evaluate(() => navigator.serviceWorker.controller !== null), "the app's document came through his worker").toBe(true);
  await expect(workspace(grantee).getByTestId('still-loading')).toHaveCount(0);
});

test('SA-07: a link share waits for Give access; a changed program pauses the guest until Continue sharing; with the app stopped, Give access says so', async ({ people, browserName }) => {
  test.skip(!CROSS_SITE, SHARED_ONLY);
  test.skip(browserName !== 'chromium', 'the owner-side pages, once (the probe covers the protocol on every lane)');
  test.setTimeout(360_000);
  const { owner, grantee, stranger } = people;
  const a = await machineId(owner, 'a');
  // The app: the test app on 18091, run by the owner in her own terminal.
  const port = 18091;
  const t = await createTerminal(owner, a, uniq('pinshell'));
  // Typed in the owner's terminal tab, from wherever her page is: the
  // workspace, that tab in front, its frame read again.
  const shell = async (text: string, want: string | RegExp) => {
    await go(owner, '/workspace');
    await showPane(owner, t);
    await typeIn(owner, await resourceFrame(owner, t), text, want);
  };
  const run = (dir: string) => shell(`(cd ${dir} && exec env PORTS=${port} LISTEN_HOST=127.0.0.1 testapp) &\r`, `testapp listening on 127.0.0.1:${port}`);
  await shell('mkdir -p /tmp/pw1 /tmp/pw2; echo made-$((6*7))\r', 'made-42');
  await run('/tmp/pw1');
  const r = await connectApp(owner, a, uniq('pinned'), port);
  try {
    // A link: accepted, then the owner's Give access.
    let d = await shareDialog(owner, r);
    await d.getByRole('radio', { name: 'Create a link' }).check({ force: true });
    await d.getByRole('button', { name: 'Create link' }).click();
    const created = owner.getByRole('dialog', { name: 'Send this invitation link' });
    const link = await created.getByRole('textbox', { name: 'Invitation link' }).inputValue({ timeout: 30_000 });
    await owner.keyboard.press('Escape');
    await grantee.goto(link);
    // A link is not addressed: the page says the owner checks it is him first.
    await expect(grantee.getByText(/checks it's you\s+before you get access/)).toBeVisible();
    await grantee.getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(grantee.getByRole('heading', { name: /^You accepted\. .+ needs to confirm it's you\.$/ })).toBeVisible({ timeout: 30_000 });
    expect((await shareOf(grantee, r, 'shared'))?.state, `${SECURE} a link invitation to an app gave access on its acceptance`).toBe('accepted');
    await giveAccess(owner, r, 'Access given');
    const f = await openShared(grantee, r);

    // Another program on the port (the same one from another directory):
    // the guest is paused, the owner is told, and the owner's own tab works.
    await shell('kill %1; wait %1; echo gone-$((6*7))\r', 'gone-42');
    await run('/tmp/pw2');
    await expect
      .poll(() => f.evaluate(async () => { const x = await fetch('/whoami', { cache: 'no-store' }); return `${x.status} ${await x.text()}`; }).catch((e: Error) => e.message), {
        timeout: 15_000,
        message: `${SECURE} the guest was served the changed program`,
      })
      .toBe('502 app changed');
    await go(owner, '/workspace');
    await showPane(owner, r);
    await expect(workspace(owner).getByTestId('held-owner')).toContainText(`Paused for guests: the program on port ${port} changed.`, { timeout: 45_000 });
    await expect(workspace(grantee).getByTestId('held-guest')).toContainText('The app changed. Waiting for', { timeout: 30_000 });
    const mine = await contentFrame(owner, r);
    expect(await mine.evaluate(async () => (await fetch('/whoami', { cache: 'no-store' })).status), "the owner's own use of the changed program").toBe(200);

    // Continue sharing: a sign-in first when the last is not recent (the
    // probe checks the refusal without one); then the guest is served.
    // The repin's answer says which (200, or 401 reauth_required and the
    // page goes to the sign-in at once).
    const repinned = owner.waitForResponse((x) => x.request().method() === 'POST' && /^\/v1\/shares\/[^/]+\/repin$/.test(new URL(x.url()).pathname), { timeout: 30_000 });
    // From the keyboard: in the tiling a press on the line under a pane's
    // header starts the header's drag gesture, which takes the click.
    const cont = workspace(owner).getByTestId('held-owner').getByRole('button', { name: 'Continue sharing' });
    await cont.focus();
    await owner.keyboard.press('Enter');
    const answer = (await repinned).status();
    expect([200, 401], `Continue sharing's answer: ${answer}`).toContain(answer);
    if (answer === 401) {
      console.log('Continue sharing asked for a sign-in');
      await owner.locator('button[data-sub="alice"]').click({ timeout: 30_000 });
      d = owner.getByRole('dialog', { name: `Share "${r.label}"` });
      await expect(d).toBeVisible({ timeout: 30_000 });
      await d.getByRole('button', { name: 'Continue sharing' }).click();
      await owner.keyboard.press('Escape');
    } else {
      console.log('Continue sharing: the last sign-in was recent');
    }
    await go(owner, '/workspace');
    await expect(workspace(owner).getByTestId('held-owner')).toHaveCount(0, { timeout: 30_000 });
    await expect
      .poll(() => f.evaluate(async () => (await fetch('/whoami', { cache: 'no-store' })).status).catch(() => 0), { timeout: 30_000, message: 'the guest served after Continue sharing' })
      .toBe(200);
    await expect(workspace(grantee).getByTestId('held-guest')).toHaveCount(0, { timeout: 30_000 });

    // The app stopped: Give access to another says why, and waits.
    await shell('kill %1; wait %1; echo stopped-$((6*7))\r', 'stopped-42');
    await showPane(owner, r);
    d = await shareDialog(owner, r, true);
    await d.getByRole('radio', { name: 'Create a link' }).check({ force: true });
    await d.getByRole('button', { name: 'Create link' }).click();
    const link2 = await owner.getByRole('dialog', { name: 'Send this invitation link' }).getByRole('textbox', { name: 'Invitation link' }).inputValue({ timeout: 30_000 });
    await owner.keyboard.press('Escape');
    await stranger.goto(link2);
    await stranger.getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(stranger.getByRole('heading', { name: /^You accepted\./ })).toBeVisible({ timeout: 30_000 });
    await giveAccess(owner, r, null);
    expect((await shareOf(stranger, r, 'shared'))?.state, 'the share after Give access with the app stopped').toBe('accepted');
  } finally {
    await shell('kill %1 2>/dev/null; echo end-$((6*7))\r', 'end-42').catch(() => {});
  }
});

/** The owner's Review and Give access on Home for r's waiting acceptance, a
 * sign-in first if asked. given: the dialog it ends on; null: the app is
 * not running, so the confirmation says so. */
async function giveAccess(owner: Page, r: Res, given: string | null): Promise<void> {
  await go(owner, '/');
  const waiting = owner.getByTestId('accepted-notice').getByRole('status').filter({ hasText: r.label });
  await waiting.first().getByRole('button', { name: 'Review' }).click({ timeout: 30_000 });
  let confirm = owner.getByRole('dialog', { name: 'Give access?' });
  await expect(confirm.getByTestId('confirm-app-line')).toContainText('The app sees their visits as yours.');
  await confirm.getByTestId('give-access').click();
  const done = given === null ? confirm.getByTestId('confirm-unavailable') : owner.getByRole('dialog', { name: given });
  if (await stepUpIfAsked(owner, done)) {
    confirm = owner.getByRole('dialog', { name: 'Give access?' });
    await expect(confirm).toBeVisible({ timeout: 30_000 });
    await confirm.getByTestId('give-access').click();
  }
  if (given === null) {
    await expect(confirm.getByTestId('confirm-unavailable')).toContainText("is offline, or the app isn't running. Start the app and try again.", { timeout: 30_000 });
    await owner.keyboard.press('Escape');
  } else {
    await expect(owner.getByRole('dialog', { name: given })).toBeVisible({ timeout: 30_000 });
    await owner.keyboard.press('Escape');
  }
}

test('[secure] SA-01: where the frames are same-site with the dashboard, an app has no Share, and the API refuses its share', async ({ people }) => {
  test.skip(CROSS_SITE, 'the same-site layout only (the samesite lane)');
  const { owner } = people;
  const m = (await (await owner.request.get(`${D}/v1/me`)).json()) as { sharing?: boolean; app_sharing?: boolean };
  expect(m.sharing, 'precondition: sharing is on').toBe(true);
  expect(m.app_sharing, `${SECURE} me.app_sharing on a same-site deployment`).toBeUndefined();
  const a = await machineId(owner, 'a');
  const t = await createTerminal(owner, a, uniq('gate'));
  const r = await connectApp(owner, a, uniq('gate'));
  await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await expect(owner.getByRole('menuitem', { name: 'Rename…' })).toBeVisible();
  await expect(owner.getByRole('menuitem', { name: 'Share…' }), `${SECURE} an app's Share… on a same-site deployment`).toHaveCount(0);
  await owner.keyboard.press('Escape');
  await showPane(owner, t);
  await workspace(owner).getByRole('button', { name: `More: ${t.label}`, exact: true }).click();
  await expect(owner.getByRole('menuitem', { name: 'Share…' }), "precondition: a terminal's Share…").toBeVisible();
  await owner.keyboard.press('Escape');
  const post = async (resource: string, role: string) =>
    (await owner.request.post(`${D}/v1/shares`, { headers: { ...(await asPage(owner)), Origin: D }, data: { machine_id: a, resource, role } })).status();
  expect(await post(t.id, 'terminal.viewer'), "precondition: the same request for the terminal").toBe(201);
  expect(await post(r.id, 'app.user'), `${SECURE} POST /v1/shares for an app on a same-site deployment`).toBe(404);
});
