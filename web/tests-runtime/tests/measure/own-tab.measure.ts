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

// ADR-0014 §17 step 0: what the browsers do in the own-tab layout, before any
// of it is built. Each test records what it saw (results/measure/<engine>.jsonl
// and a MEASURE line); `expect.soft` marks where the ADR's assumption does
// not hold, so a red test is a finding, not a broken harness. Preconditions
// (the canary was written, the page loaded) are hard expectations.
// docs/adr/0014-measurements.md has the results and what they do not prove.

import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { chromium, expect, firefox, test, webkit, type BrowserContext, type Frame, type Page } from '@playwright/test';
import { A, AH, D, EVIL, R, T, TH, startServer, type FixtureServer, type Logged } from './fixture.ts';

let srv: FixtureServer;
test.beforeAll(async () => {
  srv = await startServer();
});
test.afterAll(async () => {
  await srv.close();
});

function record(id: string, data: unknown): void {
  const engine = test.info().project.name;
  mkdirSync('results/measure', { recursive: true });
  appendFileSync(`results/measure/${engine}.jsonl`, JSON.stringify({ engine, id, data }) + '\n');
  console.log(`MEASURE ${engine} ${id} ${JSON.stringify(data)}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Launch {
  args?: string[];
  prefs?: Record<string, string | number | boolean>;
}

function typeOf(browserName: string) {
  return browserName === 'firefox' ? firefox : browserName === 'webkit' ? webkit : chromium;
}

/** A browser of this project's engine on a profile directory that outlives
 * it: closing and launching again on the same directory is a restart. */
async function persistent(browserName: string, dir: string, extra: Launch = {}): Promise<BrowserContext> {
  const use = test.info().project.use;
  const launch = use.launchOptions ?? {};
  return typeOf(browserName).launchPersistentContext(dir, {
    ...launch,
    args: [...(launch.args ?? []), ...(extra.args ?? [])],
    firefoxUserPrefs: { ...(launch.firefoxUserPrefs ?? {}), ...(extra.prefs ?? {}) },
    ignoreHTTPSErrors: use.ignoreHTTPSErrors ?? false,
    viewport: use.viewport ?? null,
  });
}

/** An off-the-record context (no profile on disk): Chromium's incognito,
 * WebKit's ephemeral session, a Firefox context. */
async function ephemeral(
  browserName: string,
  extra: Launch = {},
): Promise<{ ctx: BrowserContext; another: () => Promise<BrowserContext>; close: () => Promise<void> }> {
  const use = test.info().project.use;
  const launch = use.launchOptions ?? {};
  const b = await typeOf(browserName).launch({
    ...launch,
    args: [...(launch.args ?? []), ...(extra.args ?? [])],
    firefoxUserPrefs: { ...(launch.firefoxUserPrefs ?? {}), ...(extra.prefs ?? {}) },
  });
  const another = () => b.newContext({ ignoreHTTPSErrors: use.ignoreHTTPSErrors ?? false, viewport: use.viewport ?? null });
  const ctx = await another();
  return { ctx, another, close: () => b.close() };
}

async function firstPage(ctx: BrowserContext): Promise<Page> {
  return ctx.pages()[0] ?? (await ctx.newPage());
}

async function frameAt(page: Page, prefix: string, timeout = 20_000): Promise<Frame> {
  const end = Date.now() + timeout;
  for (;;) {
    const f = page.frames().find((x) => x.url().startsWith(prefix));
    if (f) {
      await f.waitForLoadState('load').catch(() => undefined);
      return f;
    }
    if (Date.now() > end) throw new Error(`no frame at ${prefix} in ${page.url()}: ${page.frames().map((x) => x.url()).join(', ')}`);
    await sleep(100);
  }
}
const appFrame = (p: Page, origin = A) => frameAt(p, `${origin}/app/`);

/** Follows a link on the page to a t host. Playwright's WebKit stops with
 * "Assertion error" on an input click whose navigation swaps the browsing
 * context group (into the shell's COOP), so there the page's script clicks
 * the link (no user activation: no Sec-Fetch-User). */
async function follow(p: Page, link: string): Promise<void> {
  if (test.info().project.name === 'webkit') {
    // Nor does it wait with Playwright's navigation tracking: it polls.
    await p.evaluate((s) => setTimeout(() => (document.querySelector(s) as HTMLAnchorElement).click(), 50), link);
    const end = Date.now() + 20_000;
    while (p.url() !== `${T}/`) {
      if (Date.now() > end) throw new Error(`follow ${link}: still at ${p.url()}`);
      await sleep(100);
    }
    return;
  }
  await p.click(link);
  await p.waitForURL(`${T}/`);
}

/** Playwright's WebKit also stops with "Assertion error" on the first swap
 * into the shell's group from a page of another site, unless a shell page
 * already lives in the context: a tab of its own, which the measurements
 * never read. Elsewhere, nothing. */
async function warm(ctx: BrowserContext): Promise<void> {
  if (test.info().project.name !== 'webkit') return;
  const w = await ctx.newPage();
  await w.goto(`${T}/`);
}
const WEBKIT_SWAP = "not measured: Playwright's WebKit stops (\"Assertion error\") on a location.replace from D's group into the shell's";

interface Stores {
  local: string | null;
  idb: string | null;
  cache: string | null;
  cookie: string | null;
  reg: string | null;
  controlled: boolean;
  ping: string;
  errors: string[];
}

/** The app's storage as its own script sees it: localStorage, IndexedDB,
 * CacheStorage, a native persistent cookie, the worker's registration and
 * control. With `write`, each is set to it first. */
async function stores(f: Frame, write?: string): Promise<Stores> {
  return f.evaluate(async (w) => {
    const errors: string[] = [];
    const guard = async <V>(what: string, fn: () => Promise<V> | V, fallback: V): Promise<V> => {
      try {
        return await fn();
      } catch (e) {
        errors.push(`${what}: ${String(e)}`);
        return fallback;
      }
    };
    const idb = (put?: string) =>
      new Promise<string | null>((res, rej) => {
        const r = indexedDB.open('m1', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('s');
        r.onerror = () => rej(r.error);
        r.onsuccess = () => {
          const db = r.result;
          const tx = db.transaction('s', 'readwrite');
          const s = tx.objectStore('s');
          if (put !== undefined) s.put(put, 'k');
          const g = s.get('k');
          tx.oncomplete = () => {
            db.close();
            res(typeof g.result === 'string' ? g.result : null);
          };
          tx.onerror = () => rej(tx.error);
        };
      });
    const ck = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    const local = await guard(
      'localStorage',
      () => {
        if (w !== undefined) localStorage.setItem('m1', w);
        return localStorage.getItem('m1');
      },
      null,
    );
    const idbV = await guard('indexedDB', () => idb(w), null);
    const cache = await guard(
      'caches',
      async () => {
        if (w !== undefined) await (await caches.open('m1')).put('/m1-canary', new Response(w));
        if (!(await caches.has('m1'))) return null;
        const r = await (await caches.open('m1')).match('/m1-canary');
        return r ? await r.text() : null;
      },
      null,
    );
    const cookie = await guard(
      'cookie',
      () => {
        if (w !== undefined) ck?.set?.call(document, `m1=${w}; Path=/; Secure; SameSite=None; Max-Age=86400`);
        const m = /(?:^|; )m1=([^;]*)/.exec(String(ck?.get?.call(document) ?? ''));
        return m?.[1] ?? null;
      },
      null,
    );
    const reg = await guard('serviceWorker.getRegistration', async () => (await navigator.serviceWorker.getRegistration('/'))?.scope ?? null, null);
    const controlled = await guard('serviceWorker.controller', () => navigator.serviceWorker.controller !== null, false);
    const pingOnce = () => guard('fetch', async () => (await fetch('/app/sw-ping', { cache: 'no-store' })).text(), 'error');
    let ping = await pingOnce();
    // A controlled page whose worker has not answered yet: once more, later.
    if (controlled && ping !== 'sw') {
      await new Promise((r) => setTimeout(r, 2_000));
      ping = `${ping}, then ${await pingOnce()}`;
    }
    return { local, idb: idbV, cache, cookie, reg, controlled, ping, errors };
  }, write);
}

/** Registers the worker at / and waits for it to control the frame. */
async function registerWorker(f: Frame): Promise<string> {
  return f.evaluate(async () => {
    try {
      await navigator.serviceWorker.register('/__bitbang__/label-sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((res) => {
          navigator.serviceWorker.addEventListener('controllerchange', () => res(), { once: true });
          setTimeout(res, 5_000);
        });
      }
      return navigator.serviceWorker.controller ? 'controls' : 'registered, no control';
    } catch (e) {
      return `refused: ${String(e)}`;
    }
  });
}

const STORES = ['local', 'idb', 'cache', 'cookie'] as const;

// ---- M-1 (and M-2 in the normal mode) ---------------------------------------------

test("M-1: the app's storage under the shell is its own, not the Workspace's, and survives a restart", async ({ browserName }) => {
  const dir = mkdtempSync('/tmp/lem-m1-');
  try {
    let ctx = await persistent(browserName, dir);
    const tab = await firstPage(ctx);
    await tab.goto(`${T}/`);
    const fT = await appFrame(tab);
    const tabFresh = await stores(fT);
    const tabWorker = await registerWorker(fT);
    const tag = `tab-${Date.now()}`;
    const tabWrote = await stores(fT, tag);
    expect(tabWrote.local, 'precondition: localStorage written under the shell').toBe(tag);
    expect(tabWrote.idb, 'precondition: IndexedDB written under the shell').toBe(tag);
    expect(tabWrote.cache, 'precondition: Cache written under the shell').toBe(tag);

    const ws = await ctx.newPage();
    await ws.goto(`${D}/`);
    const fW = await appFrame(ws);
    const wsFirst = await stores(fW);
    const wsWorker = await registerWorker(fW);
    const wtag = `ws-${Date.now()}`;
    const wsWrote = await stores(fW, wtag);
    const tabAgain = await stores(fT);

    const top = await ctx.newPage();
    await top.goto(`${A}/top`);
    const topFirst = await stores(top.mainFrame());

    for (const p of ctx.pages()) await p.close();
    // A browser writes localStorage to disk shortly after the write.
    await sleep(3_000);
    await ctx.close();

    ctx = await persistent(browserName, dir);
    const tab2 = await firstPage(ctx);
    await tab2.goto(`${T}/`);
    const tabRestart = await stores(await appFrame(tab2));
    const ws2 = await ctx.newPage();
    await ws2.goto(`${D}/`);
    const wsRestart = await stores(await appFrame(ws2));
    const top2 = await ctx.newPage();
    await top2.goto(`${A}/top`);
    const topRestart = await stores(top2.mainFrame());
    await ctx.close();

    const per = (pick: (s: (typeof STORES)[number]) => boolean) => Object.fromEntries(STORES.map((s) => [s, pick(s)]));
    const verdict = {
      separateFromWorkspace: per((s) => wsFirst[s] !== tag && tabAgain[s] === tag),
      sameAsTopLevel: per((s) => topFirst[s] === tag),
      tabSurvivesRestart: per((s) => tabRestart[s] === tag),
      workspaceSurvivesRestart: per((s) => wsRestart[s] === wtag),
      worker: {
        tab: tabWorker,
        workspace: wsWorker,
        // Separate when the Workspace's frame was not controlled before it
        // registered its own (wsFirst.reg null).
        separateRegistrations: wsFirst.reg === null && tabAgain.reg !== null,
        tabControlsAfterRestart: tabRestart.controlled && tabRestart.ping.endsWith('sw'),
        workspaceControlsAfterRestart: wsRestart.controlled && wsRestart.ping.endsWith('sw'),
      },
    };
    record('M-1', { verdict, tabFresh, tabWrote, wsFirst, wsWrote, tabAgain, topFirst, tabRestart, wsRestart, topRestart });

    // ADR-0014's assumptions. The motive: the app's own stores survive a
    // restart under the shell, and they are not the Workspace's.
    for (const s of ['local', 'idb', 'cache'] as const) {
      expect.soft(verdict.separateFromWorkspace[s], `M-1 ${s}: separate from the Workspace's`).toBe(true);
      expect.soft(verdict.tabSurvivesRestart[s], `M-1 ${s}: survives a restart under the shell`).toBe(true);
    }
    expect.soft(tabWorker, 'M-2: the worker registers and controls under the shell').toBe('controls');
    // Firefox here runs with certificate errors overridden: after a restart
    // its worker controls the frame but answers no fetch, in the Workspace
    // too (a limit of this harness, docs/adr/0014-measurements.md).
    if (browserName !== 'firefox') expect.soft(verdict.worker.tabControlsAfterRestart, 'M-1: the worker controls under the shell after a restart').toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- M-1, native cookies: what the app frame can set with document.cookie ----------
// (Lem's shim keeps an app's cookies in the worker's jar, in CacheStorage;
// these are the browser's own cookies, which app script can still set.)

test('M-1 (cookies): native cookies the app frame sets under the shell, the Workspace and top level, across a restart', async ({ browserName }) => {
  const dir = mkdtempSync('/tmp/lem-m1c-');
  const variants: Record<string, string> = {
    hostNone: 'SameSite=None',
    hostLax: 'SameSite=Lax',
    hostDefault: '',
    domainNone: 'Domain=lemhost.test; SameSite=None',
    hostPartitioned: 'SameSite=None; Partitioned',
  };
  const set = (f: Frame, tag: string) =>
    f.evaluate(
      ([vs, t]) => {
        const d = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
        for (const [name, attrs] of Object.entries(vs)) d?.set?.call(document, `${name}=${t}; Path=/; Secure; Max-Age=86400${attrs ? '; ' + attrs : ''}`);
      },
      [variants, tag] as const,
    );
  const read = (f: Frame) => f.evaluate(() => String(Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')?.get?.call(document) ?? ''));
  const out: Record<string, unknown> = {};
  try {
    let ctx = await persistent(browserName, dir);
    const tab = await firstPage(ctx);
    await tab.goto(`${T}/`);
    const fT = await appFrame(tab);
    await set(fT, 'tab');
    out['underShell'] = await read(fT);
    const ws = await ctx.newPage();
    await ws.goto(`${D}/`);
    const fW = await appFrame(ws);
    out['underWorkspaceBefore'] = await read(fW);
    await set(fW, 'ws');
    out['underWorkspace'] = await read(fW);
    out['underShellAfterWorkspace'] = await read(fT);
    const top = await ctx.newPage();
    await top.goto(`${A}/top`);
    out['topLevel'] = await read(top.mainFrame());
    for (const p of ctx.pages()) await p.close();
    await sleep(3_000);
    await ctx.close();
    ctx = await persistent(browserName, dir);
    const tab2 = await firstPage(ctx);
    await tab2.goto(`${T}/`);
    out['underShellAfterRestart'] = await read(await appFrame(tab2));
    const ws2 = await ctx.newPage();
    await ws2.goto(`${D}/`);
    out['underWorkspaceAfterRestart'] = await read(await appFrame(ws2));
    await ctx.close();
  } finally {
    record('M-1 cookies', out);
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- M-2: the modes a browser can be put in here -----------------------------------

const MODES: Record<string, Array<{ name: string; extra: Launch }>> = {
  chromium: [
    { name: 'incognito (off-the-record context)', extra: {} },
    { name: 'third-party cookies blocked', extra: { args: ['--test-third-party-cookie-phaseout'] } },
  ],
  firefox: [
    {
      name: 'strict tracking protection',
      extra: {
        prefs: {
          'browser.contentblocking.category': 'strict',
          'network.cookie.cookieBehavior': 5,
          'privacy.trackingprotection.enabled': true,
          'privacy.trackingprotection.socialtracking.enabled': true,
          'privacy.trackingprotection.fingerprinting.enabled': true,
          'privacy.trackingprotection.cryptomining.enabled': true,
          'privacy.partition.network_state': true,
          'privacy.partition.serviceWorkers': true,
        },
      },
    },
    { name: 'private browsing (browser.privatebrowsing.autostart)', extra: { prefs: { 'browser.privatebrowsing.autostart': true } } },
  ],
  webkit: [{ name: 'ephemeral session (off-the-record context)', extra: {} }],
};

test('M-2, M-5 (private): the worker, the stores and the key under the shell in private and strict modes', async ({ browserName }) => {
  for (const mode of MODES[browserName] ?? []) {
    let out: Record<string, unknown>;
    let b: Awaited<ReturnType<typeof ephemeral>> | null = null;
    try {
      b = await ephemeral(browserName, mode.extra);
      const tab = await b.ctx.newPage();
      await tab.goto(`${T}/`);
      const fT = await appFrame(tab);
      const worker = await registerWorker(fT);
      const tag = `m2-${Date.now()}`;
      const wrote = await stores(fT, tag);
      const ws = await b.ctx.newPage();
      await ws.goto(`${D}/`);
      const wsSees = await stores(await appFrame(ws));
      const key = await tab.evaluate(makeKey);
      const locks = await tab.evaluate(() => typeof navigator.locks?.request === 'function');
      out = { worker, wrote, workspaceSees: wsSees, key: { made: key.made, error: key.error }, locks };
      expect.soft(worker, `M-2 (${mode.name}): the worker controls under the shell`).toBe('controls');
    } catch (e) {
      out = { error: String(e) };
    } finally {
      await b?.close();
    }
    record(`M-2 ${mode.name}`, out);
  }
});

// ---- M-3, M-4: popups and history from a frame -------------------------------------

interface Attempt {
  attempt: string;
  result: string;
  tabUrlAfter: string;
  tabNavigated: boolean;
  opener?: boolean | null;
  openReturnedWindow?: boolean;
}

test('M-3, M-4: a frame cannot navigate the tab: top, history, or a popup with an opener', async ({ browserName }) => {
  test.setTimeout(300_000);
  const b = await ephemeral(browserName);
  const results: Attempt[] = [];
  try {
    // 'nocoop' is the control: the app's shell without COOP, popups only.
    for (const kind of ['app', 'term', 'nocoop'] as const) {
      const link = kind === 'app' ? '#to-root' : kind === 'term' ? '#to-term' : '#to-nocoop';
      const frameOf = (p: Page) => (kind === 'term' ? frameAt(p, `${R}/__bb/term`) : appFrame(p));
      // Each attempt in a fresh context and tab whose history is: evil.test,
      // then the shell.
      const fresh = async (): Promise<{ p: Page; f: Frame }> => {
        const ctx = await b.another();
        await warm(ctx);
        const p = await ctx.newPage();
        await p.goto(`${EVIL}/`);
        await follow(p, link);
        return { p, f: await frameOf(p) };
      };
      const settle = async (p: Page, attempt: string, result: string, extra: Partial<Attempt> = {}) => {
        await sleep(2_000);
        const tabUrlAfter = p.url();
        results.push({ attempt: `${kind}: ${attempt}`, result, tabUrlAfter, tabNavigated: tabUrlAfter !== `${T}/`, ...extra });
        await p.context().close();
      };
      // Each attempt is a plain call in the frame, as its own script would
      // make it (the terminal frame's CSP has no 'unsafe-eval').
      const tryIn = (f: Frame, action: 'top' | 'open-top' | 'back' | 'go-1', url = '') =>
        f
          .evaluate(
            ([a, u]) => {
              try {
                if (a === 'top') (window.top as Window).location.href = u;
                else if (a === 'open-top') window.open(u, '_top');
                else if (a === 'back') history.back();
                else history.go(-1);
                return 'no exception';
              } catch (e) {
                return String(e);
              }
            },
            [action, url] as const,
          )
          .catch((e: unknown) => `evaluate failed: ${String(e)}`);

      if (kind !== 'nocoop') {
        {
          const { p, f } = await fresh();
          await settle(p, 'top.location.href = evil', await tryIn(f, 'top', `${EVIL}/tabnab-top`));
        }
        {
          const { p, f } = await fresh();
          await settle(p, "window.open(evil, '_top')", await tryIn(f, 'open-top', `${EVIL}/tabnab-open-top`));
        }
        {
          const { p, f } = await fresh();
          await settle(p, 'history.back() (previous entry: evil.test, top level)', await tryIn(f, 'back'));
        }
        {
          const { p, f } = await fresh();
          await settle(p, 'history.go(-1)', await tryIn(f, 'go-1'));
        }
        // The frame's own entry first, then two steps back.
        {
          const { p, f } = await fresh();
          const own = kind === 'app' ? `${A}/app/two` : `${R}/__bb/term?two`;
          await f.evaluate((u) => {
            location.href = u;
          }, own);
          const f2 = await frameAt(p, own);
          const first = await tryIn(f2, 'back');
          await sleep(1_500);
          const afterFirst = p.url();
          const f3 = await frameOf(p);
          const second = await tryIn(f3, 'back');
          await settle(p, "history.back() twice after the frame's own navigation", `first: ${first}, tab after first: ${afterFirst}; second: ${second}`);
        }
      }
      // Popups: about:blank (the frame's own origin, scriptable by it) and a
      // cross-site page. Can the popup reach and navigate the tab?
      for (const target of ['', `${EVIL}/popup`]) {
        const { p, f } = await fresh();
        const popupP = p.context().waitForEvent('page', { timeout: 10_000 }).catch(() => null);
        const ret = await f.evaluate((u) => window.open(u) !== null, target).catch((e: unknown) => `evaluate failed: ${String(e)}`);
        const popup = await popupP;
        let opener: boolean | null = null;
        let result = 'no popup';
        if (popup) {
          await popup.waitForLoadState().catch(() => undefined);
          opener = await popup.evaluate(() => window.opener !== null).catch(() => null);
          result = await popup
            .evaluate((u) => {
              try {
                const o = window.opener as Window | null;
                if (o === null) return 'opener is null';
                const top = o.top;
                if (top === null) return 'opener.top is null';
                top.location.href = u;
                return 'no exception';
              } catch (e) {
                return String(e);
              }
            }, `${EVIL}/tabnab-popup`)
            .catch((e: unknown) => `evaluate failed: ${String(e)}`);
        }
        await settle(p, `window.open(${target === '' ? "''" : 'evil.test'}) then opener.top.location`, result, {
          opener,
          openReturnedWindow: ret === true,
        });
        await popup?.close().catch(() => undefined);
      }
    }
  } finally {
    await b.close();
    record('M-3 M-4', results);
  }
  for (const r of results.filter((x) => !x.attempt.startsWith('nocoop'))) {
    expect.soft(r.tabNavigated, `M-3/M-4 ${r.attempt}: the tab was navigated (${r.tabUrlAfter}; ${r.result})`).toBe(false);
    if (r.opener !== undefined) expect.soft(r.opener, `M-3 ${r.attempt}: the popup has an opener`).not.toBe(true);
  }
});

// ---- M-5: the key ------------------------------------------------------------------

/** In the shell: an ECDSA P-256 key, non-extractable, kept in lem-tab. */
async function makeKey(): Promise<{ made: boolean; exportRefused: boolean; jwk: JsonWebKey | null; error: string }> {
  try {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    let exportRefused = false;
    try {
      await crypto.subtle.exportKey('pkcs8', kp.privateKey);
    } catch {
      exportRefused = true;
    }
    const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    await new Promise<void>((res, rej) => {
      const r = indexedDB.open('lem-tab', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('keys');
      r.onerror = () => rej(r.error);
      r.onsuccess = () => {
        const tx = r.result.transaction('keys', 'readwrite');
        tx.objectStore('keys').put({ key: kp.privateKey, jwk, since: Date.now() }, 'current');
        tx.oncomplete = () => {
          r.result.close();
          res();
        };
        tx.onerror = () => rej(tx.error);
      };
    });
    return { made: true, exportRefused, jwk, error: '' };
  } catch (e) {
    return { made: false, exportRefused: false, jwk: null, error: String(e) };
  }
}

/** In the shell: the stored key signs, the stored public key verifies, the
 * private key is still non-extractable. */
async function useKey(): Promise<{ found: boolean; extractable: boolean | null; verified: boolean; sigLength: number; error: string }> {
  try {
    const rec = await new Promise<{ key: CryptoKey; jwk: JsonWebKey } | undefined>((res, rej) => {
      const r = indexedDB.open('lem-tab', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('keys');
      r.onerror = () => rej(r.error);
      r.onsuccess = () => {
        const g = r.result.transaction('keys').objectStore('keys').get('current');
        g.onsuccess = () => {
          r.result.close();
          res(g.result as { key: CryptoKey; jwk: JsonWebKey } | undefined);
        };
        g.onerror = () => rej(g.error);
      };
    });
    if (!rec) return { found: false, extractable: null, verified: false, sigLength: 0, error: '' };
    const data = new TextEncoder().encode('lem-tab/1 session\nmeasure');
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, rec.key, data);
    const pub = await crypto.subtle.importKey('jwk', rec.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const verified = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, data);
    return { found: true, extractable: rec.key.extractable, verified, sigLength: sig.byteLength, error: '' };
  } catch (e) {
    return { found: false, extractable: null, verified: false, sigLength: 0, error: String(e) };
  }
}

test("M-5: a non-extractable P-256 key in the shell's IndexedDB survives a restart", async ({ browserName }) => {
  const dir = mkdtempSync('/tmp/lem-m5-');
  try {
    let ctx = await persistent(browserName, dir);
    let p = await firstPage(ctx);
    await p.goto(`${T}/`);
    const made = await p.evaluate(makeKey);
    expect(made.made, `precondition: the key was made (${made.error})`).toBe(true);
    const before = await p.evaluate(useKey);
    await p.close();
    await sleep(3_000);
    await ctx.close();
    ctx = await persistent(browserName, dir);
    p = await firstPage(ctx);
    await p.goto(`${T}/`);
    const after = await p.evaluate(useKey);
    await ctx.close();
    record('M-5', { made: { exportRefused: made.exportRefused, error: made.error }, before, after });
    expect.soft(made.exportRefused, 'M-5: the private key cannot be exported').toBe(true);
    expect.soft(after.found && after.verified, 'M-5: the key survives a restart and signs').toBe(true);
    expect.soft(after.extractable, 'M-5: still non-extractable after the restart').toBe(false);
    expect.soft(after.sigLength, 'M-5: IEEE P1363 r||s, 64 bytes').toBe(64);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- M-7, M-8: the address and the session history ---------------------------------

const docsOf = (log: Logged[], from: number, origin: string) =>
  log.slice(from).filter((l) => `https://${l.host}` === origin && (l.dest === 'document' || l.dest === ''));

test('M-7, M-8: the address becomes / before any request, and reload, back, forward and restore load /', async ({ browserName }) => {
  const dir = mkdtempSync('/tmp/lem-m7-');
  // Session restore where the engine has a switch for it in this build.
  const restore: Launch =
    browserName === 'chromium' ? { args: ['--restore-last-session'] } : browserName === 'firefox' ? { prefs: { 'browser.startup.page': 3 } } : {};
  const out: Record<string, unknown> = {};
  try {
    let ctx = await persistent(browserName, dir, restore);
    const p = await firstPage(ctx);
    await warm(ctx);

    // A link from another site to a path, a query and a fragment.
    await p.goto(`${EVIL}/`);
    let mark = srv.log.length;
    await follow(p, '#to-path');
    await appFrame(p);
    await sleep(500);
    const after = srv.log.slice(mark);
    const isTheDocument = (l: Logged) => `https://${l.host}` === T && l.path === '/x/y?q=1' && (l.dest === 'document' || l.dest === '');
    const leaked = after.filter((l) => !isTheDocument(l) && (/\/x\/y|q=1|admin/.test(l.path) || /\/x\/y|q=1|admin/.test(l.referer)));
    out['link'] = {
      url: p.url(),
      found: await p.evaluate(() => (window as unknown as { found?: string }).found),
      historyLength: await p.evaluate(() => history.length),
      documentRequest: after.find(isTheDocument)?.path ?? null,
      requestsCarryingThePath: leaked.map((l) => `${l.host}${l.path} referer=${l.referer}`),
    };
    expect.soft(p.url(), 'M-7: the address is / after a link to a path').toBe(`${T}/`);
    expect.soft(leaked, 'M-7: no request after the document carries the path, query or fragment').toEqual([]);

    // Back to evil.test, forward again: the entry is /.
    await p.goBack();
    const back = p.url();
    mark = srv.log.length;
    await p.goForward();
    await p.waitForURL(`${T}/`).catch(() => undefined);
    await sleep(500);
    const fwdDocs = docsOf(srv.log, mark, T).map((l) => l.path);
    out['back-forward'] = { back, forward: p.url(), forwardDocRequests: fwdDocs, foundAfterForward: await p.evaluate(() => (window as unknown as { found?: string }).found) };
    expect.soft(p.url(), 'M-8: forward returns to /').toBe(`${T}/`);
    expect.soft(fwdDocs.every((x) => x === '/'), 'M-8: forward loads / (or restores from bfcache)').toBe(true);

    mark = srv.log.length;
    await p.reload();
    await sleep(500);
    const reloadDocs = docsOf(srv.log, mark, T);
    out['reload'] = { url: p.url(), docRequests: reloadDocs.map((l) => ({ path: l.path, site: l.site })) };
    expect.soft(reloadDocs.map((l) => l.path), 'M-8: a reload loads /').toEqual(['/']);

    // A typed address with a fragment.
    await p.goto(`${T}/p/q?r=1#frag`);
    await appFrame(p);
    out['typed'] = { url: p.url(), found: await p.evaluate(() => (window as unknown as { found?: string }).found) };
    expect.soft(p.url(), 'M-7: the address is / after a typed path').toBe(`${T}/`);

    // §4.2's bounce, as the Workspace starts it: a new tab (noopener) at
    // start, location.replace to the dashboard, location.replace back to
    // land. The tab should hold one entry, at /.
    if (browserName === 'webkit') {
      out['bounce'] = WEBKIT_SWAP;
    } else {
      const d = await ctx.newPage();
      await d.goto(`${D}/`);
      const opened = ctx.waitForEvent('page', { timeout: 10_000 });
      await d.evaluate((u) => window.open(u, '_blank', 'noopener'), `${T}/__lem/tab/start#w=abc`);
      const t = await opened;
      await t.waitForURL(`${T}/`);
      await t.evaluate((u) => location.replace(u), `${D}/tab/label#i=x&b=y`);
      await t.waitForURL(`${D}/tab/label#i=x&b=y`);
      await t.evaluate((u) => location.replace(u), `${T}/__lem/tab/land#i=x&c=y`);
      await t.waitForURL(`${T}/`);
      await appFrame(t);
      out['bounce'] = { url: t.url(), historyLength: await t.evaluate(() => history.length), found: await t.evaluate(() => (window as unknown as { found?: string }).found) };
      expect.soft(await t.evaluate(() => history.length), 'M-7: the bounce leaves one entry').toBe(1);
      await t.close();
      await d.close();
    }

    // Session restore: the profile closed with the tab open, then opened again.
    await sleep(2_000);
    await ctx.close();
    mark = srv.log.length;
    ctx = await persistent(browserName, dir, restore);
    await sleep(5_000);
    const restoredUrls = ctx.pages().map((x) => x.url());
    out['restore'] = { pages: restoredUrls, docRequests: docsOf(srv.log, mark, T).map((l) => l.path) };
    for (const u of restoredUrls) if (u.startsWith(T)) expect.soft(u, 'M-8: a restored tab is at /').toBe(`${T}/`);
    await ctx.close();
  } finally {
    record('M-7 M-8', out);
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- M-9: processes (informational) ------------------------------------------------

test('M-9: Origin-Agent-Cluster and process separation of the shell and its frames (informational)', async ({ browserName }) => {
  const b = await ephemeral(browserName);
  const out: Record<string, unknown> = {};
  try {
    const tab = await b.ctx.newPage();
    await tab.goto(`${T}/`);
    const fT = await appFrame(tab);
    const ws = await b.ctx.newPage();
    await ws.goto(`${D}/`);
    const fW = await appFrame(ws);
    out['originAgentCluster'] = {
      shell: await tab.evaluate(() => window.originAgentCluster),
      appUnderShell: await fT.evaluate(() => window.originAgentCluster),
      appUnderWorkspace: await fW.evaluate(() => window.originAgentCluster),
    };
    if (browserName === 'chromium') {
      // Out-of-process frames are targets of their own.
      try {
        const cdp = await b.ctx.newCDPSession(tab);
        const { targetInfos } = (await cdp.send('Target.getTargets')) as { targetInfos: Array<{ type: string; url: string }> };
        out['chromiumTargets'] = targetInfos.filter((t) => t.type === 'iframe' || t.type === 'page').map((t) => `${t.type} ${t.url}`);
      } catch (e) {
        out['chromiumTargets'] = `unavailable: ${String(e)}`;
      }
    }
  } finally {
    await b.close();
  }
  if (browserName === 'chromium') {
    // The control: neither the shell nor the frame sends Origin-Agent-Cluster.
    const c = await ephemeral(browserName);
    try {
      const tab = await c.ctx.newPage();
      await tab.goto(`${T}/__m/nooac`);
      const f = await appFrame(tab);
      const cdp = await c.ctx.newCDPSession(tab);
      const { targetInfos } = (await cdp.send('Target.getTargets')) as { targetInfos: Array<{ type: string; url: string }> };
      out['controlWithoutOAC'] = {
        originAgentCluster: { shell: await tab.evaluate(() => window.originAgentCluster), appUnderShell: await f.evaluate(() => window.originAgentCluster) },
        chromiumTargets: targetInfos.filter((t) => t.type === 'iframe' || t.type === 'page').map((t) => `${t.type} ${t.url}`),
      };
    } catch (e) {
      out['controlWithoutOAC'] = `unavailable: ${String(e)}`;
    } finally {
      await c.close();
    }
  }
  record('M-9', out);
});

// ---- M-10: cookie tossing at a t host (informational) ------------------------------

test('M-10: cookies a hostile app on another label sets for the whole site, as seen by a t host (informational)', async ({ browserName }) => {
  const b = await ephemeral(browserName);
  const out: Record<string, unknown> = {};
  try {
    // The hostile app in its own tab (first party on lemhost.test).
    const h = await b.ctx.newPage();
    await h.goto(`${TH}/`);
    const fh = await appFrame(h, AH);
    const tried = [
      '__Host-lem_tab=domain; Domain=lemhost.test; Path=/; Secure; SameSite=None; Max-Age=600',
      '__HOST-lem_tab=upper; Domain=lemhost.test; Path=/; Secure; SameSite=None; Max-Age=600',
      '__host-lem_tab=lower; Domain=lemhost.test; Path=/; Secure; SameSite=None; Max-Age=600',
      '=__Host-lem_tab=nameless; Domain=lemhost.test; Path=/; Secure; SameSite=None; Max-Age=600',
      '__Secure-lem_tab=secure; Domain=lemhost.test; Path=/; Secure; SameSite=None; Max-Age=600',
      'lem_tab=plain; Domain=lemhost.test; Path=/; Secure; SameSite=None; Max-Age=600',
    ];
    out['hostileSees'] = await fh.evaluate((list) => {
      const d = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
      for (const c of list) d?.set?.call(document, c);
      return String(d?.get?.call(document) ?? '');
    }, tried);
    const mark = srv.log.length;
    const t = await b.ctx.newPage();
    await t.goto(`${T}/`);
    const fT = await appFrame(t);
    out['tHostReceived'] = docsOf(srv.log, mark, T).map((l) => l.cookie);
    out['tShellSees'] = await t.evaluate(() => document.cookie);
    out['victimAppSees'] = await fT.evaluate(() => String(Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')?.get?.call(document) ?? ''));
    // Under the Workspace (cross-site), the same app's script: third party.
    const w = await b.ctx.newPage();
    await w.goto(`${D}/`);
    const fw = await appFrame(w);
    out['victimAppUnderWorkspaceSees'] = await fw.evaluate(() => String(Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')?.get?.call(document) ?? ''));
  } finally {
    await b.close();
  }
  record('M-10', out);
});

// ---- Fetch Metadata and Web Locks --------------------------------------------------

test('Sec-Fetch-*: what a t host is sent for each way in', async ({ browserName }) => {
  const b = await ephemeral(browserName);
  const rows: Array<Record<string, string>> = [];
  const row = (what: string, l: Logged | undefined) =>
    rows.push({ what, ...(l ? { host: l.host, path: l.path, method: l.method, dest: l.dest, mode: l.mode, site: l.site, user: l.user, origin: l.origin, referer: l.referer } : { missing: 'no request' }) });
  const last = (from: number, pred: (l: Logged) => boolean) => srv.log.slice(from).find(pred);
  try {
    const p = await b.ctx.newPage();
    let m = srv.log.length;
    await p.goto(`${T}/`);
    await appFrame(p);
    row('typed address', last(m, (l) => `https://${l.host}` === T && l.path === '/'));
    row('the shell frames a/__bb/start', last(m, (l) => `https://${l.host}` === A && l.path === '/__bb/start'));
    row('start frames its content /app/', last(m, (l) => `https://${l.host}` === A && l.path === '/app/'));

    m = srv.log.length;
    await p.reload();
    await appFrame(p);
    row('reload', last(m, (l) => `https://${l.host}` === T && l.path === '/'));

    m = srv.log.length;
    await p.evaluate(() => fetch('/__m/api', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }).then((r) => r.status));
    row('the shell POSTs to its own host', last(m, (l) => `https://${l.host}` === T && l.path === '/__m/api'));

    m = srv.log.length;
    const f = await appFrame(p);
    await f.evaluate((u) => fetch(u, { method: 'POST', mode: 'no-cors', body: 'x', credentials: 'include' }).then(() => 0, () => 1), `${T}/__m/api`);
    row('app script POSTs to the t host', last(m, (l) => `https://${l.host}` === T && l.path === '/__m/api'));

    const e = await b.ctx.newPage();
    await e.goto(`${EVIL}/`);
    m = srv.log.length;
    await follow(e, '#to-path');
    row('a link on another site', last(m, (l) => `https://${l.host}` === T && l.dest !== 'script'));

    const d = await b.ctx.newPage();
    await d.goto(`${D}/`);
    m = srv.log.length;
    const opened = b.ctx.waitForEvent('page', { timeout: 10_000 }).catch(() => null);
    await d.evaluate((u) => window.open(u, '_blank', 'noopener'), `${T}/__lem/tab/start#w=abc`);
    (await opened)?.close().catch(() => undefined);
    await sleep(500);
    row("D's window.open(..., 'noopener') (the Workspace's open)", last(m, (l) => `https://${l.host}` === T && l.path === '/__lem/tab/start'));

    m = srv.log.length;
    if (browserName === 'webkit') {
      rows.push({ what: "D's location.replace (the landing)", missing: WEBKIT_SWAP });
    } else {
      await d.evaluate((u) => location.replace(u), `${T}/__lem/tab/land#i=x&c=y`);
      await d.waitForURL(`${T}/`).catch(() => undefined);
      row("D's location.replace (the landing)", last(m, (l) => `https://${l.host}` === T && l.path === '/__lem/tab/land'));
    }

    // A t host framed by anyone: what such a request says (the shell must refuse it).
    m = srv.log.length;
    await d.goto(`${EVIL}/`);
    await d.evaluate((u) => {
      const i = document.createElement('iframe');
      i.src = u;
      document.body.append(i);
    }, `${T}/`);
    await sleep(1_500);
    row('evil.test frames the t host', last(m, (l) => `https://${l.host}` === T && l.path === '/'));
  } finally {
    await b.close();
    record('Sec-Fetch', rows);
  }
});

test('Web Locks: available in the shell; a shared hold keeps an exclusive request waiting (§4.1)', async ({ browserName }) => {
  const b = await ephemeral(browserName);
  let out: Record<string, unknown> = {};
  try {
    const p1 = await b.ctx.newPage();
    await p1.goto(`${T}/`);
    const p2 = await b.ctx.newPage();
    await p2.goto(`${T}/`);
    const available = await p1.evaluate(() => typeof navigator.locks?.request === 'function');
    if (available) {
      await p1.evaluate(() => {
        void navigator.locks.request('lem-tab-exchange', { mode: 'shared' }, () => new Promise((r) => setTimeout(r, 4_000)));
      });
      await sleep(300);
      const exclusiveWhileShared = await p2.evaluate(() => navigator.locks.request('lem-tab-exchange', { mode: 'exclusive', ifAvailable: true }, (l) => l !== null));
      const sharedWhileShared = await p2.evaluate(() => navigator.locks.request('lem-tab-exchange', { mode: 'shared', ifAvailable: true }, (l) => l !== null));
      const t0 = Date.now();
      await p2.evaluate(() => navigator.locks.request('lem-tab-exchange', { mode: 'exclusive' }, () => true));
      const waitedMs = Date.now() - t0;
      const f = await appFrame(p1);
      const frameSeesShellLocks = await f.evaluate(async () => {
        await navigator.locks.request('x', { mode: 'shared' }, () => undefined);
        const q = await navigator.locks.query();
        return [...(q.held ?? []), ...(q.pending ?? [])].map((l) => l.name);
      });
      out = { available, exclusiveWhileShared, sharedWhileShared, exclusiveWaitedMs: waitedMs, frameSeesShellLocks };
      expect.soft(exclusiveWhileShared, 'Web Locks: exclusive not granted while another tab holds it shared').toBe(false);
      expect.soft(sharedWhileShared, 'Web Locks: shared granted alongside shared').toBe(true);
    } else {
      out = { available };
    }
    expect.soft(available, 'Web Locks: navigator.locks in the shell').toBe(true);
  } finally {
    await b.close();
  }
  record('Web Locks', out);
});
