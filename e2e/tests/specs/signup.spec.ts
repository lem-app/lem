// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// scripts/e2e.sh allowlists alice@ and bob@lem.test; carol has no entry, and
// bob-gh's address is unverified at the fake GitHub, so its entry admits nobody.

import { test, expect } from '../lib/fixtures.ts';
import { D, PROVIDERS, connectGitHub, me, sessionCookie, signIn, signInAttempt, type ProviderName } from '../lib/lem.ts';

const notAllowed: [string, ProviderName][] = [
  ['carol', 'idp'],
  ['bob-gh', 'github'],
];

test('an identity not on the allowlist gets the no-access page and no session, at every provider', async ({ browser }) => {
  for (const [who, provider] of notAllowed) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signInAttempt(page, who, provider);
    await expect(page.getByRole('heading', { name: 'No access yet' }), `${who} at ${provider} was not refused`).toBeVisible();
    await expect(page.getByText('only admits accounts its operator has allowed')).toBeVisible();
    await expect(page.getByText(/invite/i)).toHaveCount(0);
    expect(await sessionCookie(context), `${who} at ${provider} got a session cookie`).toBe('');
    expect((await page.request.get(`${D}/v1/me`)).status(), `${who} at ${provider} is signed in`).toBe(401);
    await page.getByRole('link', { name: 'Back to the sign-in page' }).click();
    await expect(page.getByRole('link', { name: PROVIDERS.idp })).toBeVisible();
    await context.close();
  }
});

// At GitHub only once Alice connects it: her address there is the one her account verified.
test('the allowlisted identities sign in at either provider', async ({ browser }) => {
  for (const who of ['alice', 'alice-gh'] as const) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, who);
    expect((await me(page)).user.email).toBe('alice@lem.test');
    if (who === 'alice') await connectGitHub(page);
    await context.close();
  }
});

test('a refused sign-in leaves the session the browser already holds as it was', async ({ page }) => {
  await signIn(page, 'bob');
  const bob = (await me(page)).user.id;
  await signInAttempt(page, 'carol', 'idp');
  await expect(page.getByRole('heading', { name: 'No access yet' })).toBeVisible();
  expect((await me(page)).user.id, "a refused sign-in changed the browser's session").toBe(bob);
});
