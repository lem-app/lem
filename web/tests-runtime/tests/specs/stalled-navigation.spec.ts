// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { BrowserContext } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { ASKED_AGAIN } from '../lib/retry-reporter.ts';
import { D, signIn } from '../lib/rt.ts';

const PAGE = `${D}/settings/security`;

test.skip(({ browserName }) => browserName !== 'webkit', "WebKit's own stall (lib/committed.ts)");

// The page before stays, as in the stall, whether or not the control plane answered.
async function firstNeverCommits(context: BrowserContext, answered: boolean): Promise<() => number> {
  let asked = 0;
  await context.route(PAGE, async (r) => {
    if (++asked > 1) return r.fallback();
    if (answered) await r.fetch();
  });
  return () => asked;
}

for (const [how, move] of [
  ['going to a page', 'goto'],
  ['going back to one', 'goBack'],
] as const) {
  test(`${how} that is answered and never commits is asked for again, and noted`, async ({ page, context }) => {
    await signIn(page);
    await page.goto(PAGE);
    await page.goto('about:blank');
    const asked = await firstNeverCommits(context, true);
    await (move === 'goto' ? page.goto(PAGE) : page.goBack());
    await expect(page.getByRole('heading', { name: 'Security' }).first()).toBeVisible();
    expect(asked()).toBe(2);
    // Taken out again: this stall was planted, and is none for the run's record.
    const noted = test.info().annotations.splice(0);
    expect(noted.map((a) => a.type)).toEqual([ASKED_AGAIN]);
  });

  test(`${how} that is never answered fails, asked for once`, async ({ page, context }) => {
    await signIn(page);
    await page.goto(PAGE);
    await page.goto('about:blank');
    const asked = await firstNeverCommits(context, false);
    await expect(move === 'goto' ? page.goto(PAGE) : page.goBack()).rejects.toThrow('Timeout 10000ms');
    expect(asked()).toBe(1);
  });
}
