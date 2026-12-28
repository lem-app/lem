// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The shell here is a harness fixture (fakecp/tab/shell.html) served
// on evil.test, not Lem's shell. The global hook "own-tab" is the switch;
// "no-ancestors" drops frame-ancestors from the label pages, so a test sees
// the frame's own parent check alone.

import type { BrowserContext, Frame, Page } from '@playwright/test';
import { lostChannels } from '../lib/channels.ts';
import { expect, test } from '../lib/fixtures.ts';
import { RES, U1, contentFrame, coreOf, hostLog, open, originOf, plant, probe, setGlobalHooks, signIn, storageOf, type Res } from '../lib/rt.ts';
import { Finger, cellOf } from '../lib/touch.ts';

interface Seen {
  origin: string;
  data: { t?: string; s?: string; cid?: string } | null;
}
interface Shell {
  seen: Seen[];
  frame(src: string, kind: 'app' | 'terminal'): void;
  post(msg: unknown, target: string): void;
  connect(o: { target: string; init: Record<string, unknown> }): Promise<string>;
}
declare global {
  interface Window {
    __rt: Shell;
  }
}

test.afterEach(async () => {
  await setGlobalHooks([]);
});

const tabOf = async (r: Res) => `https://t${await coreOf(r)}.u.lem.test`;
const kindOf = (r: Res) => (r.id.startsWith('trm_') ? 'terminal' : 'app');
const entryOf = async (r: Res) => `${await originOf(r)}${kindOf(r) === 'terminal' ? '/__bb/term' : '/__bb/start'}`;

function initOf(r: Res, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const base = { v: 1, t: 'init', kind: kindOf(r), user_id: U1, machine_id: r.machine, resource_id: r.id };
  return kindOf(r) === 'app' ? { ...base, upstream: { port: 8080, family: 'v4' }, ...extra } : { ...base, ...extra };
}

const lost = new WeakMap<Page, (r: Res) => Promise<number>>();

/** The fixture is / on a t or x host, /tab-shell.html on evil.test. */
async function shellWith(context: BrowserContext, shellOrigin: string, src: string, kind: 'app' | 'terminal'): Promise<Page> {
  const p = await context.newPage();
  lost.set(p, await lostChannels(p));
  await p.goto(shellOrigin.endsWith('evil.test') ? `${shellOrigin}/tab-shell.html` : `${shellOrigin}/`);
  await p.evaluate(({ src, kind }) => window.__rt.frame(src, kind), { src, kind });
  return p;
}

/** As the dashboard does, asks for another connection where the browser lost the channel of one. */
async function connect(p: Page, r: Res, extra: Record<string, unknown> = {}): Promise<void> {
  const target = await originOf(r);
  const losses = async () => (await lost.get(p)?.(r)) ?? 0;
  for (;;) {
    const before = await losses();
    try {
      await p.evaluate(({ target, init }) => window.__rt.connect({ target, init }), { target, init: initOf(r, extra) });
      return;
    } catch (e) {
      if (!String(e).includes('the frame ended its connection')) throw e;
      await expect.poll(losses, { message: `${String(e)}, and the browser had not lost its channel` }).toBeGreaterThan(before);
    }
  }
}

const seen = (p: Page) => p.evaluate(() => window.__rt.seen);
const types = async (p: Page) => (await seen(p)).map((m) => String(m.data?.t));

/** A frame refused by frame-ancestors keeps its URL on WebKit but holds no
 * such document. */
async function rendered(p: Page, src: string, marker: string): Promise<boolean> {
  const f = p.frames().find((x) => x.url() === src);
  if (!f) return false;
  return Promise.race([
    f.evaluate((m) => document.documentElement.outerHTML.includes(m), marker).catch(() => false),
    new Promise<boolean>((r) => setTimeout(() => r(false), 3000)),
  ]);
}

/** The page's module scripts have run (they run before the load ends), so a message posted now
 * finds its listener: the clear page has no word of its own that it is ready. */
async function scriptsRan(p: Page, src: string): Promise<boolean> {
  const f = p.frames().find((x) => x.url() === src);
  return f === undefined ? false : f.evaluate(() => document.readyState === 'complete').catch(() => false);
}

async function initAndPrepare(p: Page, target: string, init: Record<string, unknown>, ms = 3000): Promise<string[]> {
  await p.evaluate(({ target, init }) => {
    window.__rt.post(init, target);
    window.__rt.post({ v: 1, t: 'prepare' }, target);
  }, { target, init });
  await p.waitForTimeout(ms);
  return types(p);
}

