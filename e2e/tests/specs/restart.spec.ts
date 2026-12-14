// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A control-plane restart with a terminal open: the data path is peer to peer, so the terminal keeps working
// while the control plane is down; once it is back, and the machine with
// it, the dashboard reconnects on its own, spending one reconnect, to the
// same tmux session. No click anywhere.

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
    // The CP is down: the page's signaling socket is gone, the connection is not.
    await typeIn(page, f, 'echo during-$BLIP\r', `during-${mark}-${pid}`);
    await expect(tab(page, t)).toHaveAttribute('data-status', 'open');
    expect(permits, 'no reconnect while the control plane is down').toEqual([]);
  } finally {
    await ask('start control');
  }

  // Back: signaling reopens, the machine's engine reconnects, and only then
  // does the dashboard spend its reconnect.
  await expect.poll(() => permits.length, { timeout: 120_000, message: 'the terminal reconnected on its own' }).toBeGreaterThanOrEqual(1);
  await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  await typeIn(page, await resourceFrame(page, t), 'echo after-$BLIP\r', `after-${mark}-${pid}`);
  expect(permits, 'one reconnect, not one per signaling attempt').toHaveLength(1);
  expect(await reconnectsLeft(page, t), 'one reconnect spent').toBe(2);
  await bothOnline(page);
});
