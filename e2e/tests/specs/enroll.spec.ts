// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The machines are added by alice's one browser of the run (lib/device.ts), each pinned to it as
// it enrols: a by the link its lem enroll shows on its terminal, opened here; b and c (c behind
// its NAT) by the Add machine dialog's line, run with no terminal, as CI runs it. Every later
// spec uses them, with the pins this writes.

import { appendFileSync } from 'node:fs';
import { test, expect } from '../lib/fixtures.ts';
import { knownUsers, pinsOf, savePins, seedOf } from '../lib/device.ts';
import { D, ENROLL_SESSION, MACHINES, handLine, hostnameOf, log, machines, openSettings, shownLink, signIn } from '../lib/lem.ts';

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('the machines are added: a by the link it shows, b and c by the dashboard line, each pinned to the browser that added it', async ({ page }) => {
  await signIn(page);
  const alice = seedOf('alice');
  const me = knownUsers().alice;
  expect(me, "the sign-in learnt alice's user id").toBeTruthy();
  // The name and fingerprint the machine is told it was added by.
  await openSettings(page);
  const mine = page.getByTestId('settings-this-browser');
  const [name, fp] = [
    ((await mine.getByTestId('browser-name').textContent()) ?? '').trim(),
    ((await mine.getByTestId('browser-fingerprint').textContent()) ?? '').trim(),
  ];
  expect(fp, "the run's browser").toBe(alice.fingerprint);
  const addedBy = (m: 'a' | 'b' | 'c') =>
    expect.poll(() => log(`${m}-enroll.log`), { timeout: 60_000 }).toMatch(
      new RegExp(
        `Added to Lem by ${esc(name)} \\(${fp}\\), account alice@lem\\.test, as the service reports it\\.[\\s\\S]*Not you\\? Take this machine back at once: lem uninstall --purge-state`,
      ),
    );

  // a: the link its terminal shows, opened in the signed-in browser.
  await expect.poll(() => shownLink('a'), { timeout: 60_000, message: "machine a's link" }).not.toBeNull();
  const link = shownLink('a') ?? '';
  expect(log('a-enroll.log')).toContain('Open this yourself: whoever opens it gets this machine.');
  await page.goto(link);
  await expect(page).toHaveURL(`${D}/add`);
  await expect(page.getByRole('heading', { name: `Add ${hostnameOf('a')} to alice@lem.test?` })).toBeVisible();
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('heading', { name: `Added ${hostnameOf('a')}` })).toBeVisible({ timeout: 60_000 });
  await addedBy('a');

  // b and c: the line the dialog shows, run on the machine.
  for (const m of ['b', 'c'] as const) {
    await page.goto(`${D}/machines`);
    await page.getByRole('button', { name: 'Add machine' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add machine' });
    const code = dialog.locator('code', { hasText: 'lem1_' });
    await expect(code).toBeVisible();
    const token = /lem1_[A-Za-z0-9_-]{43}/.exec((await code.textContent()) ?? '')?.[0] ?? '';
    await expect(dialog.getByRole('status').filter({ hasText: 'Waiting for the machine…' })).toBeVisible();
    await handLine(m, token);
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
  // Pinned as they enrolled: nothing is left to link.
  const pins = (await pinsOf(page)).filter((p) => p.user === me);
  expect(pins.map((p) => p.hostname).sort()).toEqual([MACHINES.a, MACHINES.b, MACHINES.c]);
  savePins(pins);
  appendFileSync('/logs/enrolled', `${Date.now()}\n`);
  // The revoke phase adds a machine with this session again, by then past the 10-minute
  // re-authentication window.
  await page.context().storageState({ path: ENROLL_SESSION });
});
