// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Page, Route } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { APP_SHARE, SHARED_APP as APP, asAppGuest, openSharedApp } from '../lib/guest-app.ts';
import { addTerminals, asked, entry, frames, resetTerminals, showWorkspace, storeWorkspaces, suspendedEntries } from '../lib/panes.ts';
import { D, RES, closeConnections, cpState, dropSignaling, open, originOf, resourceFrame, signIn, signOut, since, tab, workspace, type Res } from '../lib/rt.ts';

// The dashboard's caps on a wide page (web/dashboard/src/runtime/caps.ts).
const HARD = 20;
const IDLE_MIN = 30;
// One start's turn after another, once the first ones are used up (web/dashboard/src/runtime/pacing.ts).
const TURN_MS = 60_000 / 7;
const WIDE = { width: 2000, height: 1200 };

const groupsOf = (terms: Res[], per: number): Res[][] => {
  const out: Res[][] = [];
  for (let i = 0; i < terms.length; i += per) out.push(terms.slice(i, i + per));
  return out;
};

// A page with `count` terminals, `per` to a workspace, none shown yet.
async function panes(page: Page, count: number, per: number): Promise<{ terms: Res[]; groups: Res[][] }> {
  await page.setViewportSize(WIDE);
  await signIn(page, 'u1', '/workspace');
  const terms = await addTerminals(page, count);
  const groups = groupsOf(terms, per);
  await storeWorkspaces(page, groups);
  await page.reload();
  return { terms, groups };
}

// Every workspace shown once, in order: a pane is framed when first shown.
async function showAll(page: Page, groups: Res[][]): Promise<void> {
  for (const [w, g] of groups.entries()) {
    await showWorkspace(page, w);
    await expect.poll(() => live(page, g)).toEqual(labels(g));
  }
}

// Shows the workspaces in order until a pane on screen waits its turn. Panes on screen go first, so
// each workspace is left only once it has had its turns.
async function showOneThatWaits(page: Page, groups: Res[][]): Promise<void> {
  const waiting = workspace(page).getByTestId('pane-waiting').first();
  const opened = async (g: Res[]) => (await Promise.all(g.map((t) => tab(page, t).getAttribute('data-status')))).every((s) => s === 'open');
  for (const [w, g] of groups.entries()) {
    await showWorkspace(page, w);
    await expect.poll(() => live(page, g)).toEqual(labels(g));
    await expect.poll(async () => (await waiting.isVisible()) || (await opened(g)), { timeout: 60_000 }).toBe(true);
    if (await waiting.isVisible()) return;
  }
  throw new Error('every pane had its turn');
}

const newWorkspace = (page: Page) => page.getByRole('button', { name: 'New workspace' }).first().click();
const appFramed = async (page: Page) => {
  const origin = await originOf(APP);
  return page.frames().some((f) => f.url().startsWith(origin));
};

test.afterEach(async ({ page }) => {
  await resetTerminals(page);
});

// The panes that hold a frame, by label: a frame's title names its pane.
const live = (page: Page, of: Res[]) =>
  page.evaluate(
    (labels) => {
      const titles = [...document.querySelectorAll('iframe')].map((f) => f.title);
      return labels.filter((l) => titles.some((t) => t.includes(l)));
    },
    of.map((t) => t.label),
  );
const labels = (of: Res[]) => of.map((t) => t.label);

