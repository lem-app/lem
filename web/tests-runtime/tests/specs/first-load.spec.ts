// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// On a first visit the start page loads before any worker exists, so only the worker's claim
// makes it controlled.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, HOST_API, RES, cpState, drawn, open, originOf, resourceFrame, setGlobalHooks, signIn, since, tab, workspace } from '../lib/rt.ts';
import { coloursIn } from '../lib/screen.ts';

async function relayOnly(page: Page): Promise<void> {
  await page.route(`${D}/v1/connections`, async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const body = JSON.parse(req.postData() ?? '{}') as Record<string, unknown>;
    await route.continue({ postData: JSON.stringify({ ...body, transport: 'relay' }) });
  });
}

async function appShown(page: Page): Promise<string> {
  const conn = await resourceFrame(page, RES.a1);
  const kid = conn.childFrames()[0];
  if (!kid) return '';
  return kid.evaluate(() => document.getElementById('app')?.textContent ?? '').catch(() => '');
}

const hint = (page: Page) => workspace(page).getByTestId('still-loading');

test.afterEach(async () => {
  await setGlobalHooks([]);
  await fetch(`${HOST_API}/app`);
});

// The pane's hint waits this long after open (StillLoading.tsx), plus a margin.
const PAST_HINT_MS = 8_000 + 1_000;

test('a first visit whose worker claims late, to an app with an image that never finishes: the app shows, and no hint over it', async ({ page }) => {
  test.setTimeout(60_000);
  await setGlobalHooks(['sw-late-claim']);
  await fetch(`${HOST_API}/app?never-image=1`);
  await relayOnly(page);
  await signIn(page);
  await open(page, RES.a1);
  const opened = Date.now();
  await expect(tab(page, RES.a1)).toHaveAttribute('data-path', 'relay');
  // sw-late-claim claims 5 s after the session opened.
  expect(await appShown(page), 'precondition: no app before the claim').toBe('');
  await expect.poll(() => appShown(page), { timeout: 20_000, message: 'the app, once the late claim lands' }).toBe(RES.a1.id);
  // A claim within 3 s of open is not late enough to prove anything: fail rather than pass.
  const took = Date.now() - opened;
  expect(took, `precondition: the claim came ${took} ms after open, not past the old 3 s give-up`).toBeGreaterThan(3_000);
  // The image never finishes, so the document never fires load.
  const kid = (await resourceFrame(page, RES.a1)).childFrames()[0];
  expect(await kid?.evaluate(() => (document.getElementById('never') as HTMLImageElement | null)?.complete), 'precondition: the image is still loading').toBe(false);
  const left = opened + PAST_HINT_MS - Date.now();
  if (left > 0) await page.waitForTimeout(left);
  await expect(hint(page), 'no hint over an app whose document has committed').toBeHidden();
  await expect(tab(page, RES.a1)).toHaveAttribute('data-status', 'open');
});

/** The colours of the app's pane below its words and the test app's few lines, which paint no background. */
async function paneColours(page: Page): Promise<string[]> {
  const box = await workspace(page).getByTestId(`slot-${RES.a1.id}`).boundingBox();
  if (box === null || box.width <= 16) return [];
  const part = { x: 8, y: box.height / 2, width: box.width - 16, height: box.height / 4 };
  return (await coloursIn(page, box, { part })).part ?? [];
}

// Polled: the shield against a press meant for the page before tints the pane until it lifts.
const looks = (page: Page, message: string, colour: string) =>
  expect.poll(() => paneColours(page), { message }).toEqual([colour]);

for (const colorScheme of ['light', 'dark'] as const)
  test(`an app still to come, ${colorScheme}: the pane says so on the page's own background, and the app gets a browser's white`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await setGlobalHooks(['sw-late-claim']);
    await signIn(page);
    await open(page, RES.a1);
    const loading = workspace(page).getByRole('status').filter({ hasText: `Loading ${RES.a1.label}…` });
    await expect(loading).toBeVisible();
    await looks(page, 'before the app', '#fcfbf7');
    expect(await appShown(page), 'the app came before its pane was looked at').toBe('');
    await expect.poll(() => appShown(page), { timeout: 20_000 }).toBe(RES.a1.id);
    await expect(loading).toBeHidden();
    await looks(page, 'the app', '#ffffff');
  });

