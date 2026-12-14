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

// Machine c sits behind a router that carries nothing to the browser, so every connection is
// relayed. With its UDP blocked only a relay of the machine's own over TCP 443 works, which
// 'auto' reaches by falling back to relay only after 15 s. Either way 'auto' must open within
// AUTO_OPEN_MS.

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
  showPane,
  tab,
  typeIn,
} from '../lib/lem.ts';
import type { Page } from '@playwright/test';

/** The fallback's 15 s plus the relay-only attempt. */
const AUTO_OPEN_MS = 25_000;

/** Reopens UDP only once the page is gone and its allocations given back: a retransmitted
 * Allocate reaching coturn after its connection closed is held by nobody for 2 min, which the
 * next spec's relayIdle would wait out. */
async function udpOpenAfter(page: Page, handle: string): Promise<void> {
  await page.goto('about:blank').catch(() => {});
  await expect
    .poll(() => relayHeld(handle), { timeout: 30_000, intervals: [500] })
    .toBe(0)
    .catch(() => {});
  await ask('udp-open c');
}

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
      // Timed from when the tab is in the workspace; a separate open would cost the lane a second
      // permit and TURN credential.
      const making = createTerminal(page, m);
      making.catch(() => {});
      await expect(page).toHaveURL(new RegExp(`^${D}/workspaces?$`), { timeout: 45_000 });
      const start = Date.now();
      const t = await making;
      const ms = Date.now() - start;
      const path = await tab(page, t).getAttribute('data-path');
      console.log(`MEASURE nat: ${browserName}, machine c's UDP ${udp}: the auto tab opened over ${path} after ${ms} ms`);
      expect(ms, `the auto tab opened within ${AUTO_OPEN_MS} ms`).toBeLessThanOrEqual(AUTO_OPEN_MS);
      expect(path, 'no direct path exists to machine c').toBe('relay');
      await showPane(page, t);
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
    const t = await createTerminal(page, m, undefined, { wait: false });
    const start = Date.now();
    await relayOnly(page, t);
    await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    await expect(tab(page, t)).toHaveAttribute('data-path', 'relay');
    console.log(`MEASURE nat: ${browserName}, machine c's UDP blocked: relay only opened ${Date.now() - start} ms after the click`);
    await showPane(page, t);
    await typeIn(page, await resourceFrame(page, t), 'echo relay-only-ok\r', 'relay-only-ok');
  } finally {
    await udpOpenAfter(page, handle);
  }
});