test('a 21st pane suspends the one shown longest ago, showing it resumes it, and going back and forth suspends and resumes nothing', async ({ page }) => {
  test.setTimeout(240_000);
  const { terms, groups } = await panes(page, 21, 3);
  const t0 = Date.now();
  await showAll(page, groups);

  // Twenty-one were framed; twenty are left: all but the first one shown. The list says where
  // it is.
  await expect.poll(() => frames(page)).toBe(HARD);
  expect(await live(page, terms)).toEqual(labels(terms.slice(1)));
  expect(await suspendedEntries(page)).toEqual([0]);
  await expect(entry(page, 0).getByTestId('workspace-suspended')).toHaveText('Suspended');
  // Plain words on the entry: no border of their own.
  expect(await entry(page, 0).getByTestId('workspace-suspended').evaluate((e) => `${e.tagName} ${getComputedStyle(e).borderTopWidth}`)).toBe('SPAN 0px');

  // Shown, it connects again with no click, with a permit of its own. It makes 21, so the pane
  // now shown longest ago gives way: the second workspace's first.
  const before = (await asked(terms.slice(0, 1), t0))[0] ?? 0;
  await showWorkspace(page, 0);
  await expect.poll(async () => (await asked(terms.slice(0, 1), t0))[0], { timeout: 60_000 }).toBeGreaterThan(before);
  await expect.poll(() => suspendedEntries(page)).toEqual([1]);
  expect(await live(page, terms)).toEqual(labels(terms.filter((_, i) => i !== 3)));

  // Back and forth between two workspaces: at no moment is the set of live panes another one.
  await page.evaluate(() => {
    const w = window as unknown as { __sets: Set<string> };
    const read = () =>
      [...document.querySelectorAll('iframe')]
        .map((f) => f.title)
        .sort()
        .join('|');
    w.__sets = new Set([read()]);
    new MutationObserver(() => w.__sets.add(read())).observe(document.body, { childList: true, subtree: true });
  });
  for (let i = 0; i < 8; i++) {
    await showWorkspace(page, i % 2 === 0 ? 6 : 0);
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(3_000);
  expect(await page.evaluate(() => (window as unknown as { __sets: Set<string> }).__sets.size), 'a pane was suspended or resumed while going back and forth').toBe(1);
  expect(await suspendedEntries(page)).toEqual([1]);
  expect(await frames(page)).toBe(HARD);
});

test('showing panes as fast as the page can never puts more than 20 frames on it', async ({ page }) => {
  test.setTimeout(180_000);
  const { groups } = await panes(page, 24, 3);
  await page.evaluate(() => {
    const w = window as unknown as { __most: number };
    w.__most = 0;
    new MutationObserver(() => {
      w.__most = Math.max(w.__most, document.querySelectorAll('iframe').length);
    }).observe(document.body, { childList: true, subtree: true });
  });
  // No wait between presses: a workspace is left before its panes are up.
  for (let round = 0; round < 3; round++) for (let w = 0; w < groups.length; w++) await showWorkspace(page, (w * 3 + round) % groups.length);
  await expect.poll(() => frames(page), { timeout: 30_000 }).toBe(HARD);
  await page.waitForTimeout(2_000);
  const most = await page.evaluate(() => (window as unknown as { __most: number }).__most);
  expect(most, 'the most frames the page had at once').toBe(HARD);
  expect(await frames(page)).toBeLessThanOrEqual(HARD);
});

test('sign-out with panes suspended, waiting and resuming asks for no permit afterwards', { tag: '@security' }, async ({ page }) => {
  test.setTimeout(180_000);
  // Written down as the page asks: a request that waits for a new connection to the control plane is
  // reported after one the page made later.
  await page.addInitScript((d) => {
    if (window.top !== window || location.origin !== d) return;
    const w = window as unknown as { __asked: string[] };
    w.__asked = [];
    const real = window.fetch;
    window.fetch = (input, init) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input, location.href);
      if (pathname === '/auth/logout') w.__asked.push('logout');
      else if (pathname === '/v1/connections') w.__asked.push('permit');
      return real(input, init);
    };
  }, D);
  const { groups } = await panes(page, 24, 3);
  await showAll(page, groups);
  await expect.poll(() => suspendedEntries(page)).toEqual([0, 1]);
  await showOneThatWaits(page, groups);
  await expect.poll(() => frames(page)).toBe(HARD);
  // The next turn comes while the sign-out is under way.
  await page.route('**/auth/logout*', async (route) => {
    await new Promise((r) => setTimeout(r, TURN_MS + 1_500)); // wait-ok: longer than a turn takes to come
    await route.continue();
  });
  await signOut(page);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 30_000 });
  const out = Date.now();
  await page.waitForTimeout(12_000);
  const order = await page.evaluate(() => (window as unknown as { __asked: string[] }).__asked);
  expect(order, 'no logout was sent').toContain('logout');
  expect(order.slice(order.indexOf('logout') + 1), 'a permit was asked for after sign-out').toEqual([]);
  expect(since((await cpState()).connections, out), 'the control plane was asked after sign-out').toEqual([]);
  expect(await frames(page), 'a frame was left, or made, after sign-out').toBe(0);
});

