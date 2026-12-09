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

// Own tabs, the runtime's part (ADR-0014 §3.2, §9; build step 3): where the
// control plane's switch is on, a resource frame admits as its parent the
// dashboard or its own tab shell, https://t<own core>.<suffix>, and nothing
// else; the shell alone may name an app's first path. The shell here is a
// harness fixture (fakecp/tab/shell.html) on t<core> and x<core> hosts and
// on evil.test, not Lem's shell. The global hook "own-tab" is the switch;
// "no-ancestors" drops frame-ancestors from the label pages, so a test sees
// the frame's own parent check alone.

import type { BrowserContext, Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, SECURE, U1, contentFrame, coreOf, hostLog, open, originOf, plant, probe, setGlobalHooks, signIn, storageOf, type Res } from '../lib/rt.ts';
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

/** A top-level fixture page at shellOrigin (its URL: / on a t or x host,
 * /tab-shell.html on evil.test) holding src in a frame. */
async function shellWith(context: BrowserContext, shellOrigin: string, src: string, kind: 'app' | 'terminal'): Promise<Page> {
  const p = await context.newPage();
  await p.goto(shellOrigin.endsWith('evil.test') ? `${shellOrigin}/tab-shell.html` : `${shellOrigin}/`);
  await p.evaluate(({ src, kind }) => window.__rt.frame(src, kind), { src, kind });
  return p;
}

const seen = (p: Page) => p.evaluate(() => window.__rt.seen);
const types = async (p: Page) => (await seen(p)).map((m) => String(m.data?.t));

/** Whether src's own document is in p's frame (a frame refused by
 * frame-ancestors keeps its URL on WebKit but holds no such document). */
async function rendered(p: Page, src: string, marker: string): Promise<boolean> {
  const f = p.frames().find((x) => x.url() === src);
  if (!f) return false;
  return Promise.race([
    f.evaluate((m) => document.documentElement.outerHTML.includes(m), marker).catch(() => false),
    new Promise<boolean>((r) => setTimeout(() => r(false), 3000)),
  ]);
}

/** The shell's frame: its ready came, init and prepare go to target; what
 * the frame said back. */
async function initAndPrepare(p: Page, target: string, init: Record<string, unknown>, ms = 3000): Promise<string[]> {
  await p.evaluate(({ target, init }) => {
    window.__rt.post(init, target);
    window.__rt.post({ v: 1, t: 'prepare' }, target);
  }, { target, init });
  await p.waitForTimeout(ms);
  return types(p);
}

test('OT-20a: own tabs on, the frame admits its own tab shell: ready to it, then init, fp, a connection', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const tab = await tabOf(RES.a1);
  const a1 = await originOf(RES.a1);
  const p = await shellWith(context, tab, await entryOf(RES.a1), 'app');
  await expect.poll(() => types(p), { timeout: 15_000 }).toContain('ready');
  const t0 = Date.now();
  await p.evaluate(({ target, init }) => window.__rt.connect({ target, init }), { target: a1, init: initOf(RES.a1, { path: '/whoami?ot20a=1' }) });
  // Everything the frame said came from its own origin, to this parent.
  expect((await seen(p)).every((m) => m.origin === a1)).toBe(true);
  expect(await types(p)).toEqual(expect.arrayContaining(['ready', 'fp', 'answer', 'state']));
  // The content frame opened at init.path, query and all.
  await expect.poll(async () => (await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id).map((l) => l.path), { timeout: 20_000 }).toContain('/whoami?ot20a=1');
});

test('OT-20b: own tabs off, a frame under its tab shell is refused: by frame-ancestors, and by the frame itself', async ({ page, context }) => {
  await signIn(page);
  // frame-ancestors: no entry page renders under t<own core>.
  for (const r of [RES.a1, RES.termA]) {
    const src = await entryOf(r);
    const p = await shellWith(context, await tabOf(r), src, kindOf(r));
    await p.waitForTimeout(2500);
    expect(await rendered(p, src, kindOf(r) === 'app' ? 'app-frame.js' : 'term.js'), `${SECURE} ${src} rendered under its tab shell with own tabs off`).toBe(false);
    await p.close();
  }
  // The frame's own check, frame-ancestors dropped: no ready, init ignored.
  await setGlobalHooks(['no-ancestors']);
  const p = await shellWith(context, await tabOf(RES.a1), await entryOf(RES.a1), 'app');
  await p.waitForTimeout(2500);
  const got = await initAndPrepare(p, await originOf(RES.a1), initOf(RES.a1));
  expect(got, `${SECURE} the frame spoke to its tab shell with own tabs off`).toEqual([]);
});

