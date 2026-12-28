// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The list of a machine's agent sessions, which the page asks for with a permit of its own: the
// real control plane and engines, and for an agent what the engine takes for one (e2e/config/agent.sh).

import type { Browser, Page } from '@playwright/test';
import { test, expect } from '../lib/fixtures.ts';
import {
  D,
  MACHINES,
  admissions,
  ask,
  asPage,
  createTerminal,
  go,
  listRequests,
  machineId,
  me,
  onEngineB,
  onSuffix,
  open,
  permitRequests,
  relayHandle,
  resourceFrame,
  restartEngineB,
  signIn,
  signOut,
  startAgent,
  typeIn,
  udpOpenAfter,
  uniq,
  type ListAsk,
  type MachineName,
  type Res,
} from '../lib/lem.ts';
import { hookContext } from '../lib/term-hook.ts';

/** A list that the machine's 6 a minute make wait is no error, and comes within that minute. */
const LIST_MS = 90_000;

const onHome = (page: Page, title: string) =>
  page.getByRole('main').getByRole('list', { name: 'Sessions' }).getByRole('listitem').filter({ hasText: title });
const inSidebar = (page: Page, title: string) =>
  page.getByRole('complementary').getByRole('list', { name: 'Sessions' }).getByRole('listitem').filter({ hasText: title });

/** An agent at work on machine m, started from a browser that is then gone. */
async function agentOn(browser: Browser, m: MachineName): Promise<{ t: Res; title: string }> {
  const context = await browser.newContext();
  await hookContext(context);
  const page = await context.newPage();
  await signIn(page);
  const title = uniq('agent');
  const t = await createTerminal(page, await machineId(page, m));
  await open(page, t);
  await startAgent(page, t, title);
  await context.close();
  return { t, title };
}

const of = (asks: ListAsk[], machine: string) => asks.filter((a) => a.machine === machine);

test('with no pane open, a session is on Home and in the sidebar, by a permit for the list alone', async ({ browser, page }) => {
  test.setTimeout(240_000);
  const { title } = await agentOn(browser, 'a');
  await signIn(page);
  const a = await machineId(page, 'a');
  await page.goto('about:blank');
  const from = Date.now();
  const panes = permitRequests(page);
  const lists = listRequests(page);
  await page.goto(D);
  await expect(onHome(page, title)).toBeVisible({ timeout: LIST_MS });
  await expect(inSidebar(page, title)).toBeVisible();
  expect(panes, 'a permit for a terminal or an app').toEqual([]);
  const cids = of(lists, a).map((l) => l.cid);
  const admitted = admissions('a', from).filter((l) => cids.includes(l.cid));
  expect(admitted.map((l) => [l.action, l.resource, l.outcome])).toEqual([['sessions.list', a, 'admitted']]);
  expect(of(lists, a).filter((l) => l.status === 201)).toHaveLength(1);

  await signOut(page);
  await expect(page.getByRole('link', { name: 'Sign in with Test IdP' })).toBeVisible({ timeout: 10_000 });
  const asked = lists.length;
  await page.reload();
  // wait-ok: that a page of nobody's asks nothing has no event to wait for.
  await page.waitForTimeout(5_000);
  expect(lists.length, 'a list asked for by a signed-out page').toBe(asked);
  expect(page.frames().filter((f) => onSuffix(f.url()))).toEqual([]);
});

test('a machine reached only by the relay lists its sessions over it, on one more request in place of the first', async ({ browser, page }) => {
  test.setTimeout(300_000);
  const { title } = await agentOn(browser, 'c');
  await signIn(page);
  const c = await machineId(page, 'c');
  const handle = await relayHandle(page);
  await ask('udp-block c');
  try {
    await page.goto('about:blank');
    const lists = listRequests(page);
    await page.goto(D);
    await expect(onHome(page, title)).toBeVisible({ timeout: LIST_MS });
    // Past the limit of the minute it waits, and then begins again with a direct one.
    const direct = of(lists, c).filter((l) => l.transport === 'auto' && l.status === 201).map((l) => l.cid);
    const relayed = of(lists, c).filter((l) => l.transport === 'relay');
    expect(relayed.at(-1)?.status).toBe(201);
    expect(relayed.map((l) => l.replaces), 'each relayed one in place of a direct one, once').toEqual(direct);
  } finally {
    await udpOpenAfter(page, handle);
  }
});

