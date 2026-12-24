// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { test, expect } from '../lib/fixtures.ts';
import { hookContext } from '../lib/term-hook.ts';
import {
  D, PROVIDERS, connectGitHub, createTerminal, disconnectGitHub, machineId, me, openSettings, resourceFrame, sessionCookie, signIn, signInAttempt, tab, typeIn, uniq,
} from '../lib/lem.ts';

// The harness's control plane is self-hosted; the hosted case is covered by
// unit tests.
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

// Identity is the proof: a browser that has never seen Lem (no storage, no key, no cookie) signs
// in and reaches a machine added from another, with no step of its own and nothing to approve.
test('a new browser reaches a machine after signing in, and nothing else', async ({ browser }) => {
  test.setTimeout(120_000);
  const fresh = await browser.newContext();
  // Only so the test can read the terminal's screen, as the fixtures' contexts are.
  await hookContext(fresh);
  try {
    const page = await fresh.newPage();
    await signIn(page);
    const t = await createTerminal(page, await machineId(page, 'a'), uniq('fresh'));
    await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    const word = uniq('w');
    await typeIn(page, await resourceFrame(page, t), `echo ${word}-$((6*7))\r`, `${word}-42`);
    await expect(page.getByRole('dialog'), 'a dialog asked something of the new browser').toHaveCount(0);
  } finally {
    await fresh.close();
  }
});

// Never by email: a GitHub account at the address Alice's account verified joins it only once
// she connects it from her Settings; until then it signs in to nothing and creates nothing.
test("sign-in with GitHub at Alice's address joins her account only once she connects it", async ({ browser }) => {
  const oidc = await browser.newContext();
  const o = await oidc.newPage();
  await signIn(o, 'alice');
  const alice = await me(o);
  await disconnectGitHub(o);

  const gh = await browser.newContext();
  const g = await gh.newPage();
  await signInAttempt(g, 'alice-gh', 'github');
  await expect(g.getByRole('heading', { name: 'You already have a Lem account' })).toBeVisible();
  await expect(g.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/');
  expect(await g.evaluate(() => getComputedStyle(document.body).backgroundColor), 'the page is unstyled').toBe('rgb(252, 251, 247)');
  expect(await sessionCookie(gh), 'the same email at another provider got a session').toBe('');
  expect((await g.request.get(`${D}/v1/me`)).status(), 'the same email at another provider is signed in').toBe(401);

  await connectGitHub(o);
  await signIn(g, 'alice-gh');
  const ghMe = await me(g);
  expect(ghMe.user.id, 'the connected GitHub account is not hers').toBe(alice.user.id);
  expect(ghMe.tenant.id).toBe(alice.tenant.id);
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

  await openSettings(p1, 'Security');
  const list = p1.getByRole('list', { name: 'Sessions' });
  // Another spec may have left more of bob's sessions, so the count is not asserted.
  await expect(list.getByRole('listitem').first()).toBeVisible();
  await expect(list.getByRole('listitem').filter({ hasText: (await me(p1)).session_id ?? '?' })).toContainText('This session');
  await expect(list.getByRole('listitem').filter({ hasText: (await me(p2)).session_id ?? '?' })).not.toContainText('This session');
  await expect(list).toContainText(`${process.env.LEM_E2E_NET}.`);

  await p1.getByRole('button', { name: 'Sign out everywhere' }).click();
  const start = Date.now();
  await p1.getByRole('alertdialog', { name: 'Sign out everywhere' }).getByRole('button', { name: 'Sign out of every session' }).click();
  await expect(p1.getByRole('link', { name: PROVIDERS.idp })).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(async () => (await p2.request.get(`${D}/v1/me`)).status(), { timeout: 5_000, message: "bob's other session outlived sign out everywhere" })
    .toBe(401);
  console.log(`other session ended ${Date.now() - start} ms after sign out everywhere`);
  expect((await pa.request.get(`${D}/v1/me`)).status(), "sign out everywhere ended another user's session").toBe(200);
  for (const c of [one, two, alice]) await c.close();
});

test('a GitHub re-authentication rotates the cookie and keeps the session', async ({ browser, page, context, playwright }) => {
  const oidc = await browser.newContext();
  const o = await oidc.newPage();
  await signIn(o, 'alice');
  await connectGitHub(o);
  await oidc.close();
  await signIn(page, 'alice-gh');
  const before = await sessionCookie(context);
  const sid = (await me(page)).session_id;
  expect(before).not.toBe('');
  // Where the dashboard's "Confirm it is you" link goes.
  await page.goto(`${D}/auth/step-up?return_to=%2Fadd`);
  await page.locator('button[data-sub="alice-gh"]').click();
  await expect(page).toHaveURL(`${D}/add`);
  await expect(page.getByText('Open the link from your terminal again.')).toBeVisible();
  const after = await sessionCookie(context);
  expect(after, 'the step-up did not rotate the session cookie').not.toBe(before);
  expect((await me(page)).session_id, 'the step-up kept the session').toBe(sid);
  const stale = await playwright.request.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: { cookie: `__Host-lem_session=${before}` } });
  expect((await stale.get(`${D}/v1/me`)).status(), 'the pre-step-up cookie still works').toBe(401);
  await stale.dispose();
});