test('OT-20c: own tabs on, a parent on another core, another label kind or another site is not admitted', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab', 'no-ancestors']);
  const a1 = await originOf(RES.a1);
  const core = await coreOf(RES.a1);
  const parents = [await tabOf(RES.a2), `https://x${core}.u.lem.test`, 'https://evil.test'];
  for (const parent of parents) {
    const p = await shellWith(context, parent, await entryOf(RES.a1), 'app');
    await p.waitForTimeout(2500);
    const got = await initAndPrepare(p, a1, initOf(RES.a1));
    expect(got, `${SECURE} the frame spoke to ${parent}`).toEqual([]);
    await p.close();
  }
});

test('OT-21a: own tabs on, frame-ancestors name exactly t<own core>: start, term and clear render under it only', async ({ page, context }) => {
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
      expect(await rendered(p, src, marker), `${SECURE} ${src} rendered under ${parent}`).toBe(false);
      await p.close();
    }
  }
});

test('OT-21b: the documents the worker builds name t<own core> too, and no other', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const a1 = await originOf(RES.a1);
  // As the real flow does: the connection frame under the shell, so its
  // worker registers in the shell's partition (on WebKit a partition of its
  // own), connected, and its content frame opened at a path: a document the
  // worker builds, with the shell as its top-level ancestor.
  const own = await shellWith(context, await tabOf(RES.a1), await entryOf(RES.a1), 'app');
  await expect.poll(() => types(own), { timeout: 15_000 }).toContain('ready');
  await own.evaluate(({ target, init }) => window.__rt.connect({ target, init }), { target: a1, init: initOf(RES.a1, { path: '/landed?ot21b-own' }) });
  await expect
    .poll(() => rendered(own, `${a1}/landed?ot21b-own`, 'Landed'), { timeout: 20_000, message: 'the app document under its own tab shell' })
    .toBe(true);
  // Another core's shell, or another kind's, between the document and the
  // shell: framed inside this same top-level page, so in the same partition
  // on every engine (WebKit's too), the worker serves the document, and only
  // its frame-ancestors can refuse it.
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
    expect(await rendered(own, src, 'Landed'), `${SECURE} an app document rendered under ${parent}`).toBe(false);
  }
});

test('OT-21d: own tabs off, the documents the worker builds do not render under the tab shell', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await contentFrame(page, RES.a1);
  const src = `${await originOf(RES.a1)}/landed?ot21d`;
  const p = await shellWith(context, await tabOf(RES.a1), src, 'app');
  await p.waitForTimeout(3000);
  expect(await rendered(p, src, 'Landed'), `${SECURE} an app document rendered under its tab shell with own tabs off`).toBe(false);
});

test('OT-21c: the clear page answers only the origin its clear came from, and only an admitted one', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'ot21c');
  await setGlobalHooks(['own-tab', 'no-ancestors']);
  const a1 = await originOf(RES.a1);
  const src = `${a1}/__bb/clear`;
  // x<own core>: no answer, nothing cleared.
  const x = await shellWith(context, `https://x${await coreOf(RES.a1)}.u.lem.test`, src, 'app');
  await expect.poll(() => rendered(x, src, 'clear.js')).toBe(true);
  await x.evaluate((o) => window.__rt.post({ v: 1, t: 'clear' }, o), a1);
  await x.waitForTimeout(3000);
  expect(await types(x), `${SECURE} the clear page answered a parent it does not admit`).toEqual([]);
  expect((await storageOf(await probe(context, RES.a1))).local, `${SECURE} a parent it does not admit cleared the origin`).toContain('canary-ot21c');
  await x.close();
  // t<own core>: cleared, the answer to it.
  const t = await shellWith(context, await tabOf(RES.a1), src, 'app');
  await expect.poll(() => rendered(t, src, 'clear.js')).toBe(true);
  await t.evaluate((o) => window.__rt.post({ v: 1, t: 'clear' }, o), a1);
  await expect.poll(() => types(t), { timeout: 10_000 }).toEqual(['cleared']);
  expect((await seen(t))[0]?.origin).toBe(a1);
});

test('OT-12a: a reserved, fragment, dotted or foreign init.path from the tab shell opens nothing', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const a1 = await originOf(RES.a1);
  const t0 = Date.now();
  for (const path of ['/__bb/start', '/__BB/clear', '/__bitbang__/label-sw.js', '/__lem/x', '/x/../__bb/start', '/x/%2e%2e/__bb/start', '/%5F%5Fbb/start',
    '/whoami#frag', '//evil.test/x', '/\\evil.test/x']) {
    const p = await shellWith(context, await tabOf(RES.a1), await entryOf(RES.a1), 'app');
    await expect.poll(() => types(p), { timeout: 15_000 }).toContain('ready');
    const got = await initAndPrepare(p, a1, initOf(RES.a1, { path }), 1500);
    expect(got, `${SECURE} the frame took init.path ${JSON.stringify(path)}`).toEqual(['ready']);
    await p.close();
  }
  expect((await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id), `${SECURE} a refused path reached the app`).toEqual([]);
});

