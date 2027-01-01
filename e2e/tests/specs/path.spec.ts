// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The path of a terminal on machine c, which sits behind a router that carries nothing to the
// browser until `direct c`: over the relay while there is no other, over a direct path as soon as
// one works, with nothing left on the relay, and over the relay for a wait when the direct one dies.

import { test, expect } from '../lib/fixtures.ts';
import {
  D,
  MACHINES,
  activateFrame,
  ask,
  createTerminal,
  listRequests,
  log,
  machineId,
  machines,
  permitRequests,
  relayHandle,
  relayHeld,
  relayIdle,
  resourceFrame,
  showPane,
  signIn,
  tab,
  tapSignaling,
  typeIn,
  type Res,
} from '../lib/lem.ts';
import type { Frame, Page } from '@playwright/test';

/** Longer than either end lets a path go unanswered before it says disconnected (at most 5 s). */
const WINDOW_MS = 10_000;
/** The longest time without output when a direct path is lost: 2 s of silence, one look and the restart. */
const LOST_MS = 5_000;
/** From the loss of a direct path until the next is tried (directWait in internal/engine/host). */
const WAIT_MS = 30_000;
/** The machine's check every 500 ms, the browser's every 2 s or so and the answers, with room for the
 * page's own traffic. */
const IDLE_RELAY_PACKETS = 60;
/** Chromium and WebKit go on checking the relayed pair a few times by themselves. */
const BROWSERS_OWN_CHECKS = 5;

async function onlineC(page: Page): Promise<string> {
  await expect
    .poll(async () => (await machines(page)).some((x) => x.alias === MACHINES.c && x.status === 'active' && x.online), {
      timeout: 120_000,
      message: 'machine c online',
    })
    .toBe(true);
  return machineId(page, 'c');
}

/** UDP packets so far between machine c and relayed addresses, from it and to it. */
async function onTheRelay(): Promise<[number, number]> {
  await ask('relayed c');
  const n = /^(\d+) (\d+)\n$/.exec(log('c-relayed.log'));
  if (n === null) throw new Error(`no count in ${JSON.stringify(log('c-relayed.log'))}`);
  return [Number(n[1]), Number(n[2])];
}

const screen = async (f: Frame) => (await f.locator('.lem-test-rows').innerText()).replace(/\s/g, '');

let runs = 0;

/** Digits stream from the shell and letters are typed into it, both all through `during`. Every
 * one arrives once and in order. Returns the longest time in which the page got nothing. */
async function bothWaysThrough(page: Page, f: Frame, during: () => Promise<void>): Promise<number> {
  const run = `r${++runs}x`;
  await typeIn(
    page,
    f,
    `clear; stty -echo; ((n=0; while [ ! -e /tmp/$$-${run} ]; do printf $((n%10)); n=$((n+1)); sleep 0.05; done; echo; echo sent-${run}-$n-) & ` +
      `read -r l; touch /tmp/$$-${run}; wait; echo got-$l-); stty echo\r`,
    /0123456789/,
  );
  await activateFrame(page, f);
  await f.evaluate(() => {
    const w = window as unknown as { quiet: { last: number; longest: number; timer: number } };
    const rows = document.querySelector('.lem-test-rows');
    let text = '';
    w.quiet = { last: performance.now(), longest: 0, timer: 0 };
    w.quiet.timer = window.setInterval(() => {
      const now = performance.now();
      if (rows !== null && rows.textContent !== text) {
        text = rows.textContent;
        w.quiet.last = now;
      }
      w.quiet.longest = Math.max(w.quiet.longest, now - w.quiet.last);
    }, 20);
  });
  let typed = '';
  let done = false;
  const work = during().finally(() => (done = true));
  work.catch(() => {});
  while (!done) {
    const key = String.fromCharCode(97 + (typed.length % 26));
    await page.keyboard.type(key, { delay: 25 });
    typed += key;
  }
  await work;
  const longest = await f.evaluate(() => {
    const w = window as unknown as { quiet: { longest: number; timer: number } };
    clearInterval(w.quiet.timer);
    return Math.round(w.quiet.longest);
  });
  await page.keyboard.press('Enter');
  await expect.poll(() => screen(f), { timeout: 30_000, message: 'the shell to end the stream' }).toMatch(/got-[a-z]*-/);
  const got = await screen(f);
  expect(/got-([a-z]*)-/.exec(got)?.[1], 'the keys as the shell read them').toBe(typed);
  const sent = new RegExp(`(\\d+)sent-${run}-(\\d+)-`).exec(got);
  expect(sent?.[1], 'the digits as the page got them').toBe('0123456789'.repeat(200).slice(0, Number(sent?.[2])));
  return longest;
}

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    for (const name of ['c-engine.log', 'coturn.log']) await testInfo.attach(name, { body: log(name), contentType: 'text/plain' });
  }
  // A connection still open would begin a restart as its path goes, and the machine would look for this
  // browser on the relay for 30 s, into the next test's count.
  await page.goto('about:blank');
  await ask('nodirect c');
  await ask('delay c 0');
});

