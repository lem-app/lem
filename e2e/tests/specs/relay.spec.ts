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

// The relay's per-user quota in the browsers (ADR-0006 §3.6, H1/H2):
// coturn's user-quota counts every open allocation of the user's, so what a
// page leaves behind, and what a reconnect overlaps, decides whether the
// next relay connection gets the relay. Each spec starts with the user
// holding nothing (relayIdle), whatever earlier specs left. coturn's view
// is printed for the record.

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
  tab,
  typeIn,
  type Res,
} from '../lib/lem.ts';

/** deploy/coturn/turnserver.conf's user-quota, which the harness's coturn runs. */
const USER_QUOTA = 16;
/** ADR-0015 §7.7 (M-3): a relay-only connection holds one allocation per end
 * (UDP first, TCP and TLS only when UDP gives none), so a relay-only user
 * holds USER_QUOTA / 2 panes. Before the fix it was 4 with pion at both ends
 * and 5 with Chromium (2 ends x turn: and turns:, Chromium's turns: twice). */
const RELAY_PER_CONNECTION = 2;
/** M-3's stop rule: a relay-only user holds at least 4 live panes. Not 8
 * (USER_QUOTA / RELAY_PER_CONNECTION, measured once on Chromium, 2026-12-12):
 * each tab costs two connections' TURN credentials (its 'auto' start and its
 * relay-only one), and 8 overran the lane's per-user mint limit
 * (internal/cp/turn MintsPerUser), so later specs' connections were refused. */
const RELAY_PANES = 4;

/** The allocations the handle holds once the count has not moved for 3 s
 * (an 'auto' attempt's closing, this connection's last allocation). */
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

// M-3 (ADR-0015 §7.7), measured: what one relay-only connection costs the
// user's relay quota in this browser, and that one user holds 4 relay-only
// panes at once under user-quota 16, each still answering.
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
    `MEASURE M-3: ${browserName}: relay-only allocations per connection ${per.join(', ')}; ${tabs.length} tabs hold ${held}; ` +
      `so ${Math.floor(USER_QUOTA / most)} relay-only panes at user-quota ${USER_QUOTA}${refused ? `; ${refused}` : ''}`,
  );
  expect(refused, 'every relay-only tab opened').toBe('');
  expect(most, `a relay-only connection holds at most ${RELAY_PER_CONNECTION} allocations`).toBeLessThanOrEqual(RELAY_PER_CONNECTION);
  for (const [i, t] of tabs.entries()) {
    await tab(page, t).getByRole('button').first().click();
    await typeIn(page, await resourceFrame(page, t), `echo m3-${i}\r`, `m3-${i}`);
  }
});

// Chromium gives a peer connection's relay allocations back on close(),
// but not when the page goes away with it open: they stayed counted for
// 2-10 min. The frame closes its connection on pagehide, so both ends
// deallocate at once (the host on the DTLS close).
test('a page closed with a relay-only tab gives its relay allocations back within 5 s', async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page);
  await relayIdle(page);
  // Created on the other page, which opens it there: this page holds nothing.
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
    console.log(`H2 record: ${before} allocations held when the page closed; coturn after it:\n${record.join('\n')}`);
  }
});

// §9.2: a CP restart makes each relay-only tab reconnect once. The old
// connections' allocations are counted off a second after the new ones are
// asked for, so at the quota's edge a reconnect can be refused (486); the
// dashboard tries such a reconnect once more after 2 s (connection.ts, 10).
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
  } finally {
    // Let the old connections' ends give back what they will, then record.
    await page.waitForTimeout(30_000);
    console.log(`H2 record: control restarted at ${restartAt}; ${permits.length} reconnects; coturn after it:\n${record().join('\n')}`);
  }
  await bothOnline(page);
});
