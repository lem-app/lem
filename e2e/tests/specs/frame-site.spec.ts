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

// The frames' site (ADR-0003 §8.2, ADR-0006 §5.3, ADR-0013 §7.1 and §14
// PR 1). The harness runs the resource frames on lemhost.test, another
// registrable domain than the dashboard's app.lem.test, as the hosted
// service runs them on lemhosted.app beside app.lem.gg: on every browser lane
// (chromium, firefox, webkit). The samesite lane runs this file against a
// control plane whose frames are under u.lem.test (control-samesite.json),
// the self-host minimum, where the same checks show what that layout keeps
// and what it gives up.
//
//   B-4  the app's worker registers and controls its frames, cross-site;
//   B-6  the app's cookie jar, IndexedDB and localStorage survive a reload
//        and a restart of the browser (a persistent profile, closed and
//        opened again);
//   B-8  where a browser can be put in that mode here: Chromium with
//        third-party cookies blocked, Firefox's strict tracking protection.
//        Every Chromium and WebKit context of this suite is already an
//        off-the-record one (no profile on disk). iOS, Safari's and
//        Firefox's private windows and Brave stay by hand (e2e/README.md).
//
// And what the move is for: the dashboard's session cookie never reaches a
// frame host, app script's request to the dashboard carries no session
// cookie, and a frame cannot set a cookie the dashboard's host receives.
// On the same-site layout the last two are the residuals ADR-0003 §8.1
// names (the dashboard host does receive both): the samesite lane asserts
// them as residuals, which is also what each [secure] check here would see
// without the move.

import { mkdtempSync, rmSync } from 'node:fs';
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Frame, type Page, type Request } from '@playwright/test';
import { test, expect, SECURE } from '../lib/fixtures.ts';
import {
  CROSS_SITE, D, SUFFIX, connectApp, contentFrame, createTerminal, machineId, open, originOf, sessionCookie, signIn, siteOf, typeIn,
  onSuffix, resourceFrame,
} from '../lib/lem.ts';

const LAYOUT = CROSS_SITE ? 'cross-site' : 'same-site';
const SESSION = '__Host-lem_session';

/** The app's own state in its frame: the worker controls the frame, and the
 * test app's cookie login, an IndexedDB value and localStorage, planted
 * (plant) or read back (read). */
async function workerControls(f: Frame, origin: string): Promise<void> {
  const w = await f.evaluate(async () => ({
    controlled: navigator.serviceWorker.controller !== null,
    script: navigator.serviceWorker.controller?.scriptURL ?? '',
    scope: (await navigator.serviceWorker.getRegistration())?.scope ?? '',
  }));
  expect(w, `B-4 (${LAYOUT}): Lem's worker controls the app's frame`).toEqual({
    controlled: true,
    script: `${origin}/__bitbang__/label-sw.js`,
    scope: `${origin}/`,
  });
}

