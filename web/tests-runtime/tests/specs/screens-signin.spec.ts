// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-signin

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const SIZES = [
  { width: 320, height: 568 },
  { width: 1280, height: 800 },
];

// The sign-in choices of a hosted deployment, in place of the fake's one.
const PROVIDERS = JSON.stringify([
  { slug: 'google', name: 'Google', mark: 'google' },
  { slug: 'github', name: 'GitHub', mark: 'github' },
  { slug: 'corp', name: 'Acme SSO' },
]).replaceAll('"', '&quot;');

async function hosted(page: Page) {
  await page.route(`${D}/`, async (route) => {
    const res = await route.fetch();
    const body = (await res.text()).replace(/(<meta name="lem-providers" content=")[^"]*(")/, `$1${PROVIDERS}$2`);
    await route.fulfill({ response: res, body });
  });
  // No Content: the browser stays on the page, so the press shows as it does while a provider is slow.
  await page.route('**/auth/login**', (route) => route.fulfill({ status: 204 }));
}

test('the sign-in page, idle and with one button pressed', async ({ page }) => {
  for (const size of SIZES) {
    await page.setViewportSize(size);
    await hosted(page);
    await page.goto(D);
    const github = page.getByRole('link', { name: 'Sign in with GitHub' });
    await expect(github).toBeVisible();
    await page.screenshot({ path: `${OUT}/signin-${size.width}-idle.png` });
    await github.focus();
    await page.screenshot({ path: `${OUT}/signin-${size.width}-focus.png` });
    await github.click();
    await expect(github).toHaveAttribute('aria-busy', 'true');
    await page.screenshot({ path: `${OUT}/signin-${size.width}-busy.png` });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});
