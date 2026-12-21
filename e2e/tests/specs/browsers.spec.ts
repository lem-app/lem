// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A browser of the account adds another: no step at any machine. The new browser makes its own
// key (its context is not seeded), is shown the link from the approved one, and the person
// compares the two fingerprints before saying yes. Then it opens a terminal on a machine that
// never saw it, and the machine takes the new roster entry from its answer.
//
// Each run adds one browser to alice's roster on this stack's machines (a roster holds 32): the
// spec runs once a lane, so a stack's machine b holds two browsers, three after a retry.

import { test, expect } from '../lib/fixtures.ts';
import { seedOf, unseededContext } from '../lib/device.ts';
import { ask, createTerminal, log, machineId, open, openSettings, resourceFrame, signIn, typeIn } from '../lib/lem.ts';
import { hookContext } from '../lib/term-hook.ts';

const FP = /([A-Z2-7]{4}(?:-[A-Z2-7]{4})+)/;

test('a browser added from Settings opens a terminal, with no step at the machine', async ({ page, browser }) => {
  await signIn(page);
  const machine = await machineId(page, 'b');
  const other = await unseededContext(browser);
  try {
    await hookContext(other);
    const newer = await other.newPage();
    await signIn(newer);

    await openSettings(page);
    await expect(page.getByRole('heading', { name: 'Browsers' })).toBeVisible();
    await expect(page.getByTestId('settings-this-browser')).toContainText(seedOf('alice').fingerprint);
    await page.getByRole('button', { name: 'Add browser' }).click();
    const add = page.getByRole('dialog', { name: 'Add browser' });
    const link = add.getByText(/^lem1_/);
    await expect(link).toBeVisible();
    const token = ((await link.textContent()) ?? '').trim();

    await newer.goto(`https://app.lem.test/machines/${machine}`);
    await newer.getByRole('button', { name: 'Use another browser' }).click();
    const join = newer.getByRole('dialog', { name: 'Use another browser' });
    await join.getByLabel('Link').fill(token);
    await join.getByRole('button', { name: 'Add this browser' }).click();
    const mine = join.getByTestId('this-browser');
    await expect(mine).toContainText(FP);
    const shownThere = FP.exec((await mine.textContent()) ?? '')?.[1] ?? '';
    expect(shownThere, 'the new browser has a key of its own').not.toBe(seedOf('alice').fingerprint);

    const asked = add.getByTestId('new-browser');
    await expect(asked).toContainText('Fingerprint:');
    const shownHere = FP.exec((await asked.textContent()) ?? '')?.[1] ?? '';
    expect(shownHere, 'the approved browser shows the fingerprint the new one shows').toBe(shownThere);
    await add.getByRole('button', { name: 'Add browser' }).click();
    await expect(asked).toContainText('Added.');
    await add.getByRole('button', { name: 'Done' }).click();
    await expect(join, 'the new browser closes its dialog once added').toHaveCount(0, { timeout: 30_000 });

    const t = await createTerminal(newer, machine);
    await open(newer, t);
    await typeIn(newer, await resourceFrame(newer, t), 'echo from-the-added-browser\r', 'from-the-added-browser');

    await ask('status b');
    const approved = /approved:\s+(.*)/.exec(log('b-status.log'))?.[1] ?? '';
    expect(approved, 'lem status on the machine').toContain(seedOf('alice').fingerprint);
    expect(approved, 'lem status on the machine').toContain(shownThere);
  } finally {
    await other.close();
  }
});