test('own tabs on, the frame admits its own tab shell: ready to it, then init, fp, a connection', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const tab = await tabOf(RES.a1);
  const a1 = await originOf(RES.a1);
  const p = await shellWith(context, tab, await entryOf(RES.a1), 'app');
  await expect.poll(() => types(p), { timeout: 15_000 }).toContain('ready');
  const t0 = Date.now();
  await connect(p, RES.a1, { path: '/whoami?ot20a=1' });
  expect((await seen(p)).every((m) => m.origin === a1)).toBe(true);
  expect(await types(p)).toEqual(expect.arrayContaining(['ready', 'fp', 'answer', 'state']));
  await expect.poll(async () => (await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id).map((l) => l.path), { timeout: 20_000 }).toContain('/whoami?ot20a=1');
});

test('own tabs off, a frame under its tab shell is refused: by frame-ancestors, and by the frame itself', async ({ page, context }) => {
  await signIn(page);
  // frame-ancestors: no entry page renders under t<own core>.
  for (const r of [RES.a1, RES.termA]) {
    const src = await entryOf(r);
    const p = await shellWith(context, await tabOf(r), src, kindOf(r));
    await p.waitForTimeout(2500);
    expect(await rendered(p, src, kindOf(r) === 'app' ? 'app-frame.js' : 'term.js'), `${src} rendered under its tab shell with own tabs off`).toBe(false);
    await p.close();
  }
  // The frame's own check, frame-ancestors dropped: no ready, init ignored.
  await setGlobalHooks(['no-ancestors']);
  const p = await shellWith(context, await tabOf(RES.a1), await entryOf(RES.a1), 'app');
  await p.waitForTimeout(2500);
  const got = await initAndPrepare(p, await originOf(RES.a1), initOf(RES.a1));
  expect(got, 'the frame spoke to its tab shell with own tabs off').toEqual([]);
});

test('own tabs on, a parent on another core, another label kind or another site is not admitted', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab', 'no-ancestors']);
  const a1 = await originOf(RES.a1);
  const core = await coreOf(RES.a1);
  const parents = [await tabOf(RES.a2), `https://x${core}.u.lem.test`, 'https://evil.test'];
  for (const parent of parents) {
    const p = await shellWith(context, parent, await entryOf(RES.a1), 'app');
    await p.waitForTimeout(2500);
    const got = await initAndPrepare(p, a1, initOf(RES.a1));
    expect(got, `the frame spoke to ${parent}`).toEqual([]);
    await p.close();
  }
});

test('own tabs on, frame-ancestors name exactly t<own core>: start, term and clear render under it only', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const pages: [Res, string, string][] = [
    [RES.a1, `${await originOf(RES.a1)}/__bb/start`, 'app-frame.js'],
    [RES.a1, `${await originOf(RES.a1)}/__bb/clear`, 'clear.js'],
    [RES.termA, `${await originOf(RES.termA)}/__bb/term`, 'term.js'],
  ];
  for (const [r, src, marker] of pages) {
    const own = await shellWith(context, await tabOf(r), src, kindOf(r));
    await expect.poll(() => rendered(own, src, marker), { timeout: 10_000 }).toBe(true);
    await own.close();
    for (const parent of [await tabOf(r === RES.termA ? RES.a1 : RES.a2), `https://x${await coreOf(r)}.u.lem.test`]) {
      const p = await shellWith(context, parent, src, kindOf(r));
      await p.waitForTimeout(2500);
      expect(await rendered(p, src, marker), `${src} rendered under ${parent}`).toBe(false);
      await p.close();
    }
  }
});

