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

// Removing a machine (ADR-0002 §10, §11), the run's last phase: the owner
// removes machine b from its page while a terminal on it is open. The
// terminal closes within seconds, the agent stops with the re-enrol
// message and exit status 3, which lem-agent.service does not restart, and
// the same host enrols again only as a new machine. A second page's terminal
// on the machine is in a signaling blip when the machine is removed (D-1:
// the blip keeps it); it closes within seconds too, ended by its host.

import { test, expect, SECURE } from '../lib/fixtures.ts';
import {
  D, MACHINES, ask, createTerminal, holdSignaling, log, machineId, machines, open, permitRequests, resourceFrame, signIn, tab, typeIn,
} from '../lib/lem.ts';

test('the owner removes a machine with a live terminal; the host stops, and enrols again as a new machine', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  const old = await machineId(page, 'b');
  const t = await createTerminal(page, old);
  await open(page, t);
  await typeIn(page, await resourceFrame(page, t), 'echo before-removal\r', 'before-removal');
  // The second page, in the same sign-in: its own terminal, then a blip.
  const blip = await page.context().newPage();
  const sig = await holdSignaling(blip);
  await blip.goto(D);
  const t2 = await createTerminal(blip, old);
  await open(blip, t2);
  const f2 = await resourceFrame(blip, t2);
  await typeIn(blip, f2, 'echo before-blip\r', 'before-blip');
  const permits = permitRequests(blip);
  sig.drop();
  await typeIn(blip, f2, 'echo in-blip\r', 'in-blip');
  const agentLog = log('b-agent.log').length;
  // The page opens in a new tab here so the terminal's tab stays open.
  const mpage = await page.context().newPage();
  await mpage.goto(`${D}/machines/${old}`);
  const confirm = mpage.getByRole('alertdialog', { name: `Remove ${MACHINES.b}` });
  const removeIt = async () => {
    await mpage.getByRole('button', { name: 'Remove machine' }).click();
    await expect(confirm).toContainText(MACHINES.b);
    await confirm.getByRole('button', { name: `Remove ${MACHINES.b}` }).click();
  };
  let start = Date.now();
  await removeIt();
  // Without a recent sign-in the CP answers reauth_required: the step-up
  // comes back to the machine's page, and the removal is asked again.
  const stepUp = mpage.getByRole('link', { name: 'Confirm it is you' });
  await expect(stepUp.or(mpage.getByRole('list', { name: 'Machines' }))).toBeVisible();
  if (await stepUp.isVisible()) {
    console.log('removal: through the step-up');
    await stepUp.click();
    await mpage.locator('button[data-sub="alice"]').click();
    await expect(mpage).toHaveURL(`${D}/machines/${old}`);
    start = Date.now();
    await removeIt();
  }
  await expect(mpage).toHaveURL(`${D}/`);
  // ADR-0002 §10: healthy, seconds.
  await expect(tab(page, t), `${SECURE} the terminal outlived the removal`).not.toHaveAttribute('data-status', 'open', { timeout: 10_000 });
  console.log(`terminal closed ${Date.now() - start} ms after the removal`);
  // The page in a blip hears nothing from the CP. The agent's exit (4010)
  // ends its connection first, about 300 ms after the removal, so this
  // guards the host, not the dashboard's own check of the machine list
  // (which the vitest [secure] test guards; ADR-0002 notes N.12).
  await expect(tab(blip, t2), `${SECURE} the terminal in a signaling blip outlived the removal`).not.toHaveAttribute('data-status', 'open', {
    timeout: 20_000,
  });
  console.log(`the terminal in a blip closed ${Date.now() - start} ms after the removal`);
  sig.release();
  expect(permits, `${SECURE} a permit was asked for the removed machine`).toEqual([]);
  await blip.close();
  // The agent stopped for good: 4010, the re-enrol message, exit status 3,
  // and the unit (lem-e2e-userd running lem-agent.service) did not restart it.
  await expect.poll(() => log('b-agent.log').slice(agentLog), { timeout: 30_000 }).toContain('exited: exit status 3 (status 3)');
  const after = log('b-agent.log').slice(agentLog);
  expect(after, SECURE).toContain('this machine was removed by its owner');
  expect(after).toContain('not restarting');
  await page.waitForTimeout(3000);
  expect(log('b-agent.log').slice(agentLog).match(/starting \/usr\/local\/bin\/lem agent run/g) ?? [], `${SECURE} the agent was restarted`).toEqual([]);
  const listed = (await machines(page)).find((m) => m.machine_id === old);
  expect(listed?.status).toBe('revoked');
  // The same host enrols again: its state directory moved aside, a new key,
  // a new approval, a new machine.
  const CODE = /and type this code:\s+([BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4})/;
  const before = CODE.exec(log('b-enroll.log'))?.[1] ?? '';
  await ask('reenrol b-agent', 180_000);
  // lem enroll rewrites the log: wait for a code that is not the first one.
  await expect.poll(() => CODE.exec(log('b-enroll.log'))?.[1] ?? before, { timeout: 60_000 }).not.toBe(before);
  const code = CODE.exec(log('b-enroll.log'))?.[1] ?? '';
  await page.goto(`${D}/enroll`);
  if (await page.getByRole('link', { name: 'Confirm it is you' }).isVisible()) {
    await page.getByRole('link', { name: 'Confirm it is you' }).click();
    await page.locator('button[data-sub="alice"]').click();
    await page.goto(`${D}/enroll`);
  }
  await page.getByLabel('Code').fill(code);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Name it').fill(MACHINES.b);
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect.poll(() => log('b-enroll.log'), { timeout: 60_000 }).toContain('Enrolled as machine');
  await expect
    .poll(async () => (await machines(page)).filter((m) => m.alias === MACHINES.b && m.status === 'active' && m.online).map((m) => m.machine_id), { timeout: 90_000 })
    .toHaveLength(1);
  const now = (await machines(page)).find((m) => m.alias === MACHINES.b && m.status === 'active');
  expect(now?.machine_id, 'a new machine, not the removed one').not.toBe(old);
});
