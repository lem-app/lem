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

// Sign-in with several providers (ADR-0007 §3.1): one button per issuer,
// the OIDC fake and the fake GitHub; a GitHub account is its own Lem
// account even with the same verified email (no linking); a GitHub
// re-authentication rotates the session cookie and keeps the session.

import { test, expect, SECURE } from '../lib/fixtures.ts';
import { D, PROVIDERS, machines, me, sessionCookie, signIn } from '../lib/lem.ts';

test('the sign-in page offers each provider, with the two-step hint', async ({ page }) => {
  await page.goto(D);
  await expect(page.getByRole('link', { name: PROVIDERS.idp })).toHaveAttribute('href', '/auth/login?issuer=idp&return_to=%2F');
  await expect(page.getByRole('link', { name: PROVIDERS.github })).toHaveAttribute('href', '/auth/login?issuer=github&return_to=%2F');
  await expect(page.getByText('turn on two-step verification')).toBeVisible();
});

test('sign-in with GitHub is its own account, not linked to the same email at the OIDC issuer', async ({ browser }) => {
  const gh = await browser.newContext();
  const g = await gh.newPage();
  await signIn(g, 'alice-gh');
  const ghMe = await me(g);
  expect(ghMe.user.email).toBe('alice@lem.test');
  await expect(g.getByText('Alice (GitHub) (alice@lem.test)')).toBeVisible();
  const r = await g.request.get(`${D}/v1/me`);
  expect(((await r.json()) as { user: { issuer: string } }).user.issuer).toBe('https://github.lem.test');

  const oidc = await browser.newContext();
  const o = await oidc.newPage();
  await signIn(o, 'alice');
  const oMe = await me(o);
  expect(oMe.user.id, `${SECURE} the same email at two providers became one user`).not.toBe(ghMe.user.id);
  expect(oMe.tenant.id, `${SECURE} the same email at two providers shares a tenant`).not.toBe(ghMe.tenant.id);
  // The GitHub account sees none of the OIDC account's machines.
  expect(await machines(g), `${SECURE} the GitHub account sees another account's machines`).toEqual([]);
  await gh.close();
  await oidc.close();
});

test('a GitHub re-authentication rotates the cookie and keeps the session', async ({ page, context, playwright }) => {
  await signIn(page, 'alice-gh');
  const before = await sessionCookie(context);
  const sid = (await me(page)).session_id;
  expect(before).not.toBe('');
  // Where the dashboard's "Confirm it is you" link goes: a round trip to
  // the same GitHub account (the fake shows its chooser again).
  await page.goto(`${D}/auth/step-up?return_to=%2Fenroll`);
  await page.locator('button[data-sub="alice-gh"]').click();
  await expect(page).toHaveURL(`${D}/enroll`);
  await expect(page.getByLabel('Code')).toBeVisible();
  const after = await sessionCookie(context);
  expect(after, `${SECURE} the step-up did not rotate the session cookie`).not.toBe(before);
  expect((await me(page)).session_id, 'the step-up kept the session').toBe(sid);
  // The cookie from before the step-up no longer works anywhere.
  const stale = await playwright.request.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: { cookie: `__Host-lem_session=${before}` } });
  expect((await stale.get(`${D}/v1/me`)).status(), `${SECURE} the pre-step-up cookie still works`).toBe(401);
  await stale.dispose();
});