test('the documents the worker builds name t<own core> too, and no other', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const a1 = await originOf(RES.a1);
  // As the real flow does, so the worker registers in the shell's partition
  // (on WebKit a partition of its own).
  const own = await shellWith(context, await tabOf(RES.a1), await entryOf(RES.a1), 'app');
  await expect.poll(() => types(own), { timeout: 15_000 }).toContain('ready');
  await connect(own, RES.a1, { path: '/landed?ot21b-own' });
  await expect
    .poll(() => rendered(own, `${a1}/landed?ot21b-own`, 'Landed'), { timeout: 20_000, message: 'the app document under its own tab shell' })
    .toBe(true);
  // Framed inside this same top-level page, so in the same partition on every
  // engine: the worker serves the document, and only frame-ancestors can
  // refuse it.
  for (const parent of [await tabOf(RES.a2), `https://x${await coreOf(RES.a1)}.u.lem.test`]) {
    const tag = `ot21b-${parent.slice(8, 9)}`;
    const src = `${a1}/landed?${tag}`;
    const t1 = Date.now();
    await own.evaluate((u) => {
      const i = document.createElement('iframe');
      i.src = u;
      document.body.append(i);
    }, `${parent}/`);
    await expect.poll(() => own.frames().some((x) => x.url() === `${parent}/`)).toBe(true);
    const mid = own.frames().find((x) => x.url() === `${parent}/`);
    if (!mid) throw new Error(`no ${parent} frame`);
    await mid.waitForFunction(() => typeof window.__rt !== 'undefined');
    await mid.evaluate((u) => window.__rt.frame(u, 'app'), src);
    // Else this step would test nothing: the worker answered it.
    await expect
      .poll(async () => (await hostLog('upstream')).some((l) => l.at >= t1 && l.path === `/landed?${tag}`), {
        timeout: 15_000,
        message: `the worker served ${src} under ${parent}`,
      })
      .toBe(true);
    await own.waitForTimeout(1500);
    expect(await rendered(own, src, 'Landed'), `an app document rendered under ${parent}`).toBe(false);
  }
});

test('own tabs off, the documents the worker builds do not render under the tab shell', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await contentFrame(page, RES.a1);
  const src = `${await originOf(RES.a1)}/landed?ot21d`;
  const p = await shellWith(context, await tabOf(RES.a1), src, 'app');
  await p.waitForTimeout(3000);
  expect(await rendered(p, src, 'Landed'), 'an app document rendered under its tab shell with own tabs off').toBe(false);
});

test('the clear page answers only the origin its clear came from, and only an admitted one', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'ot21c');
  await setGlobalHooks(['own-tab', 'no-ancestors']);
  const a1 = await originOf(RES.a1);
  const src = `${a1}/__bb/clear`;
  const x = await shellWith(context, `https://x${await coreOf(RES.a1)}.u.lem.test`, src, 'app');
  await expect.poll(() => rendered(x, src, 'clear.js')).toBe(true);
  await expect.poll(() => scriptsRan(x, src)).toBe(true);
  await x.evaluate((o) => window.__rt.post({ v: 1, t: 'clear' }, o), a1);
  await x.waitForTimeout(3000);
  expect(await types(x), 'the clear page answered a parent it does not admit').toEqual([]);
  expect((await storageOf(await probe(context, RES.a1))).local, 'a parent it does not admit cleared the origin').toContain('canary-ot21c');
  await x.close();
  const t = await shellWith(context, await tabOf(RES.a1), src, 'app');
  await expect.poll(() => rendered(t, src, 'clear.js')).toBe(true);
  await expect.poll(() => scriptsRan(t, src)).toBe(true);
  await t.evaluate((o) => window.__rt.post({ v: 1, t: 'clear' }, o), a1);
  await expect.poll(() => types(t), { timeout: 10_000 }).toEqual(['cleared']);
  expect((await seen(t))[0]?.origin).toBe(a1);
});

test('a reserved, fragment, dotted or foreign init.path from the tab shell opens nothing', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const a1 = await originOf(RES.a1);
  const t0 = Date.now();
  for (const path of ['/__bb/start', '/__BB/clear', '/__bitbang__/label-sw.js', '/__lem/x', '/x/../__bb/start', '/x/%2e%2e/__bb/start', '/%5F%5Fbb/start',
    '/whoami#frag', '//evil.test/x', '/\\evil.test/x']) {
    const p = await shellWith(context, await tabOf(RES.a1), await entryOf(RES.a1), 'app');
    await expect.poll(() => types(p), { timeout: 15_000 }).toContain('ready');
    const got = await initAndPrepare(p, a1, initOf(RES.a1, { path }), 1500);
    expect(got, `the frame took init.path ${JSON.stringify(path)}`).toEqual(['ready']);
    await p.close();
  }
  expect((await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id), 'a refused path reached the app').toEqual([]);
});

