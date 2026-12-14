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

import { test, expect } from '../lib/fixtures.ts';
import { ask, bothOnline, createTerminal, machineId, open, permitRequests, reconnectsLeft, resourceFrame, signIn, tab, typeIn } from '../lib/lem.ts';

test('the control plane stops and starts: the open terminal works throughout, reconnects without a click, same shell', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'a'));
  await open(page, t);
  const f = await resourceFrame(page, t);
  const mark = `cp${Date.now() % 1000000}`;
  await typeIn(page, f, `export BLIP=${mark}-$$; echo pid-$BLIP\r`, new RegExp(`pid-${mark}-\\d+`));
  const pid = new RegExp(`pid-${mark}-(\\d+)`).exec(await f.locator('.lem-test-rows').innerText())?.[1];
  expect(pid, 'the shell printed its PID').toBeTruthy();
  expect(await reconnectsLeft(page, t), 'reconnects left, as the connection dialog says').toBe(3);
  const permits = permitRequests(page);

  await ask('stop control');
  try {
    await typeIn(page, f, 'echo during-$BLIP\r', `during-${mark}-${pid}`);
    await expect(tab(page, t)).toHaveAttribute('data-status', 'open');
    expect(permits, 'no reconnect while the control plane is down').toEqual([]);
  } finally {
    await ask('start control');
  }

  // The dashboard spends its reconnect only once the engine is back too.
  await expect.poll(() => permits.length, { timeout: 120_000, message: 'the terminal reconnected on its own' }).toBeGreaterThanOrEqual(1);
  await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  await typeIn(page, await resourceFrame(page, t), 'echo after-$BLIP\r', `after-${mark}-${pid}`);
  expect(permits, 'one reconnect, not one per signaling attempt').toHaveLength(1);
  expect(await reconnectsLeft(page, t), 'one reconnect spent').toBe(2);
  await bothOnline(page);
});