async function plantState(f: Frame, tag: string): Promise<void> {
  expect(await f.evaluate(async () => (await (await fetch('/login', { method: 'POST' })).json()) as unknown)).toEqual({ ok: true });
  await f.evaluate(async (t) => {
    localStorage.setItem('b6', t);
    await new Promise<void>((res, rej) => {
      const r = indexedDB.open('b6', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('s');
      r.onsuccess = () => {
        const tx = r.result.transaction('s', 'readwrite');
        tx.objectStore('s').put(t, 'k');
        tx.oncomplete = () => {
          r.result.close();
          res();
        };
        tx.onerror = () => rej(tx.error);
      };
      r.onerror = () => rej(r.error);
    });
  }, tag);
}

async function readState(f: Frame): Promise<{ auth: boolean; local: string | null; idb: string | null }> {
  return f.evaluate(async () => {
    const auth = ((await (await fetch('/me')).json()) as { auth: boolean }).auth;
    const idb = await new Promise<string | null>((res) => {
      const r = indexedDB.open('b6', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('s');
      r.onsuccess = () => {
        const g = r.result.transaction('s').objectStore('s').get('k');
        g.onsuccess = () => {
          r.result.close();
          res(typeof g.result === 'string' ? g.result : null);
        };
        g.onerror = () => res(null);
      };
      r.onerror = () => res(null);
    });
    return { auth, local: localStorage.getItem('b6'), idb };
  });
}

/** Every request of the context, kept for its headers (allHeaders: the
 * cookies the browser actually sent, on every engine). */
function recordRequests(context: BrowserContext): Request[] {
  const all: Request[] = [];
  context.on('request', (r) => all.push(r));
  return all;
}

const onFrameHost = (r: Request) => onSuffix(r.url());
const onD = (r: Request) => new URL(r.url()).origin === D;
async function cookieOf(r: Request): Promise<string> {
  return (await r.allHeaders())['cookie'] ?? '';
}

test(`the layout: the frames' suffix is ${SUFFIX}, and me.response's app_sharing says it`, async ({ page }) => {
  await signIn(page);
  expect(CROSS_SITE).toBe(siteOf(SUFFIX) !== 'lem.test');
  const me = (await (await page.request.get(`${D}/v1/me`)).json()) as { sharing?: boolean; app_sharing?: boolean };
  // Sharing is on in both control configurations; app sharing only where
  // the frames are on another registrable domain (ADR-0013 §7.1).
  expect(me.sharing).toBe(true);
  expect(me.app_sharing, `${SECURE} app_sharing on a ${LAYOUT} deployment`).toBe(CROSS_SITE ? true : undefined);
  await expect(page.locator('meta[name="lem-origin-suffix"]')).toHaveAttribute('content', SUFFIX);
});

test(`B-4 (${LAYOUT}): a terminal works, and the app's worker registers and controls its frames`, async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const a = await machineId(page, 'a');
  const t = await createTerminal(page, a);
  const tf = await resourceFrame(page, t);
  expect(new URL(tf.url()).hostname.endsWith(`.${SUFFIX}`)).toBe(true);
  await typeIn(page, tf, 'echo b4-$((6*7))\n', 'b4-42');
  const app = await connectApp(page, a);
  const origin = await originOf(page, app);
  expect(siteOf(new URL(origin).hostname) !== siteOf(new URL(D).hostname)).toBe(CROSS_SITE);
  const f = await contentFrame(page, app);
  await workerControls(f, origin);
  // The worker serves the app: its cookie login.
  await plantState(f, 'b4');
  expect((await readState(f)).auth).toBe(true);
});

test(`B-6 (${LAYOUT}): the app's cookie jar, IndexedDB and localStorage survive a reload`, async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const app = await connectApp(page, await machineId(page, 'a'));
  const tag = `reload-${Date.now()}`;
  await plantState(await contentFrame(page, app), tag);
  await page.reload();
  await open(page, app);
  const f = await contentFrame(page, app);
  await workerControls(f, await originOf(page, app));
  expect(await readState(f), `B-6 (${LAYOUT}): after a reload`).toEqual({ auth: true, local: tag, idb: tag });
});

/** A browser of this lane's engine with the project's own launch options
 * (its prefs, flags and certificate handling), on a profile directory that
 * outlives it: closing it and launching it again on the same directory is
 * a restart. */
async function persistent(browserName: string, dir: string): Promise<BrowserContext> {
  const use = test.info().project.use;
  const type = browserName === 'firefox' ? firefox : browserName === 'webkit' ? webkit : chromium;
  return type.launchPersistentContext(dir, {
    ...(use.launchOptions ?? {}),
    ignoreHTTPSErrors: use.ignoreHTTPSErrors ?? false,
    viewport: use.viewport ?? null,
  });
}

async function firstPage(ctx: BrowserContext): Promise<Page> {
  return ctx.pages()[0] ?? (await ctx.newPage());
}