// A pressed link's page reaches a new pane in its first init, after the user's click in the
// dashboard's own bar: the frame takes init.path from its parent, the dashboard, too.
test('init.path from the dashboard, the frame\'s parent, is taken', async ({ page }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const a1 = await originOf(RES.a1);
  // As a D hook: a frame D did not make, given an init with a path.
  const got = await page.evaluate(
    async ({ origin, init }) => {
      const f = document.createElement('iframe');
      f.setAttribute('sandbox', 'allow-scripts allow-same-origin');
      f.src = `${origin}/__bb/start`;
      document.body.appendChild(f);
      const said: string[] = [];
      window.addEventListener('message', (e) => {
        if (e.source === f.contentWindow) said.push(String((e.data as { t?: string })?.t));
      });
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 100 && !said.includes('ready'); i++) await wait(100);
      f.contentWindow?.postMessage(init, origin);
      f.contentWindow?.postMessage({ v: 1, t: 'prepare' }, origin);
      for (let i = 0; i < 100 && !said.includes('fp'); i++) await wait(100);
      f.remove();
      return said;
    },
    { origin: a1, init: initOf(RES.a1, { path: '/whoami?ot12b' }) },
  );
  expect(got, 'the frame refused init.path from the dashboard').toContain('fp');
});

test('own tabs on, an app URL opened top-level is handed to its tab and never served; a frame page or a terminal gets the refusal page', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  await open(page, RES.a1);
  await contentFrame(page, RES.a1);
  const t0 = Date.now();
  const cold = await context.newPage();
  await cold.goto(`${await originOf(RES.a1)}/whoami?ot08`, { waitUntil: 'commit' }).catch(() => undefined);
  await expect.poll(() => cold.url(), { timeout: 30_000 }).toBe(`${await tabOf(RES.a1)}/#at=${encodeURIComponent('/whoami?ot08')}`);
  await cold.close();
  for (const u of [`${await originOf(RES.a1)}/__bb/start`, `${await originOf(RES.termA)}/__bb/term`]) {
    const top = await context.newPage();
    await top.goto(u);
    await expect(top.locator('body'), `${u} served top-level`).toContainText('only works inside the Lem dashboard');
    await top.close();
  }
  await page.waitForTimeout(1000);
  expect((await hostLog('upstream')).filter((l) => l.at >= t0 && String(l.path).includes('ot08')), 'the app served a top-level load').toEqual([]);
});

/** The URL's own query and fragment are the shell's to choose. */
async function terminalUnderTab(context: BrowserContext, suffix = '', extra: Record<string, unknown> = {}): Promise<{ p: Page; f: Frame }> {
  const to = await originOf(RES.termA);
  const src = `${to}/__bb/term${suffix}`;
  const p = await shellWith(context, await tabOf(RES.termA), src, 'terminal');
  await expect.poll(() => types(p), { timeout: 15_000 }).toContain('ready');
  await connect(p, RES.termA, extra);
  const f = p.frames().find((x) => x.url().startsWith(`${to}/__bb/term`));
  if (!f) throw new Error('no terminal frame');
  await expect(f.locator('.lem-test-rows')).toContainText('$', { timeout: 15_000 });
  await f.locator('.xterm').click();
  return { p, f };
}

const asks = async (p: Page) => (await types(p)).filter((t) => t === 'copy_ask').length;

async function typedSince(t0: number): Promise<string> {
  return (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
}

test('under the tab shell, nothing in the terminal\'s URL becomes input', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const t0 = Date.now();
  const { p } = await terminalUnderTab(context, '?cmd=echo%20ot09a%0d#echo%20ot09a%0d');
  await p.waitForTimeout(2000);
  expect(await typedSince(t0), "the terminal's URL became input").toBe('');
});

test('under the tab shell, copy only lowers or answers the frame\'s ask; a query is never answered', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const to = await originOf(RES.termA);
  const t0 = Date.now();
  // Ask first (no copy in init); the shell raises it unasked.
  const { p, f } = await terminalUnderTab(context);
  await p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true }, o), to);
  await p.waitForTimeout(500);
  await p.keyboard.type('copy\r');
  await expect(f.locator('.lem-test-rows')).toContainText('copy done');
  await expect.poll(() => types(p), { timeout: 5000, message: 'an unasked raise from the tab shell let a program copy' }).toContain('copy_ask');
  const t1 = Date.now();
  await p.keyboard.type('copyquery\r');
  await expect(f.locator('.lem-test-rows')).toContainText('query done');
  await p.waitForTimeout(500);
  expect(await typedSince(t1), 'the frame answered an OSC 52 query').toBe('copyquery\r');
  expect(await typedSince(t0)).toContain('copy\r');
});

// PROGRAM_COPY.offerFor (term.js): how long the frame's question stays open.
const OFFER_FOR = 15_000;