test("the browser's error page in place of a frame: never seen, and the app comes by itself once the frame can load", async ({ page, browserName }) => {
  await page.clock.install();
  await signIn(page);
  const start = `${await originOf(RES.a1)}/__bb/start`;
  // Painted here: the error page of a headless Chromium is empty.
  let asked = 0;
  await page.route(start, (r) => {
    asked++;
    return r.fulfill({ contentType: 'text/html', body: '<body style="background: red">' });
  });
  await open(page, RES.a1, { expectOpen: false });
  await (await resourceFrame(page, RES.a1)).waitForLoadState();
  await drawn(page);
  await expect(workspace(page).getByText(`Connecting to ${RES.a1.label}`)).toBeVisible();
  await looks(page, 'a frame that did not load', '#fcfbf7');
  if (browserName === 'chromium') {
    await page.clock.fastForward(3_000);
    await expect.poll(() => asked, { timeout: 5_000, message: 'loaded again long before a load has used its 15 s' }).toBeGreaterThan(1);
  }
  await page.clock.fastForward(30_000);
  await expect(workspace(page).getByText('the frame did not load')).toBeVisible();
  await page.unroute(start);
  await expect.poll(() => appShown(page), { timeout: 20_000 }).toBe(RES.a1.id);
});

test("a refresh: a pane that is still being checked has the page's own background", async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  await expect.poll(() => appShown(page), { timeout: 20_000 }).toBe(RES.a1.id);
  let go = () => {};
  const held = new Promise<void>((r) => (go = r));
  await page.route(/\/v1\/machines/, async (route) => {
    await held;
    await route.continue();
  });
  await page.reload();
  const checking = workspace(page).getByText('Checking this tab…');
  await expect(checking).toBeVisible();
  await looks(page, 'while checking', '#fcfbf7');
  await expect(checking).toBeVisible();
  go();
  await expect.poll(() => appShown(page), { timeout: 20_000 }).toBe(RES.a1.id);
});

test("an app on the screen before its document is parsed has a browser's white at once", async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', "Playwright's WebKit reports no paint: the white comes once the document is parsed");
  await fetch(`${HOST_API}/app?slow-script=1`);
  await signIn(page);
  await open(page, RES.a1);
  await expect.poll(() => appShown(page), { timeout: 20_000 }).toBe(RES.a1.id);
  await looks(page, 'the app', '#ffffff');
  const kid = (await resourceFrame(page, RES.a1)).childFrames()[0];
  expect(await kid?.evaluate(() => document.readyState), 'precondition: the script still blocks').toBe('loading');
});

test('a label worker that does not come up: the pane says so at once, and Reload loads the frame again', async ({ page }) => {
  await setGlobalHooks(['sw-missing']);
  await signIn(page);
  await open(page, RES.a1);
  await expect(hint(page), 'a worker that did not come up is said').toBeVisible({ timeout: 4_000 });
  const before = (await cpState()).connections.filter((c) => c.resource === RES.a1.id).length;
  const old = await resourceFrame(page, RES.a1);
  await old.evaluate(() => {
    (window as unknown as { __fl02: number }).__fl02 = 1;
  });
  await setGlobalHooks([]);
  // Reload takes a press only 500 ms after the hint appeared (ARM_MS).
  await page.waitForTimeout(600);
  await hint(page).getByRole('button', { name: 'Reload' }).click();
  await expect.poll(() => appShown(page), { timeout: 30_000 }).toBe(RES.a1.id);
  await expect(hint(page)).toBeHidden();
  const after = (await cpState()).connections.filter((c) => c.resource === RES.a1.id).length;
  expect(after).toBe(before + 1);
  const conn = await resourceFrame(page, RES.a1);
  expect(await conn.evaluate(() => (window as unknown as { __fl02?: number }).__fl02 ?? null)).toBeNull();
});

test("a worker WebKit cannot start: the app shows once WebKit gives up on it, though Reload was pressed twice meanwhile", async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', "WebKit's 60 s limit and its queue");
  test.setTimeout(150_000);
  await setGlobalHooks(['sw-hang']);
  await signIn(page);
  await open(page, RES.a1);
  const opened = Date.now();
  // Past the time the first frame's registration counts as late, and again.
  for (const at of [20_000, 40_000]) {
    await page.waitForTimeout(opened + at - Date.now());
    expect(await appShown(page), 'precondition: no worker yet').toBe('');
    await hint(page).getByRole('button', { name: 'Reload' }).click();
  }
  await expect.poll(() => appShown(page), { timeout: 60_000 }).toBe(RES.a1.id);
});

