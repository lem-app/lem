// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-restart-terminals

import { expect, test } from '../lib/fixtures.ts';
import { D, RES, setHooks, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const ALPHA = RES.termA.machine;

for (const width of [390, 1280]) {
  test(`restarting a machine's terminals at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await signIn(page, 'u1', '/machines');
    await setHooks(page, [`old-terminals:${ALPHA}`, 'agent-view']);
    await page.goto(`${D}/machines/${ALPHA}`);
    const notice = page.getByRole('region', { name: 'Terminals restart' });
    await expect(notice).toBeVisible();
    await page.screenshot({ path: `./results/screens/restart-terminals-${width}-notice.png` });
    await notice.getByRole('button', { name: 'Restart terminals' }).click();
    const ask = page.getByRole('alertdialog', { name: 'Restart the terminals on alpha' });
    await expect(ask).toBeVisible();
    await page.screenshot({ path: `./results/screens/restart-terminals-${width}-confirm.png`, animations: 'disabled' });
    await ask.getByRole('button', { name: 'Restart terminals' }).click();
    await expect(notice).toHaveCount(0);
    await page.screenshot({ path: `./results/screens/restart-terminals-${width}-after.png` });
  });
}