test('under the tab shell, an allow long after the frame asked is no answer: Ask first stays', async ({ page, context }) => {
  test.setTimeout(90_000);
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const to = await originOf(RES.termA);
  const { p, f } = await terminalUnderTab(context);
  await p.keyboard.type('copy\r');
  await expect(f.locator('.lem-test-rows')).toContainText('copy done');
  await expect.poll(() => asks(p)).toBe(1);
  await p.waitForTimeout(OFFER_FOR + 1000);
  await p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true }, o), to);
  await p.waitForTimeout(300);
  await f.locator('.xterm').click();
  await p.keyboard.type('copy\r');
  await expect.poll(() => asks(p), { timeout: 5000, message: 'a late allow from the tab shell raised the mode' }).toBe(2);
});

async function countWrites(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const w = window as unknown as { __writes: string[] };
    w.__writes = [];
    const clip = navigator.clipboard as Clipboard | undefined;
    if (clip === undefined) return;
    const write = clip.writeText.bind(clip);
    clip.writeText = (t: string) => {
      w.__writes.push(t);
      return write(t);
    };
  });
}

const writes = (f: Frame) => f.evaluate(() => (window as unknown as { __writes: string[] }).__writes);

test("under the tab shell, the Program copy switch off writes and asks nothing; on gives back Allowed, and never more than the tab had", async ({ page, context }) => {
  await countWrites(context);
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const to = await originOf(RES.termA);
  const { p, f } = await terminalUnderTab(context, '', { copy: true });
  await p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true, paused: true }, o), to);
  await p.waitForTimeout(300);
  await p.keyboard.type('copy\r');
  await expect(f.locator('.lem-test-rows')).toContainText('copy done');
  await p.waitForTimeout(1000);
  expect(await writes(f), "a program copied with the tab's Program copy off").toEqual([]);
  expect(await asks(p), "the frame asked with the tab's Program copy off").toBe(0);
  await p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true }, o), to);
  await p.waitForTimeout(300);
  await f.locator('.xterm').click();
  await p.keyboard.type('copy\r');
  await expect.poll(() => writes(f), { timeout: 5000, message: "the tab's Program copy on again did not give back Allowed" }).toEqual(['copied by a program']);
  // A write held by the rate limit is dropped by Off: Off then On inside its
  // 250 ms releases nothing.
  await p.evaluate((o) => {
    window.addEventListener('message', (e) => {
      if ((e.data as { lemTest?: string } | null)?.lemTest !== 'wrote') return;
      window.__rt.post({ v: 1, t: 'copy', allow: true, paused: true }, o);
      window.__rt.post({ v: 1, t: 'copy', allow: true }, o);
    });
  }, to);
  await f.evaluate(() => {
    const w = window as unknown as { __writes: string[] };
    const clip = navigator.clipboard;
    const write = clip.writeText.bind(clip);
    clip.writeText = (t: string) => {
      if (w.__writes.length === 1) window.parent.postMessage({ lemTest: 'wrote' }, '*');
      return write(t);
    };
  });
  // Past the last write's 250 ms: the first goes at once, the second waits.
  await p.waitForTimeout(600);
  await f.locator('.xterm').click();
  await p.keyboard.type('copy2\r');
  await expect(f.locator('.lem-test-rows')).toContainText('copy2 done');
  await p.waitForTimeout(1000);
  expect(await writes(f), 'a write held before Off went out after On').toEqual(['copied by a program', 'first copy']);
  await p.close();
  // Off or Ask first at open: the switch on is no raise.
  for (const extra of [{ copy_off: true }, {}]) {
    const t = await terminalUnderTab(context, '', extra);
    await t.p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true, paused: true }, o), to);
    await t.p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true }, o), to);
    await t.p.waitForTimeout(300);
    await t.f.locator('.xterm').click();
    await t.p.keyboard.type('copy\r');
    await expect(t.f.locator('.lem-test-rows')).toContainText('copy done');
    await expect.poll(() => asks(t.p), { timeout: 5000 }).toBe(1);
    expect(await writes(t.f), `the Program copy switch granted copy to a tab opened ${JSON.stringify(extra)}`).toEqual([]);
    await t.p.close();
  }
});

