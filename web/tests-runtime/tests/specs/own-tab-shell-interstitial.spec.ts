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

// Lem's tab shell (ADR-0014 build step 4): the dashboard build's
// dist/__lem/tab, served on t<core> hosts by the fake CP's own-tab module
// (fakecp/tabs.mjs) with the tab API, while the global hooks "own-tab" and
// "lem-shell" are on. The dashboard's /tab/<label> is its own page (step 5,
// TabOpenPage): with no Workspace intent it asks, and its Open is armed.
//
// The interstitial a link's path waits behind, and its armed clicks.

import { expect, test } from '@playwright/test';
import { RES, SECURE, U1, U2, hostLog, originOf, setGlobalHooks, signIn } from '../lib/rt.ts';
import { ACCOUNT_FLOOR, guestOf, hostOf, live, measureBar, refusalOver, shellAt, tabRt as rt, watchRequests } from '../lib/tab-shell.ts';

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

test('TS-03: a link to an app path waits for an armed click; nothing reaches the app before it', async ({ page, context }) => {
  const reqs = watchRequests(context);
  // The arm is a wait (lib/arming.ts: 1.5 s after the page shows, and
  // after every press), so presses meant to land before it must not depend
  // on how fast the machine is: on a loaded one, "at once" came after it
  // (the double click 840 ms after the first press, armed by then). The
  // page's clock stops before the shell loads (with the confirm page's
  // Open pressed once it is armed), so the interstitial's button cannot arm
  // while the presses below are made and judged; it goes on after.
  await context.clock.install();
  await signIn(page);
  const t0 = Date.now();
  const a1 = new URL(await originOf(RES.a1)).host;
  const p = await shellAt(context, RES.a1, '/whoami?ts03=1#frag', U1, false);
  const card = p.getByTestId('own-tab-confirm');
  await expect(card).toBeVisible({ timeout: 30_000 });
  const go = card.getByRole('button', { name: 'Open', exact: true });
  for (let i = 0; ; i++) {
    await expect(go).not.toHaveAttribute('aria-disabled', 'true', { timeout: 15_000 });
    // Ahead of the clock's now: what that runs (the dashboard's timers;
    // its Open is armed already) is not the shell's, not loaded yet.
    await context.clock.pauseAt((await p.evaluate(() => Date.now())) + 1000);
    await go.click();
    // Taken, the card gives way to "Opening in its own tab…". Refused (a
    // focus the engine delivered as the page was activated starts the
    // arm's wait again, lib/arming.ts), it stays, and arms again on a
    // running clock.
    if (await card.waitFor({ state: 'hidden', timeout: 5_000 }).then(() => true, () => false)) break;
    if (i === 2) throw new Error('the confirm page refused three armed presses');
    await context.clock.resume();
  }
  // The land page commits. A bounce WebKit never finishes is asked for again
  // on the dashboard's clock (lib/replace.ts, ADR-0014 §4.2): run it there,
  // while the shell has not loaded, past each ask (6, 18 and 42 s).
  for (let i = 0; i < 4; i++) {
    try {
      await p.waitForURL((u) => !u.pathname.startsWith('/tab/'), { timeout: 8_000 });
      break;
    } catch {
      if (new URL(p.url()).pathname.startsWith('/tab/')) await context.clock.runFor(12_000);
    }
  }
  // The shell is this page before the interstitial is judged. A bounce
  // that never commits leaves the dashboard's "Opening in its own tab…"
  // here, with nothing of the shell run and nothing asked of the app (run
  // 49011269997): that is the stall, not a path gone on without the
  // interstitial. A shell that went on is on its host, and fails below.
  const tab = await hostOf(RES.a1);
  await expect.poll(() => new URL(p.url()).host, { message: 'precondition: the land page committed (WebKit bug 327297 otherwise)', timeout: 10_000 }).toBe(tab);
  const gate = p.getByTestId('tab-interstitial');
  await expect(gate, `${SECURE} a link's path went on without the interstitial`).toBeVisible({ timeout: 30_000 });
  expect(new URL(p.url()).pathname + new URL(p.url()).search + new URL(p.url()).hash, `${SECURE} the address kept the link`).toBe('/');
  await expect(p.getByTestId('tab-path')).toHaveText('/whoami?ts03=1');
  // Pressed at once, and double-clicked: nothing (forced: Playwright would
  // otherwise wait for the armed button, aria-disabled until then). Each
  // while the button is not armed, which the stopped clock keeps so.
  // By its arm, not its label: a refused press relabels it "Not ready yet".
  const open = p.locator('[data-arm="tab-open"]');
  await expect(open).toHaveAccessibleName('Open this page');
  await expect(open, 'precondition: not armed before the press').toHaveAttribute('aria-disabled', 'true');
  await open.click({ force: true });
  await p.waitForTimeout(200);
  await expect(gate, `${SECURE} the interstitial took a click before it was armed`).toBeVisible({ timeout: 1000 });
  await expect(open, 'precondition: not armed before the double click').toHaveAttribute('aria-disabled', 'true');
  await open.dblclick({ force: true, timeout: 2000 });
  await p.waitForTimeout(400);
  await expect(gate, `${SECURE} the interstitial took a double click before it was armed`).toBeVisible({ timeout: 1000 });
  expect(reqs.filter((r) => new URL(r.url()).host === a1), `${SECURE} the app's origin was asked before the click`).toEqual([]);
  expect((await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id), `${SECURE} the app was reached before the click`).toEqual([]);
  // Armed: one click opens the page, path and query, never the fragment.
  // Once the refused presses' "Not ready yet" is over: its end is the arm
  // (lib/arming.ts: one timer for both), and a click begun before it and
  // ending after counts for nothing. Firefox's click spans the label's end
  // when timed by the clock alone.
  await context.clock.resume();
  await refusalOver(open);
  await open.click();
  await live(p);
  await expect.poll(async () => (await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id).map((l) => l.path), { timeout: 20_000 }).toContain('/whoami?ts03=1');
});

