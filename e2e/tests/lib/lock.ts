// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine's lock, as the person at that machine sees and changes it: lem's own commands, run
// there by scripts/e2e.sh (e2e/config/lock-cli.sh). The lock lane only.

import type { Locator, Page } from '@playwright/test';
import { expect } from './fixtures.ts';
import { D, MACHINES, allOnline, ask, handLine, hostnameOf, log, shownLink, type MachineName, type Person } from './lem.ts';

export interface Said {
  code: number;
  text: string;
}

async function at(m: MachineName, action: string): Promise<Said> {
  await ask(`${action} ${m}`);
  const all = log(`${m}-lock.txt`);
  const end = /\nexit (\d+)\n$/.exec(all);
  if (end?.[1] === undefined) throw new Error(`${action} ${m}: no exit status in ${all}`);
  return { code: Number(end[1]), text: all.slice(0, end.index) };
}

export const lockStatus = (m: MachineName): Promise<Said> => at(m, 'lock-status');

/** lem lock off on a terminal at the machine, its question answered yes. */
export const lockOffAt = (m: MachineName): Promise<Said> => at(m, 'lock-off');

export const damageLock = (m: MachineName): Promise<Said> => at(m, 'damage-lock');

/** 'joining': on, but it holds no chain yet and lets nobody in. */
export async function lockOf(m: MachineName): Promise<'on' | 'off' | 'joining' | 'unreadable'> {
  const { text } = await lockStatus(m);
  const word = /^lock: (.*)$/m.exec(text)?.[1] ?? '';
  if (word === 'on') return 'on';
  if (word.startsWith('off')) return 'off';
  if (word.startsWith('on,')) return 'joining';
  if (word.startsWith('cannot be read')) return 'unreadable';
  throw new Error(`lem lock status on ${m} says: ${text}`);
}

const ADDING = /^(Add machine|Add this machine\?|Lock could not be checked)$/;

/** Machine m's line, made in the Add machine dialog, run there, and Add pressed. */
export async function runLine(page: Page, m: MachineName): Promise<Locator> {
  await page.goto(`${D}/machines`);
  await page.getByRole('button', { name: 'Add machine' }).first().click();
  const dialog = page.getByRole('dialog', { name: ADDING });
  const line = dialog.locator('code', { hasText: 'lem1_' });
  await expect(line).toBeVisible();
  await handLine(m, /lem1_[A-Za-z0-9_-]{43}/.exec((await line.textContent()) ?? '')?.[0] ?? '');
  await pressAdd(dialog);
  return dialog;
}

/**
 * Adds these machines, a first, to the account signed in here, as enroll.spec.ts tests it. All three wait
 * for it.
 */
export async function addMachines(page: Page, which: readonly MachineName[]): Promise<void> {
  await expect.poll(() => shownLink('a'), { timeout: 60_000, message: "machine a's link" }).not.toBeNull();
  await page.goto(shownLink('a') ?? '');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('heading', { name: `Added ${hostnameOf('a')}` })).toBeVisible({ timeout: 60_000 });
  for (const m of which.slice(1)) await addMachine(page, m);
  await allOnline(page, undefined, which.map((m) => MACHINES[m]));
}

/** The machine that ran the dialog's line has answered: it is added at the press. */
export async function pressAdd(dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: 'Add', exact: true }).click({ timeout: 60_000 });
}

/** who: to confirm with, where the sign-in is no longer recent. */
export async function addMachine(page: Page, m: MachineName, who?: Person): Promise<void> {
  await page.goto(`${D}/machines`);
  await page.getByRole('button', { name: 'Add machine' }).first().click();
  const dialog = page.getByRole('dialog', { name: ADDING });
  const line = dialog.locator('code', { hasText: 'lem1_' });
  const confirm = dialog.getByRole('button', { name: "Confirm it's you" });
  await expect(line.or(confirm)).toBeVisible();
  if (who !== undefined && (await confirm.isVisible())) {
    await confirm.click();
    await page.locator(`button[data-sub="${who}"]`).click();
  }
  await expect(line).toBeVisible();
  await handLine(m, /lem1_[A-Za-z0-9_-]{43}/.exec((await line.textContent()) ?? '')?.[0] ?? '');
  await pressAdd(dialog);
  await expect(dialog.getByText('Added to your machines')).toBeVisible({ timeout: 60_000 });
}