test(`B-6 (${LAYOUT}): the app's cookie jar and IndexedDB survive a browser restart, and localStorage except on WebKit cross-site`, async ({ browserName }) => {
  test.setTimeout(240_000);
  const dir = mkdtempSync('/tmp/lem-b6-');
  try {
    let ctx = await persistent(browserName, dir);
    let page = await firstPage(ctx);
    await signIn(page);
    const app = await connectApp(page, await machineId(page, 'a'));
    const tag = `restart-${Date.now()}`;
    await plantState(await contentFrame(page, app), tag);
    // The dashboard's own localStorage, first-party: the control for the
    // frame's.
    await page.evaluate((t) => localStorage.setItem('b6-d', t), tag);
    // Pages closed and a pause before the browser is: a browser writes
    // localStorage to disk shortly after the write, not at once.
    await page.close();
    await new Promise((r) => setTimeout(r, 3_000));
    await ctx.close();

    ctx = await persistent(browserName, dir);
    page = await firstPage(ctx);
    // The dashboard's session survived too (a persistent cookie): no sign-in.
    await page.goto(D + '/');
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible({ timeout: 20_000 });
    expect(await page.evaluate(() => localStorage.getItem('b6-d')), "precondition: the dashboard's localStorage survived").toBe(tag);
    await open(page, app);
    const f = await contentFrame(page, app);
    await workerControls(f, await originOf(page, app));
    // Measured: WebKit keeps a cross-site frame's localStorage for the
    // browser session only (the dashboard's own, first-party, survives: the
    // precondition above). The jar, IndexedDB and the worker survive on
    // every engine. An app that keeps its login in localStorage is signed
    // out at each restart of Safari once its frames are cross-site
    // (docs/operations/frame-domain.md). This expectation fails, and says
    // so, the day WebKit keeps it.
    const local = CROSS_SITE && browserName === 'webkit' ? null : tag;
    if (local === null) test.info().annotations.push({ type: 'B-6', description: "WebKit: a cross-site frame's localStorage does not survive a restart" });
    expect(await readState(f), `B-6 (${LAYOUT}): after the browser restarted`).toEqual({ auth: true, local, idb: tag });
    await ctx.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Same-site, the control is the session cookie's being host-only
// (__Host-, no Domain): a Domain=lem.test session cookie would go to every
// frame host. The planted cookie on the frames' site shows that this engine
// reports the cookies of frame-host requests, so such a session cookie
// would be seen. Cross-site, a cookie of D's host can never domain-match a
// frame host whatever Lem does, so the test only documents the layout, and
// is not a security check there.
const PLANTED = 'lem_e2e_frame_site';
test(`${CROSS_SITE ? '' : '[secure] '}(${LAYOUT}): the dashboard's session cookie never reaches a frame host`, async ({ page, context }) => {
  test.setTimeout(180_000);
  const reqs = recordRequests(context);
  if (!CROSS_SITE) {
    await context.addCookies([{ name: PLANTED, value: '1', domain: `.${siteOf(SUFFIX)}`, path: '/', secure: true, sameSite: 'Lax' }]);
  }
  await signIn(page);
  expect(await sessionCookie(context), 'precondition: a session').not.toBe('');
  const a = await machineId(page, 'a');
  const t = await createTerminal(page, a);
  await resourceFrame(page, t);
  const app = await connectApp(page, a);
  const f = await contentFrame(page, app);
  await f.evaluate(async () => (await fetch('/me')).status);
  await page.reload();
  await open(page, app);
  await contentFrame(page, app);
  // Precondition: this engine reports the cookies it sends (a dashboard
  // request carried the session).
  const dReqs = reqs.filter(onD);
  expect((await Promise.all(dReqs.map(cookieOf))).some((c) => c.includes(`${SESSION}=`)), 'precondition: the headers show cookies').toBe(true);
  const frameReqs = reqs.filter(onFrameHost);
  expect(frameReqs.length, 'precondition: requests to frame hosts').toBeGreaterThan(0);
  const frameCookies = await Promise.all(frameReqs.map(cookieOf));
  if (!CROSS_SITE) {
    expect(frameCookies.some((c) => c.includes(`${PLANTED}=1`)), "precondition: a frame host's request shows a cookie of the frames' site").toBe(true);
  }
  frameReqs.forEach((r, i) => {
    expect(frameCookies[i], `${CROSS_SITE ? '' : `${SECURE} `}${r.url()} carried the dashboard's session`).not.toContain(`${SESSION}=`);
  });
});

test(`[secure] (${LAYOUT}): app script's request to the dashboard ${CROSS_SITE ? 'carries no' : 'carries the'} session cookie`, async ({ page, context }) => {
  test.setTimeout(180_000);
  await signIn(page);
  expect(await sessionCookie(context), 'precondition: a session').not.toBe('');
  // The witness: the harness's edge answers /__e2e/session-seen on D's host
  // with whether the session cookie reached it (e2e/config/nginx.conf.template).
  // What Playwright reports for a worker-controlled frame's request leaves
  // its cookies out (measured), so the server side is what is read.
  const seen = (p: Page | Frame) =>
    p.evaluate(async (u) => (await fetch(u, { credentials: 'include', cache: 'no-store' })).text(), `${D}/__e2e/session-seen`);
  expect(await seen(page), "precondition: the witness sees the dashboard's own request's cookie").toBe('yes');
  const app = await connectApp(page, await machineId(page, 'a'));
  const f = await contentFrame(page, app);
  // Credentialed, from the app's own frame (the worker leaves another
  // origin's requests to the browser).
  const got = await seen(f);
  if (CROSS_SITE) {
    expect(got, `${SECURE} app script's request to the dashboard carried the session`).toBe('no');
  } else {
    // ADR-0003 §8.1's same-site residual: the Lax cookie goes with a
    // same-site request, and the control plane's Sec-Fetch-Site rule is what
    // refuses it (internal/cp/server, browserChecks).
    expect(got, 'same-site: the Lax session cookie goes with the request').toBe('yes');
  }
});

test(`[secure] (${LAYOUT}): a frame ${CROSS_SITE ? 'cannot set' : 'can set'} a cookie the dashboard's host receives`, async ({ page, context }) => {
  test.setTimeout(180_000);
  const reqs = recordRequests(context);
  await signIn(page);
  const app = await connectApp(page, await machineId(page, 'a'));
  const f = await contentFrame(page, app);
  const name = `lemflood${Date.now()}`;
  const dSite = siteOf(new URL(D).hostname);
  // The browser's own document.cookie setter (Lem's shim keeps the app's
  // writes in the worker's jar), with Domain= the dashboard's site, and with
  // the frame's own site: neither may reach the dashboard's host.
  await f.evaluate(
    ({ n, sites }) => {
      const set = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')?.set;
      for (const [i, s] of sites.entries()) set?.call(document, `${n}${i}=1; Domain=${s}; Path=/; Secure; SameSite=None; Max-Age=600`);
    },
    { n: name, sites: [dSite, siteOf(SUFFIX)] },
  );
  // The next dashboard request, and what the browser holds for the host.
  const mark = reqs.length;
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible({ timeout: 20_000 });
  const after = reqs.slice(mark).filter(onD);
  expect(after.length, 'precondition: dashboard requests after the plant').toBeGreaterThan(0);
  const sent = (await Promise.all(after.map(cookieOf))).join('; ');
  const held = (await context.cookies(D)).map((c) => c.name);
  try {
    if (CROSS_SITE) {
      expect(sent, `${SECURE} a frame's cookie reached the dashboard's host`).not.toContain(name);
      expect(held.filter((n) => n.startsWith(name)), `${SECURE} the browser holds a frame's cookie for the dashboard`).toEqual([]);
    } else {
      // ADR-0003 §8.1's cookie flooding: in the same-site layout a frame's
      // Domain=lem.test cookie goes to the dashboard (which reads only its
      // own cookie and accepts 1 MB of headers).
      expect(sent, 'same-site: a frame sets a cookie the dashboard receives').toContain(`${name}0=1`);
    }
  } finally {
    await context.clearCookies({ name: new RegExp(`^${name}`) });
  }
});

// ---- B-8: the modes a browser can be put in here -----------------------------------

/** Signs in, opens an app and checks what B-4 and B-6 (reload) check, in a
 * browser launched for one mode. */
async function appWorksIn(b: Browser | BrowserContext, precondition: (f: Frame) => Promise<void>): Promise<void> {
  const ctx = 'newContext' in b ? await b.newContext(contextOptions()) : b;
  const page = await ctx.newPage();
  await signIn(page);
  const app = await connectApp(page, await machineId(page, 'a'));
  let f = await contentFrame(page, app);
  await precondition(f);
  const origin = await originOf(page, app);
  await workerControls(f, origin);
  const tag = `b8-${Date.now()}`;
  await plantState(f, tag);
  await page.reload();
  await open(page, app);
  f = await contentFrame(page, app);
  expect(await readState(f), `B-8 (${LAYOUT}): after a reload`).toEqual({ auth: true, local: tag, idb: tag });
}

function contextOptions() {
  const use = test.info().project.use;
  return { ignoreHTTPSErrors: use.ignoreHTTPSErrors ?? false, viewport: use.viewport ?? null };
}

/** A native third-party cookie the frame tries to set, unpartitioned: none
 * when third-party cookies are blocked. */
async function thirdPartyCookieRefused(f: Frame): Promise<boolean> {
  return f.evaluate(() => {
    const d = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    d?.set?.call(document, 'b8probe=1; Path=/; Secure; SameSite=None; Max-Age=60');
    return !String(d?.get?.call(document) ?? '').includes('b8probe=1');
  });
}

test(`B-8 (${LAYOUT}): Chromium with third-party cookies blocked`, async ({ browserName }) => {
  test.skip(browserName !== 'chromium', 'a Chromium setting');
  test.setTimeout(180_000);
  // Chromium with third-party cookies blocked, as Chrome's third-party
  // cookie phase-out blocks them (the profile's "Block third-party cookies"
  // setting is not honoured by a Playwright launch: measured).
  const launch = test.info().project.use.launchOptions ?? {};
  const b = await chromium.launch({ ...launch, args: [...(launch.args ?? []), '--test-third-party-cookie-phaseout'] });
  try {
    await appWorksIn(b, async (f) => {
      if (CROSS_SITE) expect(await thirdPartyCookieRefused(f), 'precondition: third-party cookies are blocked').toBe(true);
    });
  } finally {
    await b.close();
  }
});

test(`B-8 (${LAYOUT}): Firefox with strict tracking protection`, async ({ browserName }) => {
  test.skip(browserName !== 'firefox', 'a Firefox setting');
  test.setTimeout(180_000);
  const launch = test.info().project.use.launchOptions ?? {};
  // What Firefox's Strict sets (browser.contentblocking.category strict):
  // Total Cookie Protection (cookieBehavior 5) and tracking protection on.
  const b = await firefox.launch({
    ...launch,
    firefoxUserPrefs: {
      ...(launch.firefoxUserPrefs ?? {}),
      'browser.contentblocking.category': 'strict',
      'network.cookie.cookieBehavior': 5,
      'privacy.trackingprotection.enabled': true,
      'privacy.trackingprotection.socialtracking.enabled': true,
      'privacy.trackingprotection.fingerprinting.enabled': true,
      'privacy.trackingprotection.cryptomining.enabled': true,
      'privacy.partition.network_state': true,
      'privacy.partition.serviceWorkers': true,
    },
  });
  try {
    await appWorksIn(b, async () => {});
  } finally {
    await b.close();
  }
});
