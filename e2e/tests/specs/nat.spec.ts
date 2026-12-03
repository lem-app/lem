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

// The first field report of v0.1.0: a phone on a cellular network opened
// a terminal on a VM behind NAT. On 'auto' (the default) it failed twice;
// "Relay only" connected at once. Machine c is that VM: behind its router,
// which carries nothing between its network and the browser, so there is
// no direct path and every connection must be relayed. With its UDP out
// open, the browser's relay reaches it (ADR-0006 §3.6: on 'auto' the
// machine gets STUN only), about 8.4 s after the click (the host's 8 s
// relay wait). With its UDP blocked (TCP out only, as some networks allow),
// only a connection where the machine has a relay of its own works, over
// turns: on 443: the 'auto' attempt failed after 30 s, as in the report,
// until the dashboard fell back to relay only by itself (connection.ts, 11:
// after AUTO_FALLBACK_MS, 15 s). 'auto' must connect in both within the
// time a person waits: AUTO_OPEN_MS.

import { test, expect } from '../lib/fixtures.ts';
import {
  D,
  MACHINES,
  ask,
  createTerminal,
  machineId,
  machines,
  relayHandle,
  relayHeld,
  relayIdle,
  relayOnly,
  resourceFrame,
  signIn,
  tab,
  typeIn,
} from '../lib/lem.ts';
import type { Page } from '@playwright/test';

/** How long an 'auto' tab may take to open on a machine only the relay
 * reaches: the fallback's 15 s, and the relay-only attempt. */
const AUTO_OPEN_MS = 25_000;

/** Machine c's UDP out again, only once the page is gone and the user's
 * allocations given back: an Allocate the machine's turn: client was still
 * retransmitting when UDP came back reached coturn after its connection had
 * closed, and was held by nobody for 2 min (measured), which the next
 * spec's relayIdle waited out. A network that blocks UDP keeps it blocked. */
async function udpOpenAfter(page: Page, handle: string): Promise<void> {
  await page.goto('about:blank').catch(() => {});
  await expect
    .poll(() => relayHeld(handle), { timeout: 30_000, intervals: [500] })
    .toBe(0)
    .catch(() => {});
  await ask('udp-open c');
}

/** Machine c's ID, once it is listed online. */
async function onlineC(page: Page): Promise<string> {
  await expect
    .poll(async () => (await machines(page)).some((x) => x.alias === MACHINES.c && x.status === 'active' && x.online), {
      timeout: 120_000,
      message: 'machine c online',
    })
    .toBe(true);
  return machineId(page, 'c');
}

for (const udp of ['open', 'blocked'] as const) {
  test(`a VM behind NAT out of the browser's reach, its UDP ${udp}: an auto terminal opens over the relay by itself`, async ({ page, browserName }) => {
    test.setTimeout(300_000);
    await signIn(page);
    await relayIdle(page);
    const handle = await relayHandle(page);
    const m = await onlineC(page);
    if (udp === 'blocked') await ask('udp-block c');
    try {
      // Creating it opens its tab ('auto'), timed from when the tab is in
      // the workspace: an open of its own would cost the lane a second
      // permit and TURN credential (see created() in lib/lem.ts).
      const making = createTerminal(page, m);
      making.catch(() => {});
      await expect(page).toHaveURL(`${D}/workspace`, { timeout: 45_000 });
      const start = Date.now();
      const t = await making;
      const ms = Date.now() - start;
      const path = await tab(page, t).getAttribute('data-path');
      console.log(`MEASURE nat: ${browserName}, machine c's UDP ${udp}: the auto tab opened over ${path} after ${ms} ms`);
      expect(ms, `the auto tab opened within ${AUTO_OPEN_MS} ms`).toBeLessThanOrEqual(AUTO_OPEN_MS);
      expect(path, 'no direct path exists to machine c').toBe('relay');
      await tab(page, t).getByRole('button').first().click();
      await typeIn(page, await resourceFrame(page, t), 'echo behind-nat-ok\r', 'behind-nat-ok');
    } finally {
      if (udp === 'blocked') await udpOpenAfter(page, handle);
    }
  });
}

// The control, as in the report: "Relay only" connects at once, UDP or not.
test('a VM behind NAT with its UDP blocked: a relay-only terminal opens', async ({ page, browserName }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await relayIdle(page);
  const handle = await relayHandle(page);
  const m = await onlineC(page);
  await ask('udp-block c');
  try {
    // Relay only at once, as the 'auto' open creating it starts.
    const t = await createTerminal(page, m, undefined, { wait: false });
    const start = Date.now();
    await relayOnly(page, t);
    await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    await expect(tab(page, t)).toHaveAttribute('data-path', 'relay');
    console.log(`MEASURE nat: ${browserName}, machine c's UDP blocked: relay only opened ${Date.now() - start} ms after the click`);
    await tab(page, t).getByRole('button').first().click();
    await typeIn(page, await resourceFrame(page, t), 'echo relay-only-ok\r', 'relay-only-ok');
  } finally {
    await udpOpenAfter(page, handle);
  }
});
