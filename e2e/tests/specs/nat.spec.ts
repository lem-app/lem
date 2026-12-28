// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Machine c sits behind a router that carries nothing to the browser, so every connection is
// relayed. With its UDP blocked only a relay of the machine's own over TCP 443 works, which
// 'auto' reaches by falling back to relay only after 10 s. Either way 'auto' must open within
// AUTO_OPEN_MS, and over the browser's relay within RELAYED_OPEN_MS.

import { test, expect } from '../lib/fixtures.ts';
import {
  D,
  MACHINES,
  ask,
  createTerminal,
  machineId,
  machines,
  relayHandle,
  relayIdle,
  relayOnly,
  resourceFrame,
  signIn,
  showPane,
  tab,
  typeIn,
  udpOpenAfter,
} from '../lib/lem.ts';
import { ASKED_AGAIN } from '../lib/retry-reporter.ts';
import type { Page } from '@playwright/test';

/** The fallback's 10 s plus the relay-only attempt, which took up to 4 s more on a loaded runner. */
const AUTO_OPEN_MS = 18_000;
/** The engine's 3 s wait for a direct path before it takes the relay, and the rest of an opening:
 * up to 5 s on a loaded runner, against about 9 s with the 8 s wait it had before. */
const RELAYED_OPEN_MS = 8_000;

async function onlineC(page: Page): Promise<string> {
  await expect
    .poll(async () => (await machines(page)).some((x) => x.alias === MACHINES.c && x.status === 'active' && x.online), {
      timeout: 120_000,
      message: 'machine c online',
    })
    .toBe(true);
  return machineId(page, 'c');
}

// As the stall leaves it: the page before stays.
async function firstNeverCommits(page: Page, answered: boolean): Promise<() => number> {
  let asked = 0;
  await page.context().route(page.url(), async (r) => {
    if (++asked > 1) return r.fallback();
    if (answered) await r.fetch();
  });
  return () => asked;
}

test('the page comes back from relayIdle though WebKit never commits its navigation, and that is noted', async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', "WebKit's own stall (lib/committed.ts)");
  await signIn(page);
  const at = page.url();
  const asked = await firstNeverCommits(page, true);
  await relayIdle(page);
  expect(page.url()).toBe(at);
  expect(asked()).toBe(2);
  // Taken out again: this stall was planted, and is none for the run's record.
  expect(test.info().annotations.splice(0).map((a) => a.type)).toEqual([ASKED_AGAIN]);
});

test('a navigation that is never answered fails, asked for once', async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', "WebKit's own stall (lib/committed.ts)");
  await signIn(page);
  const at = page.url();
  const asked = await firstNeverCommits(page, false);
  await expect(page.goto(at)).rejects.toThrow('Timeout 10000ms');
  expect(asked()).toBe(1);
});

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
      await expect(page).toHaveURL(new RegExp(`^${D}/workspaces?(?:/|$)`), { timeout: 45_000 });
      const start = Date.now();
      const t = await making;
      const ms = Date.now() - start;
      const path = await tab(page, t).getAttribute('data-path');
      console.log(`MEASURE nat: ${browserName}, machine c's UDP ${udp}: the auto tab opened over ${path} after ${ms} ms`);
      const within = udp === 'open' ? RELAYED_OPEN_MS : AUTO_OPEN_MS;
      expect(ms, `the auto tab opened within ${within} ms`).toBeLessThanOrEqual(within);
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
