// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An app's own tab keeps the page its app is on in its address's fragment (#at=), and a reload in
// the same tab opens that page again without asking. Any other #at asks first. Only / ever reaches
// the host.

import { expect, test, type Frame, type Page } from '@playwright/test';
import { RES, cpSaw, hostLog, needle, open, originOf, setGlobalHooks, signIn, type Res } from '../lib/rt.ts';
import { gotoTab, live, shellAt, tabOf, tabRt as rt } from '../lib/tab-shell.ts';
import { seedPins } from '../lib/pins.ts';

// The dashboard opens the owner's tab, and connects an app's pane, only for a machine this
// browser linked: the context holds the pins the link would have stored.
test.beforeEach(async ({ context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
  await seedPins(context);
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

// Tokens no other request carries, new for each test, so what the control plane was told can be
// searched for them.
let PAGE = '';
let HASH = '';
let NEEDLES: string[] = [];
let RAW = '';
test.beforeEach(() => {
  NEEDLES = [needle(), needle(), needle()];
  PAGE = `/setup-${NEEDLES[0]}?token=${NEEDLES[1]}`;
  HASH = `#step-${NEEDLES[2]}`;
  RAW = encodeURIComponent(PAGE + HASH);
});

async function appContent(p: Page, r: Res): Promise<Frame> {
  const origin = await originOf(r);
  const content = () => p.frames().find((f) => f.url().startsWith(origin) && !f.url().includes('/__bb/'));
  await expect.poll(() => content() !== undefined, { timeout: 20_000 }).toBe(true);
  const f = content();
  if (f === undefined) throw new Error('no content frame');
  await expect(f.locator('#app')).toHaveText(r.id);
  return f;
}

// The content frame goes to a page; the navigation may end the evaluation that starts it.
const goTo = (f: Frame, to: string) => f.evaluate((u) => location.assign(u), to).catch(() => undefined);
// null while a navigation replaces the document: polled again.
const where = (f: Frame) => f.evaluate(() => location.pathname + location.search + location.hash).catch(() => null);
const paths = async (since: number) => (await hostLog('upstream')).filter((l) => l.at >= since && l.app === RES.a1.id).map((l) => l.path);

test('the app’s page follows into #at without a new entry, and a reload in the same tab opens it again without asking; the host never learns it', async ({ page, context }) => {
  const t0 = Date.now();
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  const tab = await tabOf(RES.a1);
  let c = await appContent(p, RES.a1);
  await goTo(c, PAGE + HASH);
  await expect.poll(() => where(c)).toBe(PAGE + HASH);
  await expect.poll(() => p.url(), { timeout: 10_000 }).toBe(`${tab}/#at=${RAW}`);
  // An in-page change of the app's own: the fragment follows, and the shell adds no entry of its own.
  const before = await p.evaluate(() => history.length);
  await c.evaluate((h) => history.replaceState(null, '', `${location.pathname}${location.search}${h}b`), HASH);
  await expect.poll(() => p.url(), { timeout: 10_000 }).toBe(`${tab}/#at=${encodeURIComponent(`${PAGE}${HASH}b`)}`);
  expect(await p.evaluate(() => history.length), 'the shell made a history entry').toBe(before);
  await c.evaluate((h) => history.replaceState(null, '', `${location.pathname}${location.search}${h}`), HASH);
  await expect.poll(() => p.url(), { timeout: 10_000 }).toBe(`${tab}/#at=${RAW}`);

  const t1 = Date.now();
  await p.reload();
  await live(p);
  await expect(p.getByTestId('tab-interstitial')).toHaveCount(0);
  c = await appContent(p, RES.a1);
  await expect.poll(() => where(c), { timeout: 20_000 }).toBe(PAGE + HASH);
  await expect.poll(() => paths(t1), { timeout: 20_000 }).toContain(PAGE);
  // Back to the front page: the fragment goes.
  await goTo(c, '/');
  await expect.poll(() => p.url(), { timeout: 10_000 }).toBe(`${tab}/`);
  expect(await cpSaw(t0, NEEDLES), 'the page reached the control plane').toEqual([]);
});

test('an #at this tab did not write asks with the whole address, and the app is asked for nothing before the click', async ({ page, context }) => {
  await signIn(page);
  const first = await shellAt(context, RES.a1);
  await live(first);
  const tab = await tabOf(RES.a1);
  const t0 = Date.now();
  // Another tab: its own sessionStorage.
  const p = await context.newPage();
  await gotoTab(p, `${tab}/#at=${RAW}`);
  await expect(p.getByTestId('tab-interstitial')).toBeVisible({ timeout: 30_000 });
  await expect(p.getByTestId('tab-path')).toHaveText(PAGE + HASH);
  expect(p.url(), 'the address kept the link').toBe(`${tab}/`);
  expect(await paths(t0), 'the app was asked for the page before the click').not.toContain(PAGE);
  const go = p.locator('[data-arm="tab-open"]');
  await expect(go).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
  await go.click();
  await live(p);
  await expect.poll(() => paths(t0), { timeout: 20_000 }).toContain(PAGE);
  expect(await cpSaw(t0, NEEDLES), 'the page reached the control plane').toEqual([]);
});

test('#at with any other member is wiped whole: the front page, no question', async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  const tab = await tabOf(RES.a1);
  const c = await appContent(p, RES.a1);
  await goTo(c, PAGE + HASH);
  await expect.poll(() => p.url(), { timeout: 10_000 }).toBe(`${tab}/#at=${RAW}`);
  // This tab's own value, with a member of the landing's beside it, in a new load of this tab (a
  // change of the fragment alone loads nothing).
  const t0 = Date.now();
  await p.goto('about:blank');
  await gotoTab(p, `${tab}/#at=${RAW}&c=${'B'.repeat(42)}A`);
  await live(p);
  await expect(p.getByTestId('tab-interstitial')).toHaveCount(0);
  expect(new URL(p.url()).hash).toBe('');
  const again = await appContent(p, RES.a1);
  await expect.poll(() => where(again)).toBe('/');
  expect(await paths(t0)).not.toContain(PAGE);
});

test('an app in a pane of the dashboard never tells the dashboard where it is', async ({ page }) => {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const seen: unknown[] = [];
    (window as unknown as { __rtAt: unknown[] }).__rtAt = seen;
    window.addEventListener('message', (e) => {
      if ((e.data as { t?: unknown } | null)?.t === 'at') seen.push(e.data);
    }, true);
  });
  await signIn(page);
  await open(page, RES.a1);
  const origin = await originOf(RES.a1);
  const conn = page.frames().find((f) => f.url() === `${origin}/__bb/start`);
  if (conn === undefined) throw new Error('no app frame');
  await expect.poll(() => conn.childFrames().length, { timeout: 20_000 }).toBeGreaterThan(0);
  const c = conn.childFrames()[0];
  if (c === undefined) throw new Error('no content frame');
  await expect(c.locator('#app')).toHaveText(RES.a1.id);
  await goTo(c, PAGE + HASH);
  await expect.poll(() => where(c)).toBe(PAGE + HASH);
  await c.evaluate(() => history.pushState(null, '', '/pushed'));
  // A tab's frame says where it is at once on a load, and within its 1 s poll for a pushState.
  await page.waitForTimeout(2500); // wait-ok: no event marks a message that was never sent; this outlasts the frame's poll
  expect(await page.evaluate(() => (window as unknown as { __rtAt: unknown[] }).__rtAt)).toEqual([]);
});

