// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A browser that is killed gives none of its relay allocations back, and coturn holds one that the
// browser has refreshed for 600 s: a later test would count it, or wait for it. So a test's pages
// close while their browser still runs, and the browser goes once the relay holds nothing.

import { chromium, firefox, webkit, expect, type Browser, type BrowserContext, type TestInfo } from '@playwright/test';
import { ask, asked, relaySessions, sleep } from './lem.ts';

const RELEASE_MS = 30_000;
/** What a cut lost is not coming: only what still can be given back is waited for. */
const RELEASE_AFTER_CUT_MS = 5_000;
/** An Allocate that a block stopped is sent again every 1.6 s at most (pion/turn, maxRtxInterval),
 * though its connection has closed: the first after the block is made for nobody. */
const REPEATED_MS = 2_000;
/** These end one side of a connection, or its way to the relay, before it can give anything back. */
const CUTS = /^(cut|outage|udp-block|stop|restart|reenrol) /;

type CloseOptions = Parameters<BrowserContext['close']>[0];

const leave = (c: BrowserContext, o?: CloseOptions) => Promise.all(c.pages().map((p) => p.close(o)));

/** What is still held when the time is up; nothing once the relay has held nothing for `quiet` ms. */
async function relayEmpties(timeout: number, quiet = 0): Promise<string[]> {
  const deadline = Date.now() + timeout;
  let since = Date.now();
  for (;;) {
    const { held } = relaySessions();
    if (held.size > 0) since = Date.now();
    else if (Date.now() - since >= quiet) return [];
    if (Date.now() > deadline) return [...held];
    await sleep(100);
  }
}

// A browser a test launches itself: its close is the end of its process.
for (const type of [chromium, firefox, webkit]) {
  const launch = type.launch.bind(type);
  type.launch = async (o) => {
    const b = await launch(o);
    const close = b.close.bind(b);
    b.close = async (why) => {
      await Promise.all(b.contexts().map((c) => leave(c)));
      await relayEmpties(RELEASE_MS);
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
      await relayEmpties(RELEASE_MS);
      await close(why);
    };
    return c;
  };
}

/** Closing a context closes its pages at once, and the context itself when the test ends. */
export async function leavesTheRelay(browser: Browser, testInfo: TestInfo, use: () => Promise<void>): Promise<void> {
  const before = asked.length;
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
  const did = asked.slice(before);
  const cut = did.filter((a) => CUTS.test(a));
  let left = await relayEmpties(cut.length > 0 ? RELEASE_AFTER_CUT_MS : RELEASE_MS);
  if (did.includes('udp-block c')) {
    await ask('udp-open c');
    left = await relayEmpties(RELEASE_AFTER_CUT_MS, REPEATED_MS);
  }
  if (left.length > 0) {
    await ask(`relay-cancel ${left.join(' ')}`);
    await relayEmpties(RELEASE_MS);
    console.log(`relay: cancelled what "${testInfo.title}" left (${cut.join(', ') || 'nothing was cut'}): ${left.join(' ')}`);
  }
  await Promise.all(closes.map((close) => close()));
  if (cut.length === 0) expect(left, `relay allocations still held ${RELEASE_MS / 1000} s after the pages of "${testInfo.title}" closed`).toEqual([]);
}