// The interstitial's bar is the live bar's marks (§7.1), the role's icon
// with them: on a phone it keeps the live bar's rules, so a guest with long
// names still sees whose it is and who they are, and both buttons.
test("TS-10f: a guest's interstitial on a phone, long names: the whose mark whole, the account and both buttons on the screen", async ({ page, context }) => {
  await guestOf(context, RES.a1, 'app.user', 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S2');
  await rt('me-names', { role: 'app.user', owner_name: 'Alexandria Montgomery-Featherstonehaugh', resource_label: 'production-billing-dashboard', account_name: 'Bartholomew Fitzgerald-Wolcott' });
  await signIn(page, 'u2');
  const p = await shellAt(context, RES.a1, '/whoami?ts10f=1', U2);
  await expect(p.getByTestId('tab-interstitial')).toBeVisible({ timeout: 30_000 });
  // Where the user decides: Lem's words, never only the icon mark.
  await expect(p.getByTestId('guest-marker'), `${SECURE} a guest's interstitial is not marked in words`).toHaveText('Shared with you');
  await expect(p.getByTestId('tab-shared-mark')).toHaveCount(0);
  const ids = ['guest-marker', 'tab-role-mark', 'tab-resource', 'tab-account'];
  for (const width of [360, 320]) {
    await p.setViewportSize({ width, height: 844 });
    await p.waitForTimeout(200);
    const m = await measureBar(p, ids, 'tab-interstitial-bar');
    console.log(`a guest's interstitial at ${width} px: ${JSON.stringify(m.parts)}`);
    expect(m.out, `${SECURE} a part of the interstitial's bar is off the screen at ${width} px`).toBe(0);
    expect(m.sideways, `${SECURE} the interstitial scrolls sideways at ${width} px`).toBe(false);
    for (const id of ids) {
      const part = m.parts[id];
      expect(part !== undefined && part.width > 0 && part.left >= 0 && part.right <= m.w + 0.5, `${SECURE} ${id} is not on the screen at ${width} px`).toBe(true);
    }
    expect(m.parts['guest-marker']?.cut, `${SECURE} "Shared with you" is cut at ${width} px`).toBe(false);
    expect(m.parts['tab-account']?.width ?? 0, `${SECURE} the account is narrower than its cap at ${width} px`).toBeGreaterThanOrEqual(ACCOUNT_FLOOR);
    for (const arm of ['tab-front', 'tab-open']) {
      const box = await p.locator(`[data-arm="${arm}"]`).boundingBox();
      expect(box !== null && box.x >= 0 && box.x + box.width <= width + 0.5, `${SECURE} ${arm} is off the screen at ${width} px`).toBe(true);
    }
    if (process.env.RT_SCREENS === '1') await p.screenshot({ path: `./results/screens/tab-interstitial-guest-${width}.png`, clip: { x: 0, y: 0, width, height: 300 } });
  }
});
