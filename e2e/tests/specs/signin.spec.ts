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

// The harness's control plane is self-hosted (app.lem.test, not the hosted
// service): the page names no lem.gg Terms and its logo links nowhere. The
// hosted case is covered by serve_test.go (TestSiteSpliced) and the
// dashboard's SignedOut.test.tsx.
test('the sign-in page offers each provider, and links off-site to nothing when self-hosted', async ({ page }) => {
  await page.goto(D);
  await expect(page.getByRole('link', { name: PROVIDERS.idp })).toHaveAttribute('href', '/auth/login?issuer=idp&return_to=%2F');
  await expect(page.getByRole('link', { name: PROVIDERS.github })).toHaveAttribute('href', '/auth/login?issuer=github&return_to=%2F');
  await expect(page.locator('meta[name="lem-site"]')).toHaveAttribute('content', '');
  await expect(page.getByRole('img', { name: 'Lem' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Lem home' })).toHaveCount(0);
  await expect(page.getByText('By signing in, you agree')).toHaveCount(0);
  await expect(page.getByText('two-step verification')).toHaveCount(0);
  const hrefs = await page.getByRole('link').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(hrefs.every((h) => h?.startsWith('/auth/login?')), `links ${hrefs.join(' ')}`).toBe(true);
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

test('sign out everywhere: the recent sign-ins, then every session of the user ends, and only theirs', async ({ browser }) => {
  // Bob, so that the machines' owner keeps her sessions for the later phases.
  const one = await browser.newContext();
  const p1 = await one.newPage();
  await signIn(p1, 'bob');
  const two = await browser.newContext();
  const p2 = await two.newPage();
  await signIn(p2, 'bob');
  const alice = await browser.newContext();
  const pa = await alice.newPage();
  await signIn(pa, 'alice');

  await p1.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Sign-ins' }).click();
  const list = p1.getByRole('list', { name: 'Sessions' });
  // Both of this test's sessions are listed (another spec may have left
  // more of bob's: the count is not asserted, so the order does not matter).
  await expect(list.getByRole('listitem').first()).toBeVisible();
  await expect(list.getByRole('listitem').filter({ hasText: (await me(p1)).session_id ?? '?' })).toContainText('This session');
  await expect(list.getByRole('listitem').filter({ hasText: (await me(p2)).session_id ?? '?' })).not.toContainText('This session');
  await expect(list).toContainText('172.30.');

  await p1.getByRole('button', { name: 'Sign out everywhere' }).click();
  const start = Date.now();
  await p1.getByRole('alertdialog', { name: 'Sign out everywhere' }).getByRole('button', { name: 'Sign out of every session' }).click();
  // This tab runs its own sign-out; the other browser's session is gone too.
  await expect(p1.getByRole('link', { name: PROVIDERS.idp })).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(async () => (await p2.request.get(`${D}/v1/me`)).status(), { timeout: 5_000, message: `${SECURE} bob's other session outlived sign out everywhere` })
    .toBe(401);
  console.log(`other session ended ${Date.now() - start} ms after sign out everywhere`);
  expect((await pa.request.get(`${D}/v1/me`)).status(), `${SECURE} sign out everywhere ended another user's session`).toBe(200);
  for (const c of [one, two, alice]) await c.close();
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
