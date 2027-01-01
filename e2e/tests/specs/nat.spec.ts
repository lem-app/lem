// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Machine c sits behind a router that carries nothing to the browser, so every connection is
// relayed. With its UDP blocked only a relay of the machine's own over TCP 443 works, which
// 'auto' reaches by falling back to relay only after 10 s. Either way 'auto' must open within
// AUTO_OPEN_MS, and the browser's relay be taken within RELAYED_MS of its answer.

import { answeredIn, cpAnswered } from '../lib/answered.ts';
import { test, expect } from '../lib/fixtures.ts';
import {
  D,
  MACHINES,
  ask,
  createTerminal,
  listRequests,
  machineId,
  machines,
  permitRequests,
  relayHandle,
  relayHeldSince,
  relayIdle,
  relayOnly,
  relaySessions,
  resourceFrame,
  signIn,
  showPane,
  tab,
  tapSignaling,
  typeIn,
} from '../lib/lem.ts';
import type { Page } from '@playwright/test';

/** The fallback's 10 s plus the relay-only attempt, which took up to 4 s more on a loaded runner. */
const AUTO_OPEN_MS = 18_000;
/** The engine's half a second for a direct path before it takes the relay, and 2 s for a loaded runner. */
const RELAYED_MS = 2_500;

async function onlineC(page: Page): Promise<string> {
  await expect
    .poll(async () => (await machines(page)).some((x) => x.alias === MACHINES.c && x.status === 'active' && x.online), {
      timeout: 120_000,
      message: 'machine c online',
    })
    .toBe(true);
  return machineId(page, 'c');
}

// What lib/committed.ts goes by before it asks for a page again.
test("the edge's log says which addresses were answered, wholly and since when", async ({ page }) => {
  const at = `${D}/?answered=${Date.now()}`;
  const since = Date.now();
  expect(await cpAnswered(since)).not.toContain(at);
  await page.goto(at);
  await expect.poll(() => cpAnswered(since), { message: 'the line nginx wrote' }).toContain(at);
  const lines = ['1000.000 OK https://a.test/before', '1000.500  https://a.test/cut-short', '1000.500 OK https://a.test/whole?q=1', ''].join('\n');
  expect(answeredIn(lines, 1_000_250)).toEqual(['https://a.test/whole?q=1']);
});

for (const udp of ['open', 'blocked'] as const) {
  test(`a VM behind NAT out of the browser's reach, its UDP ${udp}: an auto terminal opens over the relay by itself`, async ({ page, browserName }) => {
    test.setTimeout(300_000);
    const lists = listRequests(page);
    const { seen } = await tapSignaling(page);
    await signIn(page);
    await relayIdle(page);
    const m = await onlineC(page);
    if (udp === 'blocked') await ask('udp-block c');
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
    expect(ms, `the auto tab opened within ${AUTO_OPEN_MS} ms`).toBeLessThanOrEqual(AUTO_OPEN_MS);
    expect(path, 'no direct path exists to machine c').toBe('relay');
    if (udp === 'open') {
      await Promise.all(lists.map((l) => l.read));
      const own = seen.filter((s) => !lists.some((l) => l.cid === s.cid));
      const at = (type: string) => own.find((s) => s.type === type)?.at ?? NaN;
      const taken = at('connection.established') - at('connection.answer');
      console.log(`MEASURE nat: ${browserName}: the relay was taken ${taken} ms after the browser's answer`);
      expect(taken, `the relay was taken within ${RELAYED_MS} ms of the browser's answer`).toBeLessThanOrEqual(RELAYED_MS);
    }
    await showPane(page, t);
    await typeIn(page, await resourceFrame(page, t), 'echo behind-nat-ok\r', 'behind-nat-ok');
  });
}

// The control, as in the report: "Relay only" connects at once, UDP or not.
test('a VM behind NAT with its UDP blocked: a relay-only terminal opens', async ({ page, browserName }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await relayIdle(page);
  const m = await onlineC(page);
  await ask('udp-block c');
  const t = await createTerminal(page, m, undefined, { wait: false });
  const start = Date.now();
  await relayOnly(page, t);
  await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  await expect(tab(page, t)).toHaveAttribute('data-path', 'relay');
  console.log(`MEASURE nat: ${browserName}, machine c's UDP blocked: relay only opened ${Date.now() - start} ms after the click`);
  await showPane(page, t);
  await typeIn(page, await resourceFrame(page, t), 'echo relay-only-ok\r', 'relay-only-ok');
});

// The browser's relay is then the one over TLS, and the machine reaches it over UDP.
test("the browser's own UDP to the relay dropped: an auto terminal and a relay-only one open over TLS", async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', "only Chromium reaches this run's relay over TLS");
  test.setTimeout(300_000);
  await signIn(page);
  await relayIdle(page);
  const m = await onlineC(page);
  const handle = await relayHandle(page);
  await ask('udp-block browsers');
  try {
    for (const only of [false, true]) {
      const seen = relaySessions(handle).seen;
      const permits = permitRequests(page);
      const start = Date.now();
      const t = await createTerminal(page, m, undefined, { wait: false });
      if (only) await relayOnly(page, t);
      await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
      await expect(tab(page, t)).toHaveAttribute('data-path', 'relay');
      if (!only) expect(permits, 'opened at the first try, not by falling back to relay only').toHaveLength(1);
      console.log(`MEASURE nat: ${browserName}, the browser's UDP dropped: ${only ? 'relay only' : 'auto'} opened after ${Date.now() - start} ms`);
      await typeIn(page, await resourceFrame(page, t), 'echo over-tls-ok\r', 'over-tls-ok');
      expect(relayHeldSince(handle, seen), 'precondition: the relay is what carries it').toBeGreaterThan(0);
    }
  } finally {
    await ask('udp-open browsers');
  }
});
