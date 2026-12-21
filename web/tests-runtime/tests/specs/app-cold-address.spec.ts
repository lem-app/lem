// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An app's page opened outside its frame: a link into a new window, a pasted address. The control
// plane is told the page only by a browser that finds no worker for the app at top level, in the one
// request no page code runs before; and the page still opens, after the user's click.

import { expect, test, type Frame, type Page } from '@playwright/test';
import { RES, contentFrame, cpSaw, hostLog, needle, open, originOf, setGlobalHooks, signIn } from '../lib/rt.ts';
import { confirm, live, shellAt, tabOf, tabRt as rt } from '../lib/tab-shell.ts';
import { seedPins } from '../lib/pins.ts';

let NEEDLES: string[] = [];
let PAGE = '';
let HASH = '';
test.beforeEach(async ({ context }) => {
  NEEDLES = [needle(), needle(), needle()];
  PAGE = `/cold-${NEEDLES[0]}?token=${NEEDLES[1]}`;
  HASH = `#step-${NEEDLES[2]}`;
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
  await seedPins(context);
});
test.afterEach(async () => {
  await setGlobalHooks([]);
});

const paths = async (since: number) => (await hostLog('upstream')).filter((l) => l.at >= since && l.app === RES.a1.id).map((l) => String(l.path));

// The page goes on by itself, which may end the wait of the navigation that opened it.
const paste = (p: Page, url: string) => p.goto(url, { waitUntil: 'commit' }).catch(() => undefined);

async function opensAfterTheClick(p: Page, t0: number): Promise<void> {
  await expect(p.getByTestId('tab-interstitial')).toBeVisible({ timeout: 45_000 });
  await expect(p.getByTestId('tab-path')).toHaveText(PAGE + HASH);
  expect(p.url(), 'the address kept the page').toBe(`${await tabOf(RES.a1)}/`);
  expect(await paths(t0), 'the app was asked for the page before the click').not.toContain(PAGE);
  const go = p.locator('[data-arm="tab-open"]');
  await expect(go).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
  await go.click();
  await live(p);
  await expect.poll(() => paths(t0), { timeout: 20_000 }).toContain(PAGE);
}

test('an app address pasted into a browser that never opened the app reaches the host in that one request line, and opens the page after a click', async ({ page, context }) => {
  await signIn(page);
  const a1 = await originOf(RES.a1);
  const t0 = Date.now();
  const p = await context.newPage();
  await paste(p, `${a1}${PAGE}${HASH}`);
  await confirm(p);
  await opensAfterTheClick(p, t0);
  expect(await cpSaw(t0, NEEDLES), 'more than the navigation itself told the control plane the page').toEqual([`request: GET ${a1}${PAGE} referer=`]);
});

test('an app address pasted into a browser that has the app’s worker opens the page after a click, and reaches the host only in WebKit', async ({ page, context, browserName }) => {
  await signIn(page);
  const shell = await shellAt(context, RES.a1);
  await live(shell);
  const c = await content(shell);
  await expect.poll(() => c.evaluate(() => navigator.serviceWorker.controller?.state).catch(() => null), { timeout: 20_000 }).toBe('activated');
  const t0 = Date.now();
  const p = await context.newPage();
  await paste(p, `${await originOf(RES.a1)}${PAGE}${HASH}`);
  // WebKit keeps a worker for the one top-level origin it was registered under, the tab's or the
  // dashboard's, so a page of the app's own at top level finds none.
  const told = browserName === 'webkit' ? [`request: GET ${await originOf(RES.a1)}${PAGE} referer=`] : [];
  // First: an address that got out is the failure to report, whatever the page then shows.
  await expect.poll(() => p.evaluate(() => document.readyState).catch(() => '')).toBe('complete');
  expect(await cpSaw(t0, NEEDLES), 'the page reached the control plane').toEqual(told);
  await opensAfterTheClick(p, t0);
  expect(await cpSaw(t0, NEEDLES), 'the page reached the control plane after the click').toEqual(told);
});

async function content(p: Page): Promise<Frame> {
  const origin = await originOf(RES.a1);
  const find = () => p.frames().find((f) => f.url().startsWith(origin) && !f.url().includes('/__bb/'));
  await expect.poll(() => find() !== undefined, { timeout: 20_000 }).toBe(true);
  const f = find();
  if (f === undefined) throw new Error('no content frame');
  await expect(f.locator('#app')).toHaveText(RES.a1.id);
  return f;
}