const LONG_AT = `/setup/workspaces/acme-production-cluster/dashboards/latency-by-region?token=${'k9'.repeat(40)}&from=now-6h&to=now&refresh=30s#panel-${'z'.repeat(60)}`;

// The question's address is read whole on a phone: wrapped, never scrolled sideways or cut.
async function pathWhole(p: Page): Promise<void> {
  const m = await p.getByTestId('tab-path').evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, right: el.getBoundingClientRect().right, vw: document.documentElement.clientWidth }));
  expect(m.sw, 'the address scrolls sideways').toBeLessThanOrEqual(m.cw);
  expect(m.right, 'the address runs off the screen').toBeLessThanOrEqual(m.vw);
}

test('on a phone the question shows a long address whole, wrapped, with no sideways scroll', async ({ page, context }) => {
  await signIn(page);
  const first = await shellAt(context, RES.a1);
  await live(first);
  const tab = await tabOf(RES.a1);
  const p = await context.newPage();
  await p.setViewportSize({ width: 320, height: 640 });
  await gotoTab(p, `${tab}/#at=${encodeURIComponent(LONG_AT)}`);
  await expect(p.getByTestId('tab-path')).toHaveText(LONG_AT, { timeout: 30_000 });
  await pathWhole(p);
});

// Screenshots for design review: RT_SCREENS=1 (scripts/preview.sh own-tab-shell-at).
for (const [name, address] of [
  ['long', LONG_AT],
  ['short', '/setup?token=abc'],
] as const) {
  for (const w of [320, 1280]) {
    test(`the question for a ${name} address at ${w} px, for the picture`, async ({ page, context }) => {
      test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
      await signIn(page);
      const first = await shellAt(context, RES.a1);
      await live(first);
      const tab = await tabOf(RES.a1);
      const p = await context.newPage();
      await p.setViewportSize({ width: w, height: w < 600 ? 640 : 800 });
      await gotoTab(p, `${tab}/#at=${encodeURIComponent(address)}`);
      await expect(p.getByTestId('tab-path')).toHaveText(address, { timeout: 30_000 });
      await p.getByTestId('tab-path').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(p.locator('[data-arm="tab-open"]')).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
      await pathWhole(p);
      await p.screenshot({ path: `./results/screens/preview/tab-question-${w}-${name}-address.png` });
    });
  }
}

