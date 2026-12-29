// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-reconnect.

import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, open, reconnect, resourceFrame, signIn, tab } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const host = (q: string) => fetch(`${HOST_API}/snapshot?${q}`);

test.afterEach(() => host('do=off'));

for (const [name, width, height] of [['phone', 390, 844], ['desktop', 1280, 800]] as const)
  test(`a terminal reconnecting, ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await host('do=on');
    await signIn(page);
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.lem-test-rows')).toContainText('live after the snapshot');
    const words = '\x1b[32m~/project\x1b[0m git status\r\nOn branch main\r\n\x1b[31m  modified: notes.md\x1b[0m';
    await host(`do=output&text=${encodeURIComponent(words)}`);
    await expect(f.locator('.lem-test-rows')).toContainText('modified: notes.md');
    const shot = async (state: string) => {
      await page.waitForTimeout(300); // wait-ok: screenshots only
      await page.screenshot({ path: `./results/screens/reconnect-${state}-${name}.png` });
    };
    await shot('1-live');
    await host('do=hold');
    // The permit request waits: the pane is between its connections.
    let go = () => {};
    const held = new Promise<void>((r) => (go = r));
    await page.route('**/v1/connections', async (route) => {
      await held;
      await route.continue();
    });
    await reconnect(page, RES.termA);
    await expect(f.locator('#terminal')).toHaveClass(/lem-kept/);
    await shot('2-connecting');
    go();
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
    await shot('3-connected-no-screen-yet');
    await host('do=fresh');
    await expect(f.locator('#terminal')).not.toHaveClass(/lem-kept/);
    await shot('4-new-screen');
  });
