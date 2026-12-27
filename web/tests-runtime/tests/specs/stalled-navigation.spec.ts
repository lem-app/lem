// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { BrowserContext } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, signIn } from '../lib/rt.ts';

const PAGE = `${D}/settings/security`;

test.skip(({ browserName }) => browserName !== 'webkit', "WebKit's own stall (lib/committed.ts)");

// The first ask is never answered: the page before stays, as in the stall.
async function firstNeverCommits(context: BrowserContext): Promise<() => number> {
  let asked = 0;
  await context.route(PAGE, (r) => (++asked === 1 ? undefined : r.fallback()));
  return () => asked;
}

for (const [how, move] of [
  ['going to a page', 'goto'],
  ['going back to one', 'goBack'],
] as const)
  test(`${how} that never commits is asked for again`, async ({ page, context }) => {
    await signIn(page);
    await page.goto(PAGE);
    await page.goto('about:blank');
    const asked = await firstNeverCommits(context);
    await (move === 'goto' ? page.goto(PAGE) : page.goBack());
    await expect(page.getByRole('heading', { name: 'Security' }).first()).toBeVisible();
    expect(asked()).toBe(2);
  });