test('a terminal works over the relay, moves to a direct path that opens later and leaves the relay, comes back to it when that path dies, and is on a direct path again after a wait', async ({
  page,
  browserName,
}) => {
  test.setTimeout(240_000);
  const lists = listRequests(page);
  const { seen } = await tapSignaling(page);
  await signIn(page);
  await relayIdle(page);
  const t = await createTerminal(page, await onlineC(page));
  const path = tab(page, t);
  await expect(path).toHaveAttribute('data-path', 'relay');
  const f = await resourceFrame(page, t);
  // Not those of the page's lists of agent sessions, which come and go by themselves.
  const signalled = async (type: string) => {
    await Promise.all(lists.map((l) => l.read));
    return seen.filter((s) => s.type === type && !lists.some((l) => l.cid === s.cid)).length;
  };
  const restarts = await signalled('connection.restart');
  const opened = await signalled('connection.open');

  const quiet = await bothWaysThrough(page, f, async () => {
    // wait-ok: the assertion is that the relay goes on working.
    await page.waitForTimeout(WINDOW_MS);
  });
  await expect(path).toHaveAttribute('data-path', 'relay');
  const idle = await onTheRelay();
  // wait-ok: a count over a time.
  await page.waitForTimeout(WINDOW_MS);
  const idled = await onTheRelay();
  expect(idled[0] - idle[0], 'packets the machine sent to the relay in an idle window').toBeGreaterThan(0);
  expect(idled[0] - idle[0], 'packets the machine sent to the relay in an idle window').toBeLessThan(IDLE_RELAY_PACKETS);

  let moved = 0;
  const moving = await bothWaysThrough(page, f, async () => {
    await ask('direct c');
    const from = Date.now();
    await expect(path).toHaveAttribute('data-path', 'direct', { timeout: 15_000 });
    moved = Date.now() - from;
  });
  const before = await onTheRelay();
  const direct = await bothWaysThrough(page, f, async () => {
    // wait-ok: the assertion is that nothing comes.
    await page.waitForTimeout(WINDOW_MS);
  });
  const after = await onTheRelay();
  console.log(
    `MEASURE path: ${browserName}: idle on the relay ${idled[0] - idle[0]} packets out, ${idled[1] - idle[1]} in; direct ${moved} ms after the path opened; ` +
      `then ${after[0] - before[0]} out, ${after[1] - before[1]} in; longest without output: relayed ${quiet} ms, moving ${moving} ms, direct ${direct} ms`,
  );
  expect(after[0] - before[0], 'packets the machine sent to the relay after the move').toBe(0);
  expect(after[1] - before[1], 'packets the browser sent over the relay after the move').toBeLessThanOrEqual(BROWSERS_OWN_CHECKS);
  expect(await signalled('connection.restart'), 'no restart up to here').toBe(restarts);

  let lost = 0;
  const gone = await bothWaysThrough(page, f, async () => {
    await ask('nodirect c');
    lost = Date.now();
    await expect(path).toHaveAttribute('data-path', 'relay', { timeout: 40_000 });
  });
  console.log(`MEASURE path: ${browserName}: the direct path died: ${gone} ms without output`);
  expect(gone, 'ms without output').toBeLessThan(LOST_MS);
  expect(await signalled('connection.restart'), 'one restart brought it back').toBe(restarts + 1);

  let back = 0;
  const again = await bothWaysThrough(page, f, async () => {
    // wait-ok: the browser can be on the relay while the restart still takes a direct path.
    await page.waitForTimeout(5_000);
    await ask('direct c');
    // wait-ok: the assertion is that nothing moves it during the wait.
    await page.waitForTimeout(Math.max(0, lost + WAIT_MS - Date.now()));
    await expect(path, 'on the relay until the wait is over').toHaveAttribute('data-path', 'relay');
    await expect(path).toHaveAttribute('data-path', 'direct', { timeout: 30_000 });
    back = Date.now() - lost;
  });
  console.log(`MEASURE path: ${browserName}: direct again ${back} ms after the path died; ${again} ms without output meanwhile`);
  expect(await signalled('connection.restart'), 'no restart to be on the direct path again').toBe(restarts + 1);
  expect(await signalled('connection.open'), 'no new connection was opened').toBe(opened);
});

