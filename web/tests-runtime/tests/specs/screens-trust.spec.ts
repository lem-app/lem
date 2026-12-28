// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-trust

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { shareAnswers, shareForm } from '../lib/sharing.ts';
import { machineLink } from '../lib/machine-link.ts';
import { D, accountMenu, setHooks, signIn, signOut } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';
const SIZES = [
  ['320', { width: 320, height: 640 }],
  ['390', { width: 390, height: 844 }],
  ['1280', { width: 1280, height: 860 }],
] as const;

const PROVIDERS = JSON.stringify([
  { slug: 'google', name: 'Google', mark: 'google' },
  { slug: 'github', name: 'GitHub', mark: 'github' },
]).replaceAll('"', '&quot;');

const HOURS = 3600_000;

// A hosted deployment's sign-in choices, and the sign-ins list, which the fake does not have.
async function hosted(page: Page, short: number) {
  await page.context().addCookies([{ name: 'rt-short', value: String(short), url: D }]);
  await page.route(
    (u) => u.origin === D && !u.pathname.startsWith('/v1/') && !u.pathname.startsWith('/assets/') && !u.pathname.startsWith('/auth/'),
    async (route) => {
      if (route.request().resourceType() !== 'document') return route.fallback();
      const res = await route.fetch();
      const body = (await res.text()).replace(/(<meta name="lem-providers" content=")[^"]*(")/, `$1${PROVIDERS}$2`);
      await route.fulfill({ response: res, body });
    },
  );
  await page.route(`${D}/v1/sessions`, async (route) => {
    const me = (await (await page.request.get(`${D}/v1/me`)).json()) as { short_session?: object };
    await route.fulfill({
      json: {
        provider: 'Google',
        connected: ['google'],
        sessions: [
          { session_id: `sd_${'A'.repeat(20)}`, signed_in_at: Date.now() - 60_000, agent: 'Firefox on Linux', network: '203.0.113.0/24', current: true, ...(me.short_session === undefined ? {} : { short: true }) },
          { session_id: `sd_${'B'.repeat(20)}`, signed_in_at: Date.now() - 90 * HOURS, agent: 'Safari on iOS', network: '198.51.100.0/24', current: false },
        ],
      },
    });
  });
}

async function shots(page: Page, name: string) {
  for (const [size, vp] of SIZES) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(300); // wait-ok: screenshots only
    await page.screenshot({ path: `${OUT}/trust-${name}-${size}.png` });
  }
}

const card = (page: Page) => page.getByRole('region', { name: 'Trust this browser?' });

async function settings(page: Page, name: string) {
  await page.goto(`${D}/settings/security`);
  await expect(page.getByRole('list', { name: 'Sessions' })).toBeVisible();
  await shots(page, `settings-${name}`);
  await setHooks(page, ['agent-view']);
  await page.goto(`${D}/settings/notifications`);
  await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible();
  await shots(page, `notifications-${name}`);
}

test('the question, and a browser that is not trusted', async ({ page }) => {
  await hosted(page, 12 * HOURS);
  await page.goto(D);
  await page.getByRole('link', { name: 'Sign in with Google' }).click();
  await expect(card(page)).toBeVisible();
  await shots(page, 'question');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shots(page, 'question-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.route(`${D}/v1/session/trust`, (r) =>
    r.fulfill({ status: 401, contentType: 'application/problem+json', body: JSON.stringify({ type: 'about:blank', title: 'Recent sign-in required', status: 401, code: 'reauth_required' }) }),
  );
  await card(page).getByRole('button', { name: 'Trust', exact: true }).click();
  await expect(card(page).getByRole('alert')).toBeVisible();
  await shots(page, 'question-refused');
  await card(page).getByRole('button', { name: 'Not now' }).click();
  await expect(accountMenu(page)).toBeVisible();
  await shots(page, 'home-untrusted');
  await settings(page, 'untrusted');
  await signOut(page);
  await expect(page.getByText('You may still be signed in to Google here.')).toBeVisible({ timeout: 15_000 });
  await shots(page, 'signed-out');
});

test('one more sign-in, to add a machine and to share', async ({ page }) => {
  await shareAnswers(page);
  await hosted(page, 12 * HOURS);
  await page.goto(D + (await machineLink()));
  await page.getByRole('link', { name: 'Sign in with Google' }).click();
  await card(page).getByRole('button', { name: 'Not now' }).click();
  await expect(page.getByRole('button', { name: 'Sign in and add' })).toBeVisible();
  await shots(page, 'add-link');
  await page.goto(`${D}/machines`);
  await page.getByRole('button', { name: 'Add machine' }).first().click();
  await expect(page.getByText('Sign in again to add a machine.')).toBeVisible();
  await shots(page, 'add-dialog');
  await page.keyboard.press('Escape');
  const d = await shareForm(page);
  await d.getByRole('textbox', { name: 'Email' }).fill('bob@example.com');
  await shots(page, 'share');
  await d.getByRole('button', { name: 'Invite' }).click();
  await expect(d.getByText('You signed in again. Invite them to go on.')).toBeVisible();
  await shots(page, 'share-back');
});

test('a browser that is trusted', async ({ page }) => {
  await hosted(page, 12 * HOURS);
  await page.goto(D);
  await page.getByRole('link', { name: 'Sign in with Google' }).click();
  await card(page).getByRole('button', { name: 'Trust', exact: true }).click();
  await expect(accountMenu(page)).toBeVisible();
  await shots(page, 'back-trusted');
  await settings(page, 'trusted');
  await page.route(`${D}/v1/session/untrust`, () => {});
  await page.goto(`${D}/settings/security`);
  await page.getByRole('button', { name: 'Stop trusting' }).click();
  await expect(page.getByText(/^You stopped trusting this browser\./)).toBeVisible();
  await shots(page, 'settings-stopping');
});

test('the last ten minutes, and the end', async ({ page }) => {
  await hosted(page, 25_000);
  await signIn(page);
  await expect(page.getByTestId('ending-soon')).toBeVisible();
  await shots(page, 'ending');
  await expect(page.getByText(/^You were signed out at /)).toBeVisible({ timeout: 60_000 });
  await shots(page, 'ended');
});
