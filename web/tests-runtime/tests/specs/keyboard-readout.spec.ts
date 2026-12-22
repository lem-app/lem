// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The keyboard diagnostic: off unless asked for on purpose, and only the page's own numbers.

import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, open, resourceFrame, signIn } from '../lib/rt.ts';
import { agent, state, user, view } from '../lib/agent.ts';

test.beforeEach(() => agent.on());
test.afterEach(() => agent.off());

test.use({ viewport: { width: 390, height: 664 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

for (const asked of [false, true]) {
  test(`on a phone the readout is ${asked ? 'drawn when the address asks for it' : 'not drawn unasked'}`, async ({ page }) => {
    await agent.can('send', 'queue', 'interrupt');
    await agent.session();
    await agent.say(user('u1', 'Clean the build'), state('idle'));
    await signIn(page, 'u1', asked ? '/workspaces?readout=keyboard' : '/workspaces');
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(view(f)).toBeVisible();
    await activateFrame(page, f, { tap: true });
    const mine = page.getByTestId('keyboard-readout');
    if (!asked) {
      await expect(mine).toHaveCount(0);
      return;
    }
    await expect(mine).toContainText(/page inner 664 scroll 0\nvv h 664 top 0 scale 1\.00\nshell end 664 chrome here\npanes end 656\nframe \d+ to 655\nfocus/, { timeout: 15_000 });
    // What a number was a moment ago stays to be read for a while.
    await page.setViewportSize({ width: 390, height: 500 });
    await expect(mine).toContainText('page inner 500 (500..664)');
  });
}
