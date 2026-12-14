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

// coturn's user-quota counts every open allocation of the user, so what a
// page leaves behind or a reconnect overlaps decides whether the next relay
// connection gets the relay.

import { test, expect } from '../lib/fixtures.ts';
import {
  ask,
  bothOnline,
  createTerminal,
  log,
  machineId,
  open,
  permitRequests,
  relayHandle,
  relayHeld,
  relayIdle,
  relayOnly,
  resourceFrame,
  signIn,
  showPane,
  tab,
  typeIn,
  type Res,
} from '../lib/lem.ts';

/** Must match user-quota in deploy/coturn/turnserver.conf. */
const USER_QUOTA = 16;
/** One allocation per end: UDP first, TCP and TLS only when UDP gives none. */
const RELAY_PER_CONNECTION = 2;
/** Not USER_QUOTA / RELAY_PER_CONNECTION: each tab mints TURN credentials
 * twice (its 'auto' start and its relay-only one), and 8 tabs overrun the
 * per-user mint limit, so later specs' connections get refused. */
const RELAY_PANES = 4;

/** Waits for the count to hold for 3 s, so an 'auto' attempt's teardown and
 * this connection's last allocation have both landed. */
async function relaySettled(handle: string): Promise<number> {
  let last = -1;
  let since = Date.now();
  const deadline = Date.now() + 30_000;
  for (;;) {
    const n = relayHeld(handle);
    if (n !== last) {
      last = n;
      since = Date.now();
    } else if (Date.now() - since >= 3_000 || Date.now() > deadline) return n;
    await new Promise((r) => setTimeout(r, 250));
  }
}

test('relay-only tabs: each holds at most 2 relay allocations, and one user holds 4 at once', async ({ page, browserName }) => {
  test.setTimeout(420_000);
  await signIn(page);
  await relayIdle(page);
  const handle = await relayHandle(page);
  const m = await machineId(page, 'a');
  const per: number[] = [];
  const tabs: Res[] = [];
  let held = 0;
  let refused = '';
  for (let i = 0; i < RELAY_PANES; i++) {
    const t = await createTerminal(page, m, undefined, { wait: false });
    await relayOnly(page, t);
    try {
      await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
      await expect(tab(page, t)).toHaveAttribute('data-path', 'relay', { timeout: 30_000 });
    } catch {
      refused = `relay-only tab ${i + 1} did not open (${relayHeld(handle)} allocations held)`;
      break;
    }
    const now = await relaySettled(handle);
    per.push(now - held);
    held = now;
    tabs.push(t);
  }
  const most = Math.max(...per);
  console.log(
    `MEASURE: ${browserName}: relay-only allocations per connection ${per.join(', ')}; ${tabs.length} tabs hold ${held}; ` +
      `so ${Math.floor(USER_QUOTA / most)} relay-only panes at user-quota ${USER_QUOTA}${refused ? `; ${refused}` : ''}`,
  );
  expect(refused, 'every relay-only tab opened').toBe('');
  expect(most, `a relay-only connection holds at most ${RELAY_PER_CONNECTION} allocations`).toBeLessThanOrEqual(RELAY_PER_CONNECTION);
  for (const [i, t] of tabs.entries()) {
    await showPane(page, t);
    await typeIn(page, await resourceFrame(page, t), `echo m3-${i}\r`, `m3-${i}`);
  }
});

// Chromium returns relay allocations on close() but not when the page unloads
// with the connection open (they stay counted for minutes); the frame must
// close it on pagehide.
test('a page closed with a relay-only tab gives its relay allocations back within 5 s', async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page);
  await relayIdle(page);
  // Created on the other page so that this page holds no allocation.
  const other = await page.context().newPage();
  const t = await createTerminal(other, await machineId(other, 'a'));
  await relayOnly(other, t);
  await expect(tab(other, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  await expect(tab(other, t)).toHaveAttribute('data-path', 'relay', { timeout: 30_000 });
  const handle = await relayHandle(page);
  const before = relayHeld(handle);
  expect(before, 'the relay-only tab holds allocations').toBeGreaterThan(0);
  const from = log('coturn.log').length;
  await other.close();
  try {
    await expect
      .poll(() => relayHeld(handle), { timeout: 5_000, intervals: [250], message: 'every allocation given back within 5 s of the page closing' })
      .toBe(0);
  } finally {
    const record = log('coturn.log')
      .slice(from)
      .split('\n')
      .filter((l) => /allocation refreshed, .*lifetime=0|closed \(2nd stage\)/.test(l));
    console.log(`coturn record: ${before} allocations held when the page closed; coturn after it:\n${record.join('\n')}`);
  }
});

// Old allocations are counted off a second after the new ones are asked for,
// so at the quota's edge a reconnect can be refused (486); the dashboard
// retries it once after 2 s.
test('a control-plane restart with two relay-only tabs: both reconnect over the relay', async ({ page }) => {
  test.setTimeout(360_000);
  await signIn(page);
  await relayIdle(page);
  const tabs: Res[] = [];
  for (const m of ['a', 'b'] as const) {
    const t = await createTerminal(page, await machineId(page, m));
    await open(page, t);
    await relayOnly(page, t);
    await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    await expect(tab(page, t)).toHaveAttribute('data-path', 'relay', { timeout: 30_000 });
    tabs.push(t);
  }
  const permits = permitRequests(page);
  const from = log('coturn.log').length;
  const restartAt = new Date().toISOString();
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
      await showPane(page, t);
      await expect(tab(page, t), 'the reconnect got the relay').toHaveAttribute('data-status', 'open', { timeout: 60_000 });
      await expect(tab(page, t)).toHaveAttribute('data-path', 'relay', { timeout: 30_000 });
      await typeIn(page, await resourceFrame(page, t), 'echo relayed-after\r', 'relayed-after');
    }
  } finally {
    // Give the old connections time to release their allocations.
    await page.waitForTimeout(30_000);
    console.log(`coturn record: control restarted at ${restartAt}; ${permits.length} reconnects; coturn after it:\n${record().join('\n')}`);
  }
  await bothOnline(page);
});