test('the question for an address too long for its box arms Open only once its end has been scrolled into view', async ({ page, context }) => {
  await signIn(page);
  const first = await shellAt(context, RES.a1);
  await live(first);
  const tab = await tabOf(RES.a1);
  const t0 = Date.now();
  const target = `/${'a'.repeat(1900)}?delete=1`;
  const p = await context.newPage();
  await p.setViewportSize({ width: 320, height: 640 });
  await gotoTab(p, `${tab}/#at=${encodeURIComponent(target)}`);
  const box = p.getByTestId('tab-path');
  await expect(box).toHaveText(target, { timeout: 30_000 });
  await expect(box).toHaveAttribute('data-seen', 'start');
  const go = p.locator('[data-arm="tab-open"]');
  // The front page asks nothing of the app: it arms as ever.
  await expect(p.locator('[data-arm="tab-front"]')).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
  await p.waitForTimeout(1000); // wait-ok: past the arming wait the front page already had
  await expect(go).toHaveAttribute('aria-disabled', 'true');
  // force: Playwright waits out aria-disabled; the click must land while it is.
  await go.click({ force: true });
  await expect(p.getByTestId('tab-interstitial')).toBeVisible();
  await box.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(box).toHaveAttribute('data-seen', 'end');
  await expect(go).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
  await go.click();
  await live(p);
  await expect.poll(() => paths(t0), { timeout: 20_000 }).toContain(target);
});

test('a tab that left the shell and came back by a fresh navigation is asked, though it wrote that #at', async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await live(p);
  const tab = await tabOf(RES.a1);
  const c = await appContent(p, RES.a1);
  await goTo(c, PAGE + HASH);
  await expect.poll(() => p.url(), { timeout: 10_000 }).toBe(`${tab}/#at=${RAW}`);
  const t0 = Date.now();
  // Away, in the same tab, and back by an address that names the page.
  await p.goto('about:blank');
  await gotoTab(p, `${tab}/#at=${RAW}`);
  await expect(p.getByTestId('tab-interstitial')).toBeVisible({ timeout: 30_000 });
  await expect(p.getByTestId('tab-path')).toHaveText(PAGE + HASH);
  expect(await paths(t0), 'the app was asked for the page before the click').not.toContain(PAGE);
});
