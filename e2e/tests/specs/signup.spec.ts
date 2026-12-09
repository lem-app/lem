// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// The sign-up allowlist (ADR-0006 §7.2, R-2; ADR-0007 §3.1). The control
// plane runs signup "allowlist", and scripts/e2e.sh allowed, with
// `lem-control admin allow`: alice@ and bob@lem.test at the OIDC fake,
// alice@ and bob@lem.test at the fake GitHub. carol at the OIDC fake has no
// entry; bob-gh's address is unverified at the fake GitHub, so the entry
// for it admits nobody.

import { test, expect, SECURE } from '../lib/fixtures.ts';
import { D, PROVIDERS, me, sessionCookie, signIn, signInAttempt, type ProviderName } from '../lib/lem.ts';

const notAllowed: [string, ProviderName][] = [
  ['carol', 'idp'], // no entry
  ['bob-gh', 'github'], // an email entry, but GitHub has not verified the address
];

test('an identity not on the allowlist gets the no-access page and no session, at every provider', async ({ browser }) => {
  for (const [who, provider] of notAllowed) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signInAttempt(page, who, provider);
    await expect(page.getByRole('heading', { name: 'No access yet' }), `${SECURE} ${who} at ${provider} was not refused`).toBeVisible();
    await expect(page.getByText('only admits accounts its operator has allowed')).toBeVisible();
    await expect(page.getByText(/invite/i)).toHaveCount(0);
    expect(await sessionCookie(context), `${SECURE} ${who} at ${provider} got a session cookie`).toBe('');
    expect((await page.request.get(`${D}/v1/me`)).status(), `${SECURE} ${who} at ${provider} is signed in`).toBe(401);
    // The page links back to the sign-in page, which still offers every provider.
    await page.getByRole('link', { name: 'Back to the sign-in page' }).click();
    await expect(page.getByRole('link', { name: PROVIDERS.idp })).toBeVisible();
    await context.close();
  }
});

test('the allowlisted identities sign in at either provider', async ({ browser }) => {
  for (const who of ['alice', 'alice-gh'] as const) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, who);
    expect((await me(page)).user.email).toBe('alice@lem.test');
    await context.close();
  }
});

test('a refused sign-in leaves the session the browser already holds as it was', async ({ page }) => {
  await signIn(page, 'bob');
  const bob = (await me(page)).user.id;
  await signInAttempt(page, 'carol', 'idp');
  await expect(page.getByRole('heading', { name: 'No access yet' })).toBeVisible();
  expect((await me(page)).user.id, `${SECURE} a refused sign-in changed the browser's session`).toBe(bob);
});