test('an engine from before the list is asked nothing, and one the control plane calls too old once', async ({ page }) => {
  test.setTimeout(400_000);
  await signIn(page);
  const a = await machineId(page, 'a');
  const b = await machineId(page, 'b');
  await createTerminal(page, a);
  await createTerminal(page, b);
  await go(page, '/');
  const askedWhile = async (): Promise<ListAsk[]> => {
    await page.goto('about:blank');
    const lists = listRequests(page);
    await page.goto(`${D}/`);
    await expect.poll(() => of(lists, a).some((l) => l.status === 201), { timeout: LIST_MS, message: "machine a's list asked for" }).toBe(true);
    // wait-ok: that machine b is not asked, or not again, has no event to wait for.
    await page.waitForTimeout(10_000);
    await expect(page.getByRole('alert')).toHaveCount(0);
    return of(lists, b);
  };
  await onEngineB(page, b, 'v023', 'lem v0.2.3 (control versions 1 to 7)', async () => {
    expect((await askedWhile()).map((l) => l.status)).toEqual([]);
  });
  await onEngineB(page, b, 'proto12', 'lem-proto12 (control versions up to 12)', async () => {
    expect((await askedWhile()).map((l) => l.status)).toEqual([409]);
  });
});

test('an account with the Agent view turned off asks for no list, and a page that asks all the same is given none', async ({ browser, page }) => {
  test.setTimeout(400_000);
  const { title } = await agentOn(browser, 'b');
  await signIn(page);
  const { user } = await me(page);
  const b = await machineId(page, 'b');
  await expect(onHome(page, title)).toBeVisible({ timeout: LIST_MS });
  await ask(`agent-view off ${user.id}`);
  try {
    await restartEngineB(page, b);
    await page.goto('about:blank');
    const lists = listRequests(page);
    await page.goto(D);
    await expect(page.getByRole('main').getByText(MACHINES.b).first()).toBeVisible({ timeout: 20_000 });
    // wait-ok: that nothing is asked for has no event to wait for.
    await page.waitForTimeout(10_000);
    expect(lists).toEqual([]);
    expect(page.frames().filter((f) => onSuffix(f.url()))).toEqual([]);
    await expect(page.getByRole('heading', { name: 'Sessions' })).toHaveCount(0);

    await page.route(`${D}/v1/me`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...((await response.json()) as object), agent_view: true } });
    });
    await page.reload();
    await expect(page.getByRole('main').getByText(`${MACHINES.b} does not list sessions.`)).toBeVisible({ timeout: LIST_MS });
    expect(of(lists, b).map((l) => l.status), 'the machine itself was asked').toContain(201);
    await expect(page.getByText(title)).toHaveCount(0);
  } finally {
    await page.unroute(`${D}/v1/me`);
    await ask(`agent-view default ${user.id}`);
    await restartEngineB(page, b);
  }
});

test('a list the control plane refuses is not asked for again before its time, and a pane opens and works meanwhile', async ({ browser, page }) => {
  test.setTimeout(240_000);
  const { t } = await agentOn(browser, 'a');
  await signIn(page);
  const a = await machineId(page, 'a');
  const lists = listRequests(page);
  await page.reload();
  await expect.poll(() => of(lists, a).length, { timeout: LIST_MS }).toBeGreaterThan(0);
  const body = of(lists, a)[0]?.request.postDataJSON() as object;
  const headers = { ...(await asPage(page)), Origin: D };
  const post = () => page.request.post(`${D}/v1/connections`, { headers, data: body });
  /** Takes every list still to be had: the seconds until the next, as the control plane says. */
  const left = async () => {
    let r = await post();
    for (let given = 1; r.status() === 201 && given <= 6; given++) r = await post();
    return r.status() === 429 ? Number(r.headers()['retry-after']) : 0;
  };
  // Each comes free a minute after it was given: 20 s are more than a page takes to load and ask.
  // Taken one by one as they come free they would stay spread over the minute, and never leave that.
  const useUp = () =>
    expect.poll(left, { intervals: [35_000], timeout: 90_000, message: 'the lists of this minute are used up' }).toBeGreaterThan(20);
  await page.goto('about:blank');
  await useUp();
  const before = lists.length;
  await page.goto(D);
  const asked = () => of(lists.slice(before), a);
  await expect.poll(() => asked()[0]?.status, { timeout: 30_000 }).toBe(429);
  await expect.poll(() => asked().at(-1)?.status, { timeout: LIST_MS, message: 'asked again, and given' }).toBe(201);
  for (const [i, { notBefore }] of asked().entries()) {
    if (asked()[i]?.status !== 429) continue;
    expect(notBefore, 'the control plane says when').toBeGreaterThan(0);
    // The page may have had the answer a moment before the test did.
    expect(asked()[i + 1]?.at, 'asked again before its time').toBeGreaterThan((notBefore ?? 0) - 500);
  }
  await expect(page.getByRole('alert')).toHaveCount(0);
  await useUp();
  const other = await createTerminal(page, a);
  const mark = uniq('works');
  await typeIn(page, await resourceFrame(page, other), `echo ${mark}\r`, mark);
  await open(page, t);
});
