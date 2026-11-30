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

// Both machines enrol through the real flow, approved on the dashboard's
// enrollment page: machine a interactively (its lem enroll prompts on a
// terminal; the harness types the person's yes after the probe-like check
// of who approved), machines b and c unattended (--expect-issuer and
// --expect-account match the approver; c is behind its NAT). Every later
// spec uses them.

import { appendFileSync, closeSync, constants, openSync, writeSync } from 'node:fs';
import { test, expect } from '../lib/fixtures.ts';
import { D, ENROLL_SESSION, MACHINES, log, machines, signIn, type MachineName } from '../lib/lem.ts';

function enrollCode(m: MachineName): { code: string; fingerprint: string; host: string } {
  const s = log(`${m}-enroll.log`);
  const code = /and type this code:\s+([BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4})/.exec(s)?.[1];
  const fingerprint = /This machine's key fingerprint: ([A-Z2-7]{4}(?:-[A-Z2-7]{4}){4})/.exec(s)?.[1];
  const host = log(`${m}-hostname`).replace('machine hostname:', '').trim();
  if (!code || !fingerprint || !host) throw new Error(`machine ${m}: no code yet\n${s}`);
  return { code, fingerprint, host };
}

test('the machines enrol: approved on the dashboard showing name and key fingerprint, then online', async ({ page }) => {
  await signIn(page);
  for (const m of ['a', 'b', 'c'] as const) {
    const { code, fingerprint, host } = enrollCode(m);
    await page.goto(`${D}/enroll`);
    await page.getByLabel('Code').fill(code);
    await page.getByRole('button', { name: 'Continue' }).click();
    // What the approval page shows: the machine's name and the key
    // fingerprint the machine printed.
    await expect(page.getByText('Machine name')).toBeVisible();
    await expect(page.locator('dd').first()).toHaveText(host);
    await expect(page.getByTestId('key-fingerprint')).toHaveText(fingerprint);
    await expect(page.getByTestId('approver')).toContainText('alice@lem.test');
    await page.getByLabel('Name it').fill(MACHINES[m]);
    await page.getByRole('button', { name: 'Approve' }).click();
    if (m === 'a') {
      // Machine a waits for its person's yes (typed below).
      await expect(page.getByText("Last step: type yes in the machine's terminal.")).toBeVisible();
      await expect(page.getByText(`Waiting for ${MACHINES[m]} to join`)).toBeVisible();
    } else {
      // b and c answer nobody: the page sees each one join and come online.
      await expect(page.getByText(`${MACHINES[m]} has joined and is online.`)).toBeVisible({ timeout: 120_000 });
      await expect(page.getByRole('button', { name: 'Open machine' })).toBeVisible();
    }
  }
  // Machine a's person reads who approved, then types yes.
  await expect.poll(() => log('a-enroll.log'), { timeout: 60_000 }).toMatch(/Approved by an account of https:\/\/idp\.lem\.test[\s\S]*alice@lem\.test \(verified\)[\s\S]*Type yes/);
  // O_WRONLY without O_CREAT: the kernel refuses to create-open a FIFO
  // another user owns in a sticky directory (fs.protected_fifos).
  const fd = openSync('/logs/a-enroll.answer', constants.O_WRONLY);
  writeSync(fd, 'yes\n');
  closeSync(fd);
  for (const m of ['b', 'c'] as const) {
    await expect.poll(() => log(`${m}-enroll.log`), { timeout: 60_000 }).toContain('Enrolled as machine');
    expect(log(`${m}-enroll.log`), `machine ${m} prompts nobody`).not.toContain('Type yes');
  }
  await expect
    .poll(async () => (await machines(page)).filter((x) => x.online && x.status === 'active').map((x) => x.alias).sort(), { timeout: 120_000 })
    .toEqual([MACHINES.a, MACHINES.b, MACHINES.c]);
  // The machine list on the dashboard.
  await page.goto(D);
  const list = page.getByRole('list', { name: 'Machines' });
  for (const m of [MACHINES.a, MACHINES.b, MACHINES.c]) await expect(list.getByRole('listitem').filter({ hasText: m })).toContainText('online');
  appendFileSync('/logs/enrolled', `${Date.now()}\n`);
  // This session approves again in the revoke phase, by then past the
  // 10-minute re-authentication window (ADR-0007 §3.3).
  await page.context().storageState({ path: ENROLL_SESSION });
});