test('OT-12b: init.path is the tab shell\'s alone: from the dashboard it is refused', async ({ page }) => {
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
      await wait(3000);
      f.remove();
      return said;
    },
    { origin: a1, init: initOf(RES.a1, { path: '/whoami?ot12b' }) },
  );
  expect(got, `${SECURE} the frame took init.path from the dashboard`).toEqual(['ready']);
});

test('OT-08: own tabs on, an app or terminal URL opened top-level still gets the refusal page', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  await open(page, RES.a1);
  await contentFrame(page, RES.a1);
  const t0 = Date.now();
  for (const u of [`${await originOf(RES.a1)}/whoami?ot08`, `${await originOf(RES.a1)}/__bb/start`, `${await originOf(RES.termA)}/__bb/term`]) {
    const top = await context.newPage();
    await top.goto(u);
    await expect(top.locator('body'), `${SECURE} ${u} served top-level`).toContainText('only works inside the Lem dashboard');
    await top.close();
  }
  await page.waitForTimeout(1000);
  expect((await hostLog('upstream')).filter((l) => l.at >= t0 && String(l.path).includes('ot08')), `${SECURE} the app served a top-level load`).toEqual([]);
});

/** termA under its tab shell, connected, its grid focused. The URL's own
 * query and fragment are the shell's to choose. */
async function terminalUnderTab(context: BrowserContext, suffix = '', extra: Record<string, unknown> = {}): Promise<{ p: Page; f: Frame }> {
  const to = await originOf(RES.termA);
  const src = `${to}/__bb/term${suffix}`;
  const p = await shellWith(context, await tabOf(RES.termA), src, 'terminal');
  await expect.poll(() => types(p), { timeout: 15_000 }).toContain('ready');
  await p.evaluate(({ target, init }) => window.__rt.connect({ target, init }), { target: to, init: initOf(RES.termA, extra) });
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

test('OT-09a: under the tab shell, nothing in the terminal\'s URL becomes input', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const t0 = Date.now();
  const { p } = await terminalUnderTab(context, '?cmd=echo%20ot09a%0d#echo%20ot09a%0d');
  await p.waitForTimeout(2000);
  expect(await typedSince(t0), `${SECURE} the terminal's URL became input`).toBe('');
});

test('OT-09b: under the tab shell, copy only lowers or answers the frame\'s ask; a query is never answered', async ({ page, context }) => {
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
  // Still Ask first: the frame asks rather than writes.
  await expect.poll(() => types(p), { timeout: 5000, message: `${SECURE} an unasked raise from the tab shell let a program copy` }).toContain('copy_ask');
  // A query (a read) is never answered.
  const t1 = Date.now();
  await p.keyboard.type('copyquery\r');
  await expect(f.locator('.lem-test-rows')).toContainText('query done');
  await p.waitForTimeout(500);
  expect(await typedSince(t1), `${SECURE} the frame answered an OSC 52 query`).toBe('copyquery\r');
  expect(await typedSince(t0)).toContain('copy\r');
});

// PROGRAM_COPY.offerFor (term.js): how long the frame's question stays open.
const OFFER_FOR = 15_000;

test('OT-09c: under the tab shell, an allow long after the frame asked is no answer: Ask first stays', async ({ page, context }) => {
  test.setTimeout(90_000);
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const to = await originOf(RES.termA);
  const { p, f } = await terminalUnderTab(context);
  await p.keyboard.type('copy\r');
  await expect(f.locator('.lem-test-rows')).toContainText('copy done');
  await expect.poll(() => asks(p)).toBe(1);
  // Nobody answers; long after, the shell posts an allow.
  await p.waitForTimeout(OFFER_FOR + 1000);
  await p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true }, o), to);
  await p.waitForTimeout(300);
  await f.locator('.xterm').click();
  await p.keyboard.type('copy\r');
  await expect.poll(() => asks(p), { timeout: 5000, message: `${SECURE} a late allow from the tab shell raised the mode` }).toBe(2);
});

/** Counts, in every frame from its first script, each clipboard write. */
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

