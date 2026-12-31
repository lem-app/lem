// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The machines are added by alice, signed in: a by the link its lem enroll shows on its terminal,
// opened here; b and c (c behind its NAT) by the Add machine dialog's line, run with no terminal,
// as CI runs it. Every later spec uses them, from any browser alice signs in on.

import { appendFileSync } from 'node:fs';
import { test, expect } from '../lib/fixtures.ts';
import { D, ENROLL_SESSION, MACHINES, handLine, hostnameOf, log, machines, shownCode, shownLink, signIn } from '../lib/lem.ts';

test('the machines are added: a by the link it shows, b and c by the dashboard line', async ({ page }) => {
  await signIn(page);
  // Who the machine is told added it: the browser's name, and the account as the service reports it.
  const addedBy = (m: 'a' | 'b' | 'c') =>
    expect.poll(() => log(`${m}-enroll.log`), { timeout: 60_000 }).toMatch(
      /Added to Lem by [^\n]+, account alice@lem\.test, as the service reports it\.[\s\S]*Not you\? Take this machine back at once: lem uninstall --purge-state/,
    );

  // a: the link its terminal shows, opened in the signed-in browser.
  await expect.poll(() => shownLink('a'), { timeout: 60_000, message: "machine a's link" }).not.toBeNull();
  const link = shownLink('a') ?? '';
  expect(log('a-enroll.log')).toContain('Open this yourself: whoever opens it gets this machine.');
  // As a sign-in too old to add a machine, which one press goes through the provider for.
  await page.route(`${D}/v1/me`, async (r) => {
    const answer = await r.fetch();
    await r.fulfill({ response: answer, json: { ...((await answer.json()) as object), step_up_fresh: false } });
  });
  await page.goto(link);
  await expect(page).toHaveURL(`${D}/add`);
  await expect(page.getByLabel('Name')).toHaveValue(hostnameOf('a'));
  await expect.poll(() => shownCode('a'), { message: "the code on a's terminal" }).toBe(await page.getByTestId('add-code').textContent());
  await expect(page.getByText('alice@lem.test', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Sign in and add' }).click();
  await expect(page.locator('button[data-sub="alice"]')).toBeVisible();
  await page.unroute(`${D}/v1/me`);
  await page.locator('button[data-sub="alice"]').click();
  await expect(page.getByRole('heading', { name: `Added ${hostnameOf('a')}` })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('new-up')).toHaveText('Online', { timeout: 60_000 });
  await addedBy('a');

  // b and c: the line the dialog shows, run on the machine.
  for (const m of ['b', 'c'] as const) {
    await page.goto(`${D}/machines`);
    await page.getByRole('button', { name: 'Add machine' }).first().click();
    const dialog = page.getByRole('dialog', { name: /^Add (this machine\?|machine)$/ });
    const code = dialog.locator('code', { hasText: 'lem1_' });
    await expect(code).toBeVisible();
    const token = /lem1_[A-Za-z0-9_-]{43}/.exec((await code.textContent()) ?? '')?.[0] ?? '';
    await expect(dialog.getByRole('status').filter({ hasText: 'Waiting for the machine…' })).toBeVisible();
    await handLine(m, token);
    await expect(dialog.getByLabel('Name')).toHaveValue(hostnameOf(m), { timeout: 60_000 });
    await expect.poll(() => shownCode(m), { message: `the code on ${m}'s terminal` }).toBe(await dialog.getByTestId('add-code').textContent());
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(dialog.getByText('Added to your machines')).toBeVisible({ timeout: 60_000 });
    await expect(dialog.getByText(hostnameOf(m), { exact: true })).toBeVisible();
    await addedBy(m);
    expect(log(`${m}-enroll.log`), 'the token is in no log').not.toContain(token);
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toHaveCount(0);
  }

  await expect
    .poll(async () => (await machines(page)).filter((x) => x.online && x.status === 'active').map((x) => x.alias).sort(), { timeout: 120_000 })
    .toEqual([MACHINES.a, MACHINES.b, MACHINES.c]);
  await page.goto(D);
  const list = page.getByRole('list', { name: 'Machines' });
  for (const m of [MACHINES.a, MACHINES.b, MACHINES.c]) await expect(list.getByRole('listitem').filter({ hasText: m })).toContainText('online');
  appendFileSync('/logs/enrolled', `${Date.now()}\n`);
  // The revoke phase adds a machine with this session again, by then past the 10-minute
  // re-authentication window.
  await page.context().storageState({ path: ENROLL_SESSION });
});