// Each way an app's page asks for a new window: the page opens in the app's own frame, and no
// window is made whose request would name it. __PAGE__ is the page.
const WAYS: [string, string, 'middle' | 'left'][] = [
  ['a middle-click', '<a id=go href="__PAGE__">go</a>', 'middle'],
  ['target=_blank', '<a id=go target=_blank href="__PAGE__">go</a>', 'left'],
  ['a target that names no frame', '<a id=go target=report href="__PAGE__">go</a>', 'left'],
  ['a base target', '<base target=_blank><a id=go href="__PAGE__">go</a>', 'left'],
  ['a middle-click in a shadow root', '<div id=host></div>', 'middle'],
  ['an SVG link', '<svg width=80 height=40><a id=go target=_blank href="__PAGE__"><rect width=80 height=40 /></a></svg>', 'left'],
  ['a form with target=_blank', '<form target=_blank action="__PAGE__" method=post><button id=go>go</button></form>', 'left'],
  ['a button with formtarget', '<form action="__PAGE__" method=post><button id=go formtarget=report>go</button></form>', 'left'],
  ['window.open with a name', `<button id=go onclick="window.open('__PAGE__', 'report')">go</button>`, 'left'],
];
for (const [name, html, button] of WAYS) {
  test(`${name} in an app opens the page in its frame and no window`, async ({ page, context }) => {
    await signIn(page);
    const p = await shellAt(context, RES.a1);
    await live(p);
    const c = await content(p);
    const t0 = Date.now();
    const windows: string[] = [];
    context.on('page', (w) => windows.push(w.url()));
    await c.evaluate(
      ([html, to]) => {
        const box = document.createElement('div');
        document.body.prepend(box);
        box.innerHTML = html.replace('__PAGE__', to);
        const host = box.querySelector('#host');
        if (host !== null) host.attachShadow({ mode: 'open' }).innerHTML = `<a id=go href="${to}">go</a>`;
      },
      [html, PAGE] as const,
    );
    await c.locator('#go').click({ button, noWaitAfter: true });
    // Where the page went, by either way out: the app, or a window whose request names it.
    await expect.poll(async () => (await paths(t0)).includes(PAGE) || (await cpSaw(t0, NEEDLES)).length > 0, { timeout: 20_000 }).toBe(true);
    expect(await cpSaw(t0, NEEDLES), 'the page reached the control plane').toEqual([]);
    await expect.poll(() => c.evaluate(() => location.pathname + location.search).catch(() => null)).toBe(PAGE);
    expect(windows, 'a window was opened').toEqual([]);
  });
}

test('a target that names a frame of the app still loads into that frame', async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  const c = await content(p);
  const before = c.url();
  await c.evaluate(() => {
    const box = document.createElement('div');
    document.body.prepend(box);
    // The second is an origin of its own, whose window does not say its name.
    box.innerHTML = `<iframe name=pane></iframe><iframe sandbox name=sealed srcdoc="sealed"></iframe>
      <a id=one target=pane href="/landed?one">one</a> <a id=two target=sealed href="/landed?two">two</a>`;
  });
  await expect.poll(() => c.childFrames().map((f) => f.url())).toEqual(['about:blank', 'about:srcdoc']);
  await c.locator('#one').click();
  // No worker serves a sandboxed frame, so what counts is that the frame is what asked.
  const asked = p.waitForEvent('request', { predicate: (r) => r.url().endsWith('/landed?two'), timeout: 20_000 });
  await c.locator('#two').click();
  await expect.poll(() => c.childFrames()[0]?.url() ?? '', { timeout: 20_000 }).toMatch(/\?one$/);
  expect((await asked).frame() === c.childFrames()[1], 'another frame went').toBe(true);
  expect(c.url(), 'the app’s own page went').toBe(before);
});

// The page that hands on runs a script of the app's own origin. An app that held its window could
// give it another; the opener policy of Lem's own pages is what leaves the app no such hold.
test('an app that opens such a window past the shim gets no hold on it', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  const c = await contentFrame(page, RES.a1);
  await c.evaluate((to) => {
    // An empty frame's own window.open, which the shim never saw.
    const raw = document.createElement('iframe');
    const b = document.createElement('button');
    b.id = 'past';
    b.textContent = 'past';
    document.body.prepend(raw, b);
    b.onclick = () => {
      (globalThis as unknown as { held: boolean }).held = raw.contentWindow!.open(to, '_blank') !== null;
    };
  }, PAGE);
  const opened = context.waitForEvent('page');
  await c.locator('#past').click();
  await (await opened).waitForURL(/^https:\/\/t/, { timeout: 45_000 });
  expect(await c.evaluate(() => (globalThis as unknown as { held?: boolean }).held), 'the app holds the window').toBe(false);
});