test("a content word forged from the app's realm only shows or hides the hint: no reload, no reconnect, no permit", { tag: '@security' }, async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  await expect.poll(() => appShown(page), { timeout: 20_000 }).toBe(RES.a1.id);
  const conn = await resourceFrame(page, RES.a1);
  await conn.evaluate(() => {
    (window as unknown as { __fl03: number }).__fl03 = 1;
  });
  const before = (await cpState()).connections.length;
  // App script shares the connection frame's realm, so it can post as that frame.
  await conn.evaluate((d) => {
    for (let i = 0; i < 40; i++) {
      for (const s of ['loaded', 'loading', 'failed']) window.parent.postMessage({ v: 1, t: 'content', s }, d);
    }
  }, D);
  // Checked before the hint: a dashboard that acted on it would leave open, hint and all.
  await page.waitForTimeout(3_000);
  const marker = await conn.evaluate(() => (window as unknown as { __fl03?: number }).__fl03 ?? null).catch(() => null);
  expect(marker, 'the frame was not reloaded').toBe(1);
  expect((await cpState()).connections.length, 'no permit was asked for').toBe(before);
  await expect(tab(page, RES.a1), 'still the same connection').toHaveAttribute('data-status', 'open');
  expect(await appShown(page)).toBe(RES.a1.id);
  await expect(hint(page), 'the forged failed shows the hint').toBeVisible();
  await conn.evaluate((d) => window.parent.postMessage({ v: 1, t: 'content', s: 'loaded' }, d), D);
  await expect(hint(page)).toBeHidden();
});

test("a terminal's frame has no content word: one posted from it shows nothing", { tag: '@security' }, async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  const conn = await resourceFrame(page, RES.termA);
  await conn.evaluate((d) => window.parent.postMessage({ v: 1, t: 'content', s: 'failed' }, d), D);
  await page.waitForTimeout(1_000);
  await expect(hint(page), "a hint over a terminal, from its frame's content word").toHaveCount(0);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
});

for (const when of ['the hello is answered', 'the session is opening', 'the app asks for its page']) test(`a channel the browser takes back to connecting once ${when}: the pane asks for another, and the app shows`, async ({ page, context }) => {
  // Chromium does this at times, and for good: messages still come in, and nothing can be sent.
  await context.addInitScript((when) => {
    if (location.pathname !== '/__bb/start') return;
    const proto = RTCDataChannel.prototype;
    const send = proto.send as (this: RTCDataChannel, data: string) => void;
    const real = Object.getOwnPropertyDescriptor(proto, 'readyState')?.get;
    let first: RTCDataChannel | null = null;
    let lost: RTCDataChannel | null = null;
    proto.send = function (this: RTCDataChannel, data: string) {
      if (this === lost) throw new DOMException("RTCDataChannel.readyState is not 'open'", 'InvalidStateError');
      send.call(this, data);
      first ??= this;
      if (when === 'the hello is answered') lost = first;
    } as typeof proto.send;
    Object.defineProperty(proto, 'readyState', {
      configurable: true,
      get(this: RTCDataChannel) {
        return this === lost ? 'connecting' : (real?.call(this) as RTCDataChannelState);
      },
    });
    if (when === 'the session is opening') {
      const getStats = RTCPeerConnection.prototype.getStats;
      RTCPeerConnection.prototype.getStats = function (...a) {
        lost = first;
        return getStats.apply(this, a);
      };
      // The way it took is then asked of getStats on every engine.
      if ('RTCIceTransport' in window) Object.defineProperty(RTCIceTransport.prototype, 'getSelectedCandidatePair', { value: () => null });
    }
    // Before the start page's own listener.
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (when === 'the app asks for its page' && (e.data as { type?: string } | null)?.type === 'proxy_request') lost = first;
    });
  }, when);
  await signIn(page);
  const t0 = Date.now();
  await open(page, RES.a1);
  await expect.poll(() => appShown(page), { timeout: 8_000, message: 'the app, over a channel that can send' }).toBe(RES.a1.id);
  await expect(tab(page, RES.a1)).toHaveAttribute('data-status', 'open');
  const asked = since((await cpState()).connections, t0).filter((c) => c.resource === RES.a1.id);
  expect(asked, 'one connection for the channel that was lost, and one more').toHaveLength(2);
});