// A long press, a drag and the selection bar's Copy are the user's own copy,
// which the switch does not govern, even over a mouse-tracking program.
test.describe('Program copy off on a phone', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });

  test("with the switch off a program's copy writes and shows nothing; the user's own selection Copy still copies", async ({ page, context, browserName }) => {
    await countWrites(context);
    // The user's Copy goes through a copy event first (setData).
    await context.addInitScript(() => {
      const w = window as unknown as { __writes: string[] };
      const set = DataTransfer.prototype.setData;
      DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
        w.__writes.push(data);
        set.call(this, type, data);
      };
    });
    await setGlobalHooks(['own-tab']);
    await signIn(page);
    const to = await originOf(RES.termA);
    const { p, f } = await terminalUnderTab(context, '', { copy: true });
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: to });
    await p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true, paused: true }, o), to);
    await p.waitForTimeout(300);
    await p.keyboard.type('mouse\r');
    await expect(f.locator('.lem-test-rows')).toContainText('mouse on');
    await p.keyboard.type('copy\r');
    await expect(f.locator('.lem-test-rows')).toContainText('copy done');
    await p.waitForTimeout(1000);
    expect(await writes(f), "a program copied with the tab's Program copy off").toEqual([]);
    await expect(f.locator('.lem-copy-offer:not(.lem-link-offer):not(.lem-file-offer)'), "a program's copy was offered with Program copy off").toBeHidden();
    expect(await asks(p), "the frame asked with the tab's Program copy off").toBe(0);
    await expect(f.locator('.lem-note')).toHaveText('A program tried to copy: Program copy is off.');
    await p.keyboard.type('pick alpha-beta gamma\r');
    await expect(f.locator('.lem-test-rows')).toContainText('pick alpha-beta gamma');
    const finger = await Finger.on(p, f, browserName);
    const from = await cellOf(f, 'alpha-beta', 1);
    const end = await cellOf(f, 'gamma', 4);
    await finger.fire('start', [from]);
    await p.waitForTimeout(700);
    for (let i = 1; i <= 6; i++) {
      await finger.fire('move', [{ x: from.x + ((end.x - from.x) * i) / 6, y: from.y }]);
      await p.waitForTimeout(16);
    }
    await finger.fire('end', [end]);
    const bar = f.locator('.lem-selbar');
    await expect(bar).toBeVisible();
    await bar.getByRole('button', { name: 'Copy' }).click();
    await expect.poll(() => writes(f)).toEqual(['alpha-beta gamma']);
    await expect(f.locator('.lem-note')).toHaveText('Copied');
  });
});

test('under the tab shell, Off is never lifted, even as the answer to the frame\'s own ask', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const to = await originOf(RES.termA);
  const { p, f } = await terminalUnderTab(context, '', { copy_off: true });
  await p.keyboard.type('copy\r');
  await expect(f.locator('.lem-test-rows')).toContainText('copy done');
  await expect.poll(() => asks(p)).toBe(1);
  // An answer in time.
  await p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true, off: false }, o), to);
  await p.waitForTimeout(1200);
  await f.locator('.xterm').click();
  await p.keyboard.type('copy\r');
  await expect.poll(() => asks(p), { timeout: 5000, message: 'the tab shell lifted Off' }).toBe(2);
});

// Chromium with Safari's user agent: the line's detection is display only.
test.describe("Safari's line on a phone", () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'the layout, measured once');
  test.use({
    viewport: { width: 390, height: 844 },
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  });

  test('Safari\'s line holds at 320 and 390 px: its sentence whole on one row, the buttons beside or under it', async ({ page }) => {
    // Before the sign-in: the session's own_tab is read then.
    await setGlobalHooks(['own-tab']);
    await signIn(page);
    await open(page, RES.a1);
    const line = page.getByTestId('own-tab-safari');
    await expect(line).toBeVisible();
    await expect(line.locator('p')).toHaveText('Safari signs you out of apps in the Workspace.');
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForTimeout(200);
      const m = await line.evaluate((el) => {
        const p = el.querySelector('p') as HTMLElement;
        const lh = parseFloat(getComputedStyle(p).lineHeight);
        return {
          line: el.getBoundingClientRect().height,
          text: p.getBoundingClientRect().height,
          lh,
          clipped: p.scrollWidth > p.clientWidth || el.scrollWidth > el.clientWidth,
          sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          size: getComputedStyle(p).fontSize,
        };
      });
      console.log(`Safari's line at ${width} px: ${m.line} px tall, its sentence ${m.text} px (${m.text / m.lh} rows)`);
      expect(m.text, `the sentence takes more than one row at ${width} px`).toBeLessThanOrEqual(m.lh * 1.5);
      expect(m.line, `the line is taller than two rows of controls at ${width} px`).toBeLessThanOrEqual(72);
      expect(m.clipped, `the line is cut at ${width} px`).toBe(false);
      expect(m.sideways, `the page scrolls sideways at ${width} px`).toBe(false);
      expect(m.size).toBe('12px');
    }
  });
});
