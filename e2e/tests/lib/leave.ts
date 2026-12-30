// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A browser that is killed gives none of its relay allocations back, and coturn holds one that the
// browser has refreshed for 600 s: a later test would count it, or wait for it. So a test's pages
// close while their browser still runs, and the browser goes once the relay holds nothing.

import { chromium, firefox, webkit, expect, type Browser, type BrowserContext, type TestInfo } from '@playwright/test';
import { ask, asked, log, relaySessions, sleep } from './lem.ts';

const RELEASE_MS = 30_000;
/** What a cut lost is not coming: only what still can be given back is waited for. */
const RELEASE_AFTER_CUT_MS = 5_000;
/** An Allocate that a block stopped is sent again every 1.6 s at most (pion/turn, maxRtxInterval),
 * though its connection has closed: the first after the block is made for nobody. */
const REPEATED_MS = 2_000;
/** Each takes machine c's way to the relay, so that c cannot give back what it holds, and what gives it again. */
const CUTS: Record<string, string> = { 'cut c': 'uncut c', 'outage c': 'uncut c', 'udp-block c': 'udp-open c' };
const MACHINE_C = `remote ${process.env.LEM_E2E_NET}.4:`;

type CloseOptions = Parameters<BrowserContext['close']>[0];

const leave = (c: BrowserContext, o?: CloseOptions) => Promise.all(c.pages().map((p) => p.close(o)));

/** Held when the test began: another's, already failed for it. */
let earlier = new Set<string>();

const lastOf = (session: string, what: string): string =>
  log('coturn.log')
    .split('\n')
    .filter((l) => l.includes(what) && l.endsWith(`(session ${session})`))
    .at(-1) ?? '';

const madeBy = (session: string, at: number) => Date.parse(`${lastOf(session, ' allocation new, ').slice(0, 23)}Z`) <= at;

/** What the test still holds when the time is up; nothing once that has been nothing for `quiet` ms.
 * Where all of it was made by `back`, when a cut ended, the time is short. */
async function relayEmpties({ quiet = 0, back = 0 } = {}): Promise<string[]> {
  const from = Date.now();
  let since = from;
  for (;;) {
    const held = [...relaySessions().held].filter((s) => !earlier.has(s));
    if (held.length > 0) since = Date.now();
    else if (Date.now() - since >= quiet) return [];
    const timeout = held.every((s) => madeBy(s, back)) ? RELEASE_AFTER_CUT_MS : RELEASE_MS;
    if (Date.now() - from > timeout) return held;
    await sleep(100);
  }
}

/** When machine c last had its way to the relay again, after a cut in these. */
function pathBack(did: typeof asked): number {
  return Math.max(0, ...did.flatMap(({ action }, i) => {
    const undo = CUTS[action];
    return undo === undefined ? [] : [did.slice(i).find((a) => a.action === undo)?.done ?? Date.now()];
  }));
}

// A browser a test launches itself: its close is the end of its process.
for (const type of [chromium, firefox, webkit]) {
  const launch = type.launch.bind(type);
  type.launch = async (o) => {
    const b = await launch(o);
    const close = b.close.bind(b);
    b.close = async (why) => {
      await Promise.all(b.contexts().map((c) => leave(c)));
      await relayEmpties();
      await close(why);
    };
    return b;
  };
  const persistent = type.launchPersistentContext.bind(type);
  type.launchPersistentContext = async (dir, o) => {
    const c = await persistent(dir, o);
    const close = c.close.bind(c);
    c.close = async (why) => {
      await leave(c, why);
      await relayEmpties();
      await close(why);
    };
    return c;
  };
}

/** Closing a context closes its pages at once, and the context itself when the test ends. */
export async function leavesTheRelay(browser: Browser, testInfo: TestInfo, use: () => Promise<void>): Promise<void> {
  const before = asked.length;
  earlier = relaySessions().held;
  const closes: (() => Promise<void>)[] = [];
  const end = async (c: BrowserContext, o?: CloseOptions) => {
    // Playwright takes its own as the context closes, when these are gone.
    for (const p of testInfo.errors.length > 0 ? c.pages() : []) {
      const body = await p.ariaSnapshot({ timeout: 5_000 }).catch(String);
      await testInfo.attach(`page at ${p.url()}`, { body, contentType: 'text/plain' });
    }
    await leave(c, o);
  };
  const make = browser.newContext.bind(browser);
  browser.newContext = async (o) => {
    const c = await make(o);
    const close = c.close.bind(c);
    let why: CloseOptions;
    closes.push(() => close(why));
    c.close = async (reason) => {
      why = reason;
      await end(c, reason);
    };
    return c;
  };
  try {
    await use();
  } finally {
    browser.newContext = make;
  }
  await Promise.all(browser.contexts().map((c) => end(c)));
  const back = pathBack(asked.slice(before));
  let left = await relayEmpties({ back });
  if (asked.slice(before).some((a) => a.action === 'udp-block c')) {
    await ask('udp-open c');
    left = await relayEmpties({ back: pathBack(asked.slice(before)), quiet: REPEATED_MS });
  }
  let stuck: string[] = [];
  if (left.length > 0) {
    await ask(`relay-cancel ${left.join(' ')}`);
    stuck = await relayEmpties();
    console.log(`relay: cancelled what "${testInfo.title}" left: ${left.map((s) => lastOf(s, ' closed (2nd stage), ')).join('; ')}`);
  }
  await Promise.all(closes.map((close) => close()));
  expect(stuck, `relay allocations that "${testInfo.title}" left and coturn did not cancel`).toEqual([]);
  // A cut explains what machine c held as it began or took while it lasted, and nothing else.
  const explained = (s: string) => madeBy(s, pathBack(asked.slice(before))) && lastOf(s, ' closed (2nd stage), ').includes(MACHINE_C);
  expect(left.filter((s) => !explained(s)), `relay allocations still held after the pages of "${testInfo.title}" closed`).toEqual([]);
}
