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

// ADR-0006 H1/H2 with the CP restart of §9.2: one user's two relay-only
// tabs, the control plane restarted, and each tab's automatic reconnect
// must get the relay again under the user's quota (user-quota 8). What
// coturn saw (which old allocation each end gave back, and when; any 486)
// is written to the test's output for the record: with the harness's one
// relay URL the new connections fit even if no old allocation is freed, so
// the record is what tells whether they would with two.

import { test, expect } from '../lib/fixtures.ts';
import { ask, bothOnline, createTerminal, log, machineId, open, permitRequests, resourceFrame, signIn, tab, typeIn, type Res } from '../lib/lem.ts';

test('a control-plane restart with two relay-only tabs: both reconnect over the relay', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  const tabs: Res[] = [];
  for (const m of ['a', 'b'] as const) {
    const t = await createTerminal(page, await machineId(page, m));
    await open(page, t);
    await page.getByRole('button', { name: 'Relay only' }).click();
    await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    await expect(tab(page, t)).toHaveAttribute('data-path', 'relay', { timeout: 30_000 });
    tabs.push(t);
  }
  const permits = permitRequests(page);
  const from = log('coturn.log').length;
  const restartAt = new Date().toISOString();
  // What coturn saw from the restart on, printed whatever the outcome.
  const record = () =>
    log('coturn.log')
      .slice(from)
      .split('\n')
      .filter((l) => /allocation (new|refreshed, .*lifetime=0)|closed \(2nd stage\)|error 486/.test(l));
  try {
    await ask('restart control');
    await expect
      .poll(() => permits.length, { timeout: 120_000, message: 'both tabs reconnected on their own' })
      .toBeGreaterThanOrEqual(2);
    for (const t of tabs) {
      await expect(tab(page, t), 'the reconnect got the relay').toHaveAttribute('data-status', 'open', { timeout: 60_000 });
      await expect(tab(page, t)).toHaveAttribute('data-path', 'relay', { timeout: 30_000 });
      await tab(page, t).getByRole('button').first().click();
      await typeIn(page, await resourceFrame(page, t), 'echo relayed-after\r', 'relayed-after');
    }
    expect(record().filter((l) => l.includes('error 486')), 'no allocation of the reconnects was refused').toEqual([]);
  } finally {
    // Let the old connections' ends give back what they will, then record.
    await page.waitForTimeout(30_000);
    console.log(`H2 record: control restarted at ${restartAt}; ${permits.length} reconnects; coturn after it:\n${record().join('\n')}`);
  }
  await bothOnline(page);
});
