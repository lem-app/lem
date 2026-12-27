// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Not a test: the Machines page with machines that are offline, a row's menu and the question before
// removing one, for design review. Skipped unless RT_SCREENS=1:
//   scripts/preview.sh screens-machines

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const DAY = 86_400_000;
const machine = (machine_id: string, alias: string, seenDaysAgo?: number) => ({
  machine_id,
  alias,
  status: 'active',
  online: seenDaysAgo === undefined,
  key_version: 1,
  engine_version: 'lem-0.3.1',
  ...(seenDaysAgo === undefined ? {} : { last_seen: Date.now() - seenDaysAgo * DAY }),
});
const MACHINES = [
  machine(RES.termA.machine, 'alpha'),
  machine('m_01JDX5Q0Z8K3M4N5P6R7S8T9MC', 'build-server-in-the-basement-rack-2'),
  machine('m_01JDX5Q0Z8K3M4N5P6R7S8T9MD', 'laptop', 2),
  machine('m_01JDX5Q0Z8K3M4N5P6R7S8T9ME', 'old-box', 94),
  machine('m_01JDX5Q0Z8K3M4N5P6R7S8T9MF', 'studio', 31),
];

async function snap(page: Page, name: string) {
  await page.screenshot({ path: `./results/screens/preview/machines-${name}.png`, animations: 'disabled' });
}

for (const width of [320, 390, 1280])
  test(`machines at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    let studioIsBack = false;
    await page.route((url) => url.origin === D && url.pathname === '/v1/machines', (r) =>
      r.fulfill({
        json: { machines: MACHINES.map((m) => (m.alias === 'studio' && studioIsBack ? { ...m, online: true } : m)) },
      }),
    );
    await page.route(`${D}/v1/machines/*/revoke*`, (r) =>
      r.fulfill({
        status: 503,
        contentType: 'application/problem+json',
        body: JSON.stringify({ type: 'about:blank', title: 'Unavailable', status: 503, code: 'unavailable' }),
      }),
    );
    await signIn(page, 'u1', '/machines');
    await page.goto(`${D}/machines`);
    await expect(page.getByRole('list', { name: 'Offline machines' })).toContainText('old-box');
    await snap(page, `list-${width}`);
    for (const [alias, state] of [['old-box', 'offline'], ['alpha', 'online']] as const) {
      await page.getByRole('button', { name: `More: ${alias}` }).click();
      if (state === 'offline') await snap(page, `menu-${width}`);
      await page.getByRole('menuitem', { name: 'Remove' }).click();
      await expect(page.getByRole('alertdialog', { name: `Remove ${alias}?` })).toBeVisible();
      await snap(page, `remove-${state}-${width}`);
      await page.keyboard.press('Escape');
    }
    await page.getByRole('button', { name: 'Review' }).click();
    const review = page.getByRole('dialog', { name: 'Not seen for 30 days' });
    await expect(review.getByRole('checkbox')).toHaveCount(2);
    await snap(page, `review-${width}`);
    for (const box of await review.getByRole('checkbox').all()) await box.check();
    await snap(page, `review-ticked-${width}`);
    studioIsBack = true;
    await review.getByRole('button', { name: 'Remove 2 machines' }).click();
    await expect(review.getByRole('alert')).toHaveCount(2);
    await snap(page, `review-kept-${width}`);
  });
