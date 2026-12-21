// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An app's page opened outside its frame: a link into a new window, a pasted address. The control
// plane is told the page only by a browser that holds no worker for the app yet, in the one request
// no page code runs before; and the page still opens, after the user's click.

import { expect, test, type Frame, type Page } from '@playwright/test';
import { RES, cpSaw, hostLog, needle, originOf, setGlobalHooks, signIn } from '../lib/rt.ts';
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

test('an app address pasted into a browser that has the app’s worker never reaches the host, and opens the page after a click', async ({ page, context }) => {
  await signIn(page);
  await live(await shellAt(context, RES.a1));
  const t0 = Date.now();
  const p = await context.newPage();
  await paste(p, `${await originOf(RES.a1)}${PAGE}${HASH}`);
  await opensAfterTheClick(p, t0);
  expect(await cpSaw(t0, NEEDLES), 'the page reached the control plane').toEqual([]);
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
    await expect.poll(() => paths(t0), { timeout: 20_000 }).toContain(PAGE);
    await expect.poll(() => c.evaluate(() => location.pathname + location.search).catch(() => null)).toBe(PAGE);
    expect(windows, 'a window was opened').toEqual([]);
    expect(await cpSaw(t0, NEEDLES), 'the page reached the control plane').toEqual([]);
  });
}

test('a target that names a frame of the app still loads into that frame', async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  const c = await content(p);
  const before = c.url();
  const t0 = Date.now();
  await c.evaluate((to) => {
    const box = document.createElement('div');
    document.body.prepend(box);
    // The second is an origin of its own, whose window does not say its name.
    box.innerHTML = `<iframe name=pane></iframe><iframe sandbox name=sealed src="/landed"></iframe>
      <a id=one target=pane href="${to}&one">one</a> <a id=two target=sealed href="${to}&two">two</a>`;
  }, PAGE);
  await expect.poll(() => paths(t0)).toContain('/landed');
  await c.locator('#one').click();
  await c.locator('#two').click();
  await expect.poll(() => paths(t0), { timeout: 20_000 }).toEqual(expect.arrayContaining([`${PAGE}&one`, `${PAGE}&two`]));
  expect(c.url(), 'the app’s own page went').toBe(before);
});
