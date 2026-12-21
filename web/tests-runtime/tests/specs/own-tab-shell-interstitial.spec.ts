// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, test } from '@playwright/test';
import { RES, U1, U2, hostLog, originOf, setGlobalHooks, signIn } from '../lib/rt.ts';
import { ACCOUNT_FLOOR, guestOf, hostOf, live, measureBar, refusalOver, shellAt, tabRt as rt, watchRequests } from '../lib/tab-shell.ts';
import { seedPins } from '../lib/pins.ts';

// The dashboard opens the owner's tab only for a machine this browser linked: the context holds
// the pins the link would have stored.
test.beforeEach(async ({ context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
  await seedPins(context);
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

test('a link to an app path waits for an armed click; nothing reaches the app before it', async ({ page, context }) => {
  const reqs = watchRequests(context);
  // The arm is a 1.5 s wait, and on a loaded machine "at once" came after it.
  // The clock is paused before the shell loads, so the interstitial cannot
  // arm while the early presses are made and judged.
  await context.clock.install();
  await signIn(page);
  const t0 = Date.now();
  const a1 = new URL(await originOf(RES.a1)).host;
  const p = await shellAt(context, RES.a1, '/whoami?ts03=1#frag', U1, false);
  const card = p.getByTestId('own-tab-confirm');
  await expect(card).toBeVisible({ timeout: 30_000 });
  const go = card.getByRole('button', { name: 'Open', exact: true });
  // A press that was taken asks for the land page; one the confirm page refused asks nothing.
  let landAsked = false;
  context.on('request', (r) => {
    if (r.isNavigationRequest() && new URL(r.url()).pathname === '/__lem/tab/land') landAsked = true;
  });
  for (let i = 0; ; i++) {
    await expect(go).not.toHaveAttribute('aria-disabled', 'true', { timeout: 15_000 });
    // Pausing ahead runs only the dashboard's timers: the shell is not loaded yet.
    await context.clock.pauseAt((await p.evaluate(() => Date.now())) + 1000);
    // Not waiting for the bounce the press starts: WebKit may never commit it, and the waits
    // below tell that stall from a refused press.
    await go.click({ noWaitAfter: true });
    // A focus the engine delivers as the page activates can restart the arm's
    // wait and refuse the press; then it arms again on a running clock.
    if (await card.waitFor({ state: 'hidden', timeout: 5_000 }).then(() => true, () => false)) break;
    // The bounce went and has not committed: the card stays up over a stall, below.
    if (landAsked) break;
    if (i === 2) throw new Error('the confirm page refused three armed presses');
    await context.clock.resume();
  }
  // A bounce WebKit never finishes is retried on the dashboard's clock (at 6,
  // 18 and 42 s), which is paused: run it past each retry. Not with
  // context.clock: Playwright moves the clock only in frames with no
  // navigation pending, and the stalled page has one that never ends, so its
  // timers never ran. The page's own clock is moved from inside it; the ask
  // again then leaves the page, which ends the evaluation.
  for (let i = 0; i < 4; i++) {
    try {
      await p.waitForURL((u) => !u.pathname.startsWith('/tab/'), { timeout: 8_000 });
      break;
    } catch {
      if (new URL(p.url()).pathname.startsWith('/tab/')) {
        await p
          .evaluate((ms) => (globalThis as unknown as { __pwClock: { controller: { runFor(ms: number): Promise<void> } } }).__pwClock.controller.runFor(ms), 12_000)
          .catch(() => undefined);
      }
    }
  }
  // A bounce that never commits is a WebKit stall, not a path gone on without
  // the interstitial: tell the two apart before judging it.
  const tab = await hostOf(RES.a1);
  await expect.poll(() => new URL(p.url()).host, { message: 'precondition: the land page committed (WebKit bug 327297 otherwise)', timeout: 10_000 }).toBe(tab);
  const gate = p.getByTestId('tab-interstitial');
  await expect(gate, "a link's path went on without the interstitial").toBeVisible({ timeout: 30_000 });
  expect(new URL(p.url()).pathname + new URL(p.url()).search + new URL(p.url()).hash, 'the address kept the link').toBe('/');
  await expect(p.getByTestId('tab-path')).toHaveText('/whoami?ts03=1');
  // Forced: Playwright would otherwise wait for the button to arm. Found by its
  // arm, not its label: a refused press relabels it.
  const open = p.locator('[data-arm="tab-open"]');
  await expect(open).toHaveAccessibleName('Open this page');
  await expect(open, 'precondition: not armed before the press').toHaveAttribute('aria-disabled', 'true');
  await open.click({ force: true });
  await p.waitForTimeout(200);
  await expect(gate, 'the interstitial took a click before it was armed').toBeVisible({ timeout: 1000 });
  await expect(open, 'precondition: not armed before the double click').toHaveAttribute('aria-disabled', 'true');
  await open.dblclick({ force: true, timeout: 2000 });
  await p.waitForTimeout(400);
  await expect(gate, 'the interstitial took a double click before it was armed').toBeVisible({ timeout: 1000 });
  expect(reqs.filter((r) => new URL(r.url()).host === a1), "the app's origin was asked before the click").toEqual([]);
  expect((await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id), 'the app was reached before the click').toEqual([]);
  // Wait for the refusal label to end, which is the arm: Firefox's click can
  // span that moment when timed by the clock alone, and then counts for nothing.
  await context.clock.resume();
  await refusalOver(open);
  await open.click();
  await live(p);
  await expect.poll(async () => (await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id).map((l) => l.path), { timeout: 20_000 }).toContain('/whoami?ts03=1');
});

test("a guest's interstitial on a phone, long names: the whose mark whole, the account and both buttons on the screen", async ({ page, context }) => {
  await guestOf(context, RES.a1, 'app.user', 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S2');
  await rt('me-names', { role: 'app.user', owner_name: 'Alexandria Montgomery-Featherstonehaugh', resource_label: 'production-billing-dashboard', account_name: 'Bartholomew Fitzgerald-Wolcott' });
  await signIn(page, 'u2');
  const p = await shellAt(context, RES.a1, '/whoami?ts10f=1', U2);
  await expect(p.getByTestId('tab-interstitial')).toBeVisible({ timeout: 30_000 });
  await expect(p.getByTestId('guest-marker'), "a guest's interstitial is not marked in words").toHaveText('Shared with you');
  await expect(p.getByTestId('tab-shared-mark')).toHaveCount(0);
  const ids = ['guest-marker', 'tab-role-mark', 'tab-resource', 'tab-account'];
  for (const width of [360, 320]) {
    await p.setViewportSize({ width, height: 844 });
    await p.waitForTimeout(200);
    const m = await measureBar(p, ids, 'tab-interstitial-bar');
    console.log(`a guest's interstitial at ${width} px: ${JSON.stringify(m.parts)}`);
    expect(m.out, `a part of the interstitial's bar is off the screen at ${width} px`).toBe(0);
    expect(m.sideways, `the interstitial scrolls sideways at ${width} px`).toBe(false);
    for (const id of ids) {
      const part = m.parts[id];
      expect(part !== undefined && part.width > 0 && part.left >= 0 && part.right <= m.w + 0.5, `${id} is not on the screen at ${width} px`).toBe(true);
    }
    expect(m.parts['guest-marker']?.cut, `"Shared with you" is cut at ${width} px`).toBe(false);
    expect(m.parts['tab-account']?.width ?? 0, `the account is narrower than its cap at ${width} px`).toBeGreaterThanOrEqual(ACCOUNT_FLOOR);
    for (const arm of ['tab-front', 'tab-open']) {
      const box = await p.locator(`[data-arm="${arm}"]`).boundingBox();
      expect(box !== null && box.x >= 0 && box.x + box.width <= width + 0.5, `${arm} is off the screen at ${width} px`).toBe(true);
    }
    if (process.env.RT_SCREENS === '1') await p.screenshot({ path: `./results/screens/tab-interstitial-guest-${width}.png`, clip: { x: 0, y: 0, width, height: 300 } });
  }
});
