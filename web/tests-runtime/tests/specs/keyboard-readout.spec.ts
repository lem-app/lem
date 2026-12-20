// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The keyboard diagnostic: off unless asked for on purpose, and each page draws only its own numbers.

import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, open, resourceFrame, signIn } from '../lib/rt.ts';
import { agent, state, user, view } from '../lib/agent.ts';

test.beforeEach(() => agent.on());
test.afterEach(() => agent.off());

test.use({ viewport: { width: 390, height: 664 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

for (const asked of [false, true]) {
  test(`on a phone the readouts are ${asked ? 'drawn when asked for: the address for the page, five presses for the frame' : 'not drawn unasked'}`, async ({ page }) => {
    await agent.can('send', 'queue', 'interrupt');
    await agent.session();
    await agent.say(user('u1', 'Clean the build'), state('idle'));
    await signIn(page, 'u1', asked ? '/workspaces?readout=keyboard' : '/workspaces');
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(view(f)).toBeVisible();
    await activateFrame(page, f, { tap: true });
    const mine = page.getByTestId('keyboard-readout');
    const its = f.locator('.lem-agent-readout');
    const scroller = f.locator('.lem-agent-scroll');
    for (let i = 0; i < (asked ? 5 : 4); i++) await scroller.tap({ position: { x: 20, y: 150 } });
    if (!asked) {
      await expect(mine).toHaveCount(0);
      await expect(its).toHaveCount(0);
      return;
    }
    await expect(mine).toContainText(/page inner 664 .*\n.*\nshell 0\.\.664 chrome here\npanes \d+\.\.\d+ frames \d+\.\.\d+/);
    await expect(its).toContainText(/frame inner \d+ .*\n.*\npane 0\.\.\d+ box \d+\.\.\d+\nbelow 0px most 0px/);
    // The box is still pressed through it.
    await f.locator('.lem-agent-box textarea').tap();
    await expect(its).toContainText('focus TEXTAREA');
    for (let i = 0; i < 5; i++) await scroller.tap({ position: { x: 20, y: 150 } });
    await expect(its).toHaveCount(0);
  });
}