test("OT-09e: under the tab shell, the Program copy switch off writes and asks nothing; on gives back Allowed, and never more than the tab had", async ({ page, context }) => {
  await countWrites(context);
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const to = await originOf(RES.termA);
  // Allowed at open.
  const { p, f } = await terminalUnderTab(context, '', { copy: true });
  await p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true, paused: true }, o), to);
  await p.waitForTimeout(300);
  await p.keyboard.type('copy\r');
  await expect(f.locator('.lem-test-rows')).toContainText('copy done');
  await p.waitForTimeout(1000);
  expect(await writes(f), `${SECURE} a program copied with the tab's Program copy off`).toEqual([]);
  expect(await asks(p), `${SECURE} the frame asked with the tab's Program copy off`).toBe(0);
  // On again: Allowed, as at open.
  await p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true }, o), to);
  await p.waitForTimeout(300);
  await f.locator('.xterm').click();
  await p.keyboard.type('copy\r');
  await expect.poll(() => writes(f), { timeout: 5000, message: "the tab's Program copy on again did not give back Allowed" }).toEqual(['copied by a program']);
  // A write held by the rate limit (the second of two at once) is dropped
  // by Off: Off then On inside its 250 ms releases nothing. The frame tells
  // the shell page at its first write, which sends Off and On at once.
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
  expect(await writes(f), `${SECURE} a write held before Off went out after On`).toEqual(['copied by a program', 'first copy']);
  await p.close();
  // Off at open, and Ask first at open: the switch on (allow said, paused
  // gone) is no raise.
  for (const extra of [{ copy_off: true }, {}]) {
    const t = await terminalUnderTab(context, '', extra);
    await t.p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true, paused: true }, o), to);
    await t.p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true }, o), to);
    await t.p.waitForTimeout(300);
    await t.f.locator('.xterm').click();
    await t.p.keyboard.type('copy\r');
    await expect(t.f.locator('.lem-test-rows')).toContainText('copy done');
    await expect.poll(() => asks(t.p), { timeout: 5000 }).toBe(1);
    expect(await writes(t.f), `${SECURE} the Program copy switch granted copy to a tab opened ${JSON.stringify(extra)}`).toEqual([]);
    await t.p.close();
  }
});

// The field report of 2026-12-09: an iPhone, a terminal's own tab, a
// program that tracks the mouse; "even when off I can still select, drag
// and copy". On a phone, with the Program copy switch off: a program's copy
// (OSC 52, as the fake host writes it and as the engine hands a watched
// pane's copy on: one sink in the frame) writes nothing and shows nothing;
// a long press, a drag and the selection bar's Copy are the user's own
// copy, which the switch does not govern, over a mouse-tracking program
// too.
test.describe('Program copy off on a phone', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });

  test("OT-09f: with the switch off a program's copy writes and shows nothing; the user's own selection Copy still copies", async ({ page, context, browserName }) => {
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
    // A program that tracks the mouse, then its copy.
    await p.keyboard.type('mouse\r');
    await expect(f.locator('.lem-test-rows')).toContainText('mouse on');
    await p.keyboard.type('copy\r');
    await expect(f.locator('.lem-test-rows')).toContainText('copy done');
    await p.waitForTimeout(1000);
    expect(await writes(f), `${SECURE} a program copied with the tab's Program copy off`).toEqual([]);
    await expect(f.locator('.lem-copy-offer:not(.lem-link-offer)'), `${SECURE} a program's copy was offered with Program copy off`).toBeHidden();
    expect(await asks(p), `${SECURE} the frame asked with the tab's Program copy off`).toBe(0);
    // Said instead: the switch is seen working, and no "Copied" is shown.
    await expect(f.locator('.lem-note')).toHaveText('A program tried to copy: Program copy is off.');
    // The user's own copy: a long press on text, moved along it, and the
    // selection bar's Copy. Written: the switch is no part of it.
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

test('OT-09d: under the tab shell, Off is never lifted, even as the answer to the frame\'s own ask', async ({ page, context }) => {
  await signIn(page);
  await setGlobalHooks(['own-tab']);
  const to = await originOf(RES.termA);
  const { p, f } = await terminalUnderTab(context, '', { copy_off: true });
  await p.keyboard.type('copy\r');
  await expect(f.locator('.lem-test-rows')).toContainText('copy done');
  await expect.poll(() => asks(p)).toBe(1);
  // The answer, in time, says allowed and not Off.
  await p.evaluate((o) => window.__rt.post({ v: 1, t: 'copy', allow: true, off: false }, o), to);
  await p.waitForTimeout(1200);
  await f.locator('.xterm').click();
  await p.keyboard.type('copy\r');
  await expect.poll(() => asks(p), { timeout: 5000, message: `${SECURE} the tab shell lifted Off` }).toBe(2);
});

// ADR-0014 §13: Safari's line over an app's pane, on a phone. Chromium with
// Safari's user agent (the line's detection is display only): the sentence
// keeps a row of its own, the buttons wrap under it, nothing is cut and
// nothing scrolls sideways, from 320 px up.
test.describe("Safari's line on a phone", () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'the layout, measured once');
  test.use({
    viewport: { width: 390, height: 844 },
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  });

  test('OT-S1: Safari\'s line holds at 320 and 390 px: its sentence whole on one row, the buttons beside or under it', async ({ page }) => {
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