// The page says it is hidden; a headless page is never really so, and its timers are not slowed.
async function hideable(page: Page): Promise<(hidden: boolean) => Promise<void>> {
  await page.context().addInitScript((d) => {
    if (window.top !== window || location.origin !== d) return;
    const w = window as unknown as { __hidden: boolean };
    w.__hidden = false;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (w.__hidden ? 'hidden' : 'visible') });
  }, D);
  return (hidden) =>
    page.evaluate((h) => {
      (window as unknown as { __hidden: boolean }).__hidden = h;
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
}

test('connections that die while the page is hidden: the workspace shown reconnects, a pane elsewhere is suspended until shown', async ({ page }) => {
  test.setTimeout(180_000);
  const setHidden = await hideable(page);
  const { terms, groups } = await panes(page, 2, 1);
  const [away, here] = terms as [Res, Res];
  const t0 = Date.now();
  // Each connected while its workspace is shown: a header says so only for a pane on the page.
  for (const [w, g] of groups.entries()) {
    await showWorkspace(page, w);
    await expect(tab(page, g[0] as Res)).toHaveAttribute('data-status', 'open', { timeout: 60_000 });
  }
  const [awayAsked, hereAsked] = (await asked(terms, t0)) as [number, number];

  await setHidden(true);
  await closeConnections(page);
  // The pane of the workspace shown asks again by itself; the other one does not.
  await expect.poll(async () => (await asked([here], t0))[0], { timeout: 30_000 }).toBeGreaterThan(hereAsked);
  await expect.poll(() => suspendedEntries(page)).toEqual([0]);
  await setHidden(false);
  await page.waitForTimeout(5_000);
  expect(await asked([away], t0), 'the pane elsewhere reconnected on return').toEqual([awayAsked]);
  expect(await frames(page)).toBe(1);

  // Shown, it connects: a first connection, with no click.
  await showWorkspace(page, 0);
  await expect.poll(async () => (await asked([away], t0))[0], { timeout: 30_000 }).toBeGreaterThan(awayAsked);
  expect(await suspendedEntries(page)).toEqual([]);
});

test('signaling lost and back while the page is hidden, with every connection up: nothing is suspended', async ({ page }) => {
  test.setTimeout(120_000);
  const setHidden = await hideable(page);
  const { groups } = await panes(page, 2, 1);
  for (const [w, g] of groups.entries()) {
    await showWorkspace(page, w);
    await expect(tab(page, g[0] as Res)).toHaveAttribute('data-status', 'open', { timeout: 60_000 });
  }
  await setHidden(true);
  // As a control plane that restarts: no connection dies of it.
  await dropSignaling();
  await page.waitForTimeout(6_000);
  expect(await suspendedEntries(page), 'a pane with a working connection was suspended').toEqual([]);
  expect(await frames(page)).toBe(2);
  await setHidden(false);
  await page.waitForTimeout(2_000);
  expect(await suspendedEntries(page)).toEqual([]);
  expect(await frames(page)).toBe(2);
});

// The shared app in one workspace and a terminal in another, shown: the app is away and live.
async function appAway(page: Page): Promise<void> {
  await page.setViewportSize(WIDE);
  await asAppGuest(page);
  // The guest's helper expects every permit request to name the share; here a terminal of the
  // user's own asks too.
  await page.route(`${D}/v1/connections`, async (r: Route) => {
    const body = JSON.parse(r.request().postData() ?? '{}') as Record<string, unknown>;
    delete body.share_id;
    return r.fulfill({ response: await r.fetch({ postData: JSON.stringify(body) }) });
  });
  await page.clock.install();
  await signIn(page);
  await openSharedApp(page);
  await newWorkspace(page);
  await open(page, RES.termA);
  expect(await appFramed(page)).toBe(true);
}

// Half an hour and a little more, a minute at a time: each step runs the timers that are due.
async function idleTime(page: Page): Promise<void> {
  for (let i = 0; i < IDLE_MIN + 1; i++) {
    await page.clock.fastForward(60_000);
    await page.waitForTimeout(100);
  }
}

test('a share revoked while its pane is away: the pane is suspended, and showing it resumes nothing', { tag: '@security' }, async ({ page }) => {
  test.setTimeout(180_000);
  await appAway(page);
  // The owner revokes. The list says so once, and is not read again: what the dashboard knew
  // when it suspended the pane has to be enough.
  let told = 0;
  await page.unroute(`${D}/v1/shared`);
  await page.route(`${D}/v1/shared`, (r: Route) => {
    if (told++ > 0) return;
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ shares: [{ ...APP_SHARE, state: 'revoked' }], invitations_total: 0 }) });
  });
  await page.clock.fastForward(11_000);
  await expect.poll(() => told).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  // The fake control plane knows no shares and would answer a permit request: only the
  // dashboard's own check stands between the pane and a new connection.
  await idleTime(page);
  await expect.poll(() => appFramed(page), { message: 'the app, away for half an hour, kept its frame' }).toBe(false);
  const t0 = Date.now();
  await showWorkspace(page, 0);
  await expect(workspace(page).getByTestId('app-guest-state')).toContainText('Access ended');
  await page.waitForTimeout(5_000);
  expect((await asked([APP], t0))[0], 'a permit was asked for a revoked share').toBe(0);
  expect(await appFramed(page), 'a revoked share was framed again').toBe(false);
  await expect(workspace(page).getByRole('button', { name: 'Resume' })).toHaveCount(0);
});

test('a shared app that never stops sending messages is still suspended after half an hour away, and no other pane in its place', { tag: '@security' }, async ({ page }) => {
  test.setTimeout(180_000);
  await appAway(page);
  const cid = (await cpState()).connections.filter((c) => c.resource === APP.id).at(-1)?.cid ?? '';
  // From the frame's own realm, which an app's script shares: whatever a frame may say.
  const frame = await resourceFrame(page, APP);
  await frame.evaluate(
    ({ d, c }) => {
      let n = 0;
      const say = () => {
        n++;
        for (const m of [
          { v: 1, t: 'content', s: n % 2 === 0 ? 'loaded' : 'loading' },
          { v: 1, t: 'pong' },
          { v: 1, t: 'state', cid: c, s: 'open', path: n % 2 === 0 ? 'relay' : 'direct' },
          { v: 1, t: 'state', cid: c, s: 'disconnected' },
          { v: 1, t: 'shown' },
          { v: 1, t: 'focus_out' },
        ])
          window.parent.postMessage(m, d);
      };
      say();
      setInterval(say, 1_000);
    },
    { d: D, c: cid },
  );
  await idleTime(page);
  await expect.poll(() => appFramed(page), { message: 'its messages kept the shared app live' }).toBe(false);
  expect(await suspendedEntries(page)).toEqual([0]);
  // The terminal, in the workspace shown, is where it was.
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
});