for (const [when, wait] of [
  ['as soon as it is open', 0],
  ['2.5 s later', 2_500],
] as const) {
  test(`a terminal that opened over the relay, its direct path let through ${when}, moves to it with no key lost`, async ({ page, browserName }) => {
    test.setTimeout(240_000);
    const lists = listRequests(page);
    const { seen } = await tapSignaling(page);
    const own = async (type: string) => {
      await Promise.all(lists.map((l) => l.read));
      return seen.filter((s) => s.type === type && !lists.some((l) => l.cid === s.cid));
    };
    await signIn(page);
    await relayIdle(page);
    const making = createTerminal(page, await onlineC(page));
    making.catch(() => {});
    await expect.poll(async () => (await own('connection.established')).length, { timeout: 45_000, intervals: [50] }).toBe(1);
    // wait-ok: the time the path is not there.
    await page.waitForTimeout(wait);
    const opening = ask('direct c').then(() => Date.now());
    opening.catch(() => {});
    const t = await making;
    const path = tab(page, t);
    await bothWaysThrough(page, await resourceFrame(page, t), async () => {
      await expect(path).toHaveAttribute('data-path', 'direct', { timeout: 15_000 });
    });
    const established = (await own('connection.established'))[0]?.at ?? NaN;
    console.log(`MEASURE path: ${browserName}: a direct path ${(await opening) - established} ms after the terminal opened`);
    const before = await onTheRelay();
    // wait-ok: the assertion is that nothing comes.
    await page.waitForTimeout(5_000);
    expect((await onTheRelay())[0] - before[0], 'packets the machine sent to the relay after the move').toBe(0);
    expect((await own('connection.restart')).length, 'restarts').toBe(0);
    expect((await own('connection.open')).length, 'connections').toBe(1);
  });
}

for (const [when, during] of [['soon after its restart', false], ['during its restart', true]] as const) test(`a direct path that stalls, works again and is lost ${when}: the same connection comes back over the relay, with every key typed meanwhile`, async ({
  page,
  browserName,
}) => {
  test.setTimeout(240_000);
  const lists = listRequests(page);
  const { seen } = await tapSignaling(page);
  await signIn(page);
  await relayIdle(page);
  await ask('direct c');
  const t = await createTerminal(page, await onlineC(page));
  const path = tab(page, t);
  await expect(path).toHaveAttribute('data-path', 'direct', { timeout: 15_000 });
  const f = await resourceFrame(page, t);
  const signalled = async (type: string) => {
    await Promise.all(lists.map((l) => l.read));
    return seen.filter((s) => s.type === type && !lists.some((l) => l.cid === s.cid)).length;
  };
  const opened = await signalled('connection.open');
  const established = await signalled('connection.established');
  const quiet = await bothWaysThrough(page, f, async () => {
    await ask('stall c');
    // wait-ok: the path works for half a second, which is shorter than its restart takes.
    if (during) await page.waitForTimeout(500);
    else await expect.poll(() => signalled('connection.established'), { timeout: 20_000, intervals: [50], message: 'the restart after the stall' }).toBe(established + 1);
    await ask('nodirect c');
    await expect(path).toHaveAttribute('data-path', 'relay', { timeout: 40_000 });
  });
  console.log(`MEASURE path: ${browserName}: the direct path stalled, then died: ${quiet} ms without output`);
  // The first can end on the relay before the direct path is back, and then the second loss is none.
  expect([1, 2], 'a restart for each loss').toContain(await signalled('connection.restart'));
  expect(await signalled('connection.open'), 'no new connection was opened').toBe(opened);
});

// The relay gives one person 16 places. A direct terminal keeps what it took there, and takes another as
// it restarts.
test('eight terminals hold one relay allocation each while direct, and lose their direct path at once: every one comes back over the relay', async ({ page, browserName }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await relayIdle(page);
  const handle = await relayHandle(page);
  await ask('direct c');
  // Or the direct path is there before the browser has asked the relay for anything.
  await ask('delay c 20');
  const c = await onlineC(page);
  const terminals: Res[] = [];
  for (let i = 0; i < 8; i++) {
    const t = await createTerminal(page, c);
    await expect(tab(page, t)).toHaveAttribute('data-path', 'direct', { timeout: 15_000 });
    terminals.push(t);
  }
  const held = relayHeld(handle);
  expect(held, "one for each, and one for the page's list of the machine's sessions").toBeLessThanOrEqual(terminals.length + 1);
  const at = log('coturn.log').length;
  const permits = permitRequests(page);
  await ask('nodirect c');
  const lost = Date.now();
  for (const [i, t] of terminals.entries()) {
    await showPane(page, t);
    await expect(tab(page, t)).toHaveAttribute('data-path', 'relay', { timeout: Math.max(5_000, lost + 40_000 - Date.now()) });
    await typeIn(page, await resourceFrame(page, t), `echo back-${i}\r`, `back-${i}`);
  }
  const refused = log('coturn.log').slice(at).split('\n').filter((l) => l.includes('error 486')).length;
  expect(permits, 'none had to connect anew').toEqual([]);
  console.log(`MEASURE path: ${browserName}: eight direct terminals hold ${held} allocations; back over the relay within ${Date.now() - lost} ms of losing their direct path, ${refused} allocations refused`);
});
