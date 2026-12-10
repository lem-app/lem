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

// The workspace kept by the control plane, the same on every device
// (docs/design/dashboard-workspace.md §4): a reload brings the tabs, the
// layout and the focus back, and connects only the tabs shown; another
// browser of the same user sees it, and its changes, on focus; two writes
// from two browsers both land; a control plane that cannot be reached leaves
// the workspace working, "Not saved"; sign-out leaves nothing of it in the
// browser, and another user never sees it; a page whose session became
// another user's ends, whether its workspace sync or a connection request
// finds it out first. Then the tab strip's "Add to
// workspace" picker, and a pane's "+" opening a second tab onto one app.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  D,
  RES,
  SECURE,
  U1,
  U2,
  contentFrame,
  cpState,
  dropSignaling,
  go,
  open,
  originOf,
  reconnect,
  setHooks,
  setLayout,
  signIn,
  tab,
  workspace,
  type Res,
} from '../lib/rt.ts';

/** Connections made so far, per resource. */
async function made(...rs: Res[]): Promise<number[]> {
  const all = (await cpState()).connections;
  return rs.map((r) => all.filter((c) => c.resource === r.id).length);
}

interface Stored {
  revision: number;
  state: {
    tabs: { id: string; ref: string; machine_id?: string; kind?: string }[];
    layout: string;
    panes: [string, string];
    focus: number;
  };
}

/** The document the fake CP holds for a user (u1 unless said), or null. */
async function stored(page: Page, user: 'u1' | 'u2' = 'u1'): Promise<Stored | null> {
  const all = (await (await page.request.get(`${D}/__rt/workspaces`)).json()) as Record<string, Stored>;
  return all[user] ?? null;
}

/** Writes the signed-in user's document as another device would (PUT
 * /v1/workspace over the revision there is). */
async function storeAs(page: Page, userId: string, state: Stored['state'] & { v: 1 }): Promise<void> {
  const cur = (await (await page.request.get(`${D}/v1/workspace`, { headers: { 'Lem-User': userId } })).json()) as { revision: number };
  const r = await page.request.put(`${D}/v1/workspace`, {
    headers: { Origin: D, 'Lem-User': userId },
    data: { user_id: userId, revision: cur.revision, state },
  });
  expect(r.status()).toBe(200);
}
/** The resources of the stored tabs, in order. */
const storedRefs = async (page: Page) => (await stored(page))?.state.tabs.map((t) => t.ref) ?? [];

/** Everything of the workspace in D's localStorage. */
const localKeys = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lem.workspace')));

/** Shows a tab: its button in the strip. */
const show = (page: Page, r: Res) => tab(page, r).first().getByRole('button').first().click();

/** The page is hidden and shown again (another tab of the browser, then
 * back): the dashboard reads the workspace again, if it last did 2 s ago or
 * more (runtime/workspace-sync.ts VISIBLE_MS). */
const shownAgain = (page: Page) =>
  page.evaluate(() => {
    for (const v of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }
  });
/** Shows the page again until `done` holds (each time 2 s apart at least). */
async function untilShown(page: Page, done: () => Promise<boolean>): Promise<void> {
  await expect
    .poll(
      async () => {
        await shownAgain(page);
        await page.waitForTimeout(300);
        return done();
      },
      { timeout: 20_000, intervals: [2100] },
    )
    .toBe(true);
}

test('a reload brings the workspace back as it was left, and connects only the tabs shown', async ({ page, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await open(page, RES.termA);
  await open(page, RES.a1);
  await open(page, RES.a2);
  // a2 left, termA right, the focus on the right; a1 in no pane.
  await setLayout(page, 'split');
  await workspace(page).getByRole('button', { name: /^Right pane/ }).click();
  await show(page, RES.termA);
  await expect(workspace(page).getByTestId(`slot-${RES.termA.id}`)).toBeVisible();
  // Stored on the control plane (debounced), and nothing of it in the browser.
  await expect.poll(async () => (await stored(page))?.state.layout).toBe('split');
  await expect.poll(async () => (await stored(page))?.state.focus).toBe(1);
  expect(await storedRefs(page)).toEqual([RES.termA.id, RES.a1.id, RES.a2.id]);
  expect(await localKeys(page)).toEqual([]);
  const before = await made(RES.termA, RES.a1, RES.a2);

  await page.reload();
  await expect(page).toHaveURL(`${D}/workspace`);
  const wb = workspace(page);
  await expect(wb).toHaveAttribute('data-layout', 'split');
  await expect(wb.getByRole('button', { name: 'Right pane (tabs open here)' })).toBeVisible();
  await expect(wb.getByTestId(/^tab-/)).toHaveCount(3);
  for (const r of [RES.termA, RES.a2]) await expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect(tab(page, RES.a1)).toHaveAttribute('data-status', 'idle');
  await expect(tab(page, RES.a1)).toContainText('not connected yet');
  // Named from the inventory: the document has no names.
  await expect(tab(page, RES.a1)).toContainText(RES.a1.label);
  // The strip's order is the one left.
  expect(await wb.getByTestId(/^tab-/).evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')))).toEqual(
    [RES.termA, RES.a1, RES.a2].map((r) => `tab-${r.id}`),
  );
  await page.waitForTimeout(1500);
  const after = await made(RES.termA, RES.a1, RES.a2);
  expect(after.map((n, i) => n - (before[i] ?? 0)), 'one connection per pane, none for the tab in no pane').toEqual([1, 0, 1]);
  expect(page.frames().filter((f) => f.url().endsWith('/__bb/start') || f.url().endsWith('/__bb/term'))).toHaveLength(2);

  // Shown, the third connects, in the focused (right) pane.
  await show(page, RES.a1);
  await expect(tab(page, RES.a1)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await contentFrame(page, RES.a1);
  expect((await made(RES.a1))[0]).toBe((before[1] ?? 0) + 1);
  await expect(wb.getByTestId(`slot-${RES.a1.id}`)).toBeVisible();
  await expect(wb.getByTestId(`slot-${RES.a2.id}`)).toBeVisible();

  // Closed, a tab leaves the document.
  await wb.getByRole('button', { name: `Close ${RES.a1.label}` }).click();
  await expect.poll(() => storedRefs(page)).toEqual([RES.termA.id, RES.a2.id]);
  await page.reload();
  await expect(workspace(page).getByTestId(/^tab-/)).toHaveCount(2);
  await expect(tab(page, RES.a1)).toHaveCount(0);
});

test('a reload elsewhere than the workspace connects nothing until the workspace is shown', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await expect.poll(() => storedRefs(page)).toEqual([RES.termA.id]);
  const before = await made(RES.termA);
  await go(page, '/machines');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await expect(page).toHaveURL(`${D}/machines`);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'idle');
  await page.waitForTimeout(1500);
  expect(await made(RES.termA)).toEqual(before);
  await go(page, '/workspace');
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  expect((await made(RES.termA))[0]).toBe((before[0] ?? 0) + 1);
});

test("another browser of the same user has the workspace, and each picks up the other's changes when shown again", async ({ browser }) => {
  const one = await (await browser.newContext()).newPage();
  await signIn(one);
  await open(one, RES.a1);
  await expect.poll(() => storedRefs(one)).toEqual([RES.a1.id]);

  // A second browser (no storage shared): the workspace is there.
  const two = await (await browser.newContext()).newPage();
  await signIn(two, 'u1', '/workspace');
  await expect(tab(two, RES.a1)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await contentFrame(two, RES.a1);
  // The first one's connection is as it was.
  await expect(tab(one, RES.a1)).toHaveAttribute('data-status', 'open');

  // The second opens a2 (it takes the pane); the first sees it once it has focus.
  await open(two, RES.a2);
  await expect.poll(() => storedRefs(two)).toEqual([RES.a1.id, RES.a2.id]);
  await expect(tab(one, RES.a2)).toHaveCount(0);
  await untilShown(one, async () => (await tab(one, RES.a2).count()) === 1);
  // Its pane follows the document: a2 is shown, and connects; a1 stays connected.
  await expect(tab(one, RES.a2)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect(tab(one, RES.a1)).toHaveAttribute('data-status', 'open');

  // Closed in the second, it closes in the first, with its connection.
  await two.getByRole('button', { name: `Close ${RES.a2.label}` }).click();
  await expect.poll(() => storedRefs(two)).toEqual([RES.a1.id]);
  await untilShown(one, async () => (await tab(one, RES.a2).count()) === 0);
  const origin = await originOf(RES.a2);
  await expect.poll(() => one.frames().filter((f) => f.url() === `${origin}/__bb/start`).length).toBe(0);
  await one.context().close();
  await two.context().close();
});

test('two browsers writing at once: the stale write is refused, merged and written again; both changes land', async ({ browser }) => {
  const one = await (await browser.newContext()).newPage();
  await signIn(one);
  await open(one, RES.termA);
  await expect.poll(() => storedRefs(one)).toEqual([RES.termA.id]);
  const two = await (await browser.newContext()).newPage();
  await signIn(two, 'u1', '/workspace');
  await expect(tab(two, RES.termA)).toHaveCount(1);
  // The second opens a1; the first, not having read that, opens a2.
  await open(two, RES.a1);
  await expect.poll(() => storedRefs(two)).toEqual([RES.termA.id, RES.a1.id]);
  await open(one, RES.a2);
  // Merged into what the second stored: a2 after the tab it followed here.
  await expect.poll(() => storedRefs(one)).toEqual([RES.termA.id, RES.a2.id, RES.a1.id]);
  const puts = (await cpState()).workspace_puts.filter((p) => p.user === 'u1');
  expect(puts.some((p) => !p.stored), 'a write over a stale revision was refused').toBe(true);
  // The first now has a1 too, not connected: it is in no pane there.
  await expect(tab(one, RES.a1)).toHaveCount(1);
  await expect(tab(one, RES.a1)).toHaveAttribute('data-status', 'idle');
  await one.context().close();
  await two.context().close();
});

test('the control plane out of reach: the workspace works, says "Not saved", and is written once it is back', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await expect.poll(() => storedRefs(page)).toEqual([RES.termA.id]);
  await setHooks(page, ['workspace-503']);
  await page.reload();
  // Not read: the page works on, and writes nothing over what is stored.
  await expect(workspace(page).getByTestId('workspace-unsaved')).toBeVisible();
  await expect(workspace(page).getByText('Nothing open yet')).toBeVisible();
  await open(page, RES.a1);
  await expect(workspace(page).getByTestId('workspace-unsaved')).toBeVisible();
  expect(await storedRefs(page)).toEqual([RES.termA.id]);
  // Back: read, merged (what was stored stays), written.
  await setHooks(page, []);
  await expect(workspace(page).getByTestId('workspace-unsaved')).toBeHidden({ timeout: 30_000 });
  await expect.poll(() => storedRefs(page)).toEqual([RES.a1.id, RES.termA.id]);
  await expect(tab(page, RES.termA)).toHaveCount(1);
});

test('[secure] sign-out leaves nothing of the workspace in the browser; signing in again brings it back from the control plane', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await open(page, RES.a1);
  await setLayout(page, 'split');
  await workspace(page).getByRole('button', { name: 'Resources', exact: true }).click();
  expect(await localKeys(page), 'precondition: the rail state is kept here').toEqual([`lem.workspace.rail.v1.${U1}`]);
  await expect.poll(async () => (await stored(page))?.state.layout).toBe('split');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  expect(await localKeys(page), `${SECURE} sign-out left workspace state in this browser`).toEqual([]);
  await signIn(page, 'u1', '/workspace');
  await expect(workspace(page).getByTestId(/^tab-/)).toHaveCount(2);
  await expect(workspace(page)).toHaveAttribute('data-layout', 'split');
});

test('[secure] another user signing in never sees the first user workspace, and it is removed', async ({ context }) => {
  const p1 = await context.newPage();
  await signIn(p1);
  await open(p1, RES.termA);
  await workspace(p1).getByRole('button', { name: 'Resources', exact: true }).click();
  await expect.poll(() => storedRefs(p1)).toEqual([RES.termA.id]);
  expect(await localKeys(p1), 'precondition: the rail state is kept here').toEqual([`lem.workspace.rail.v1.${U1}`]);
  await p1.close(); // no sign-out
  const p2 = await context.newPage();
  await signIn(p2, 'u2', '/workspace');
  await expect(workspace(p2).getByText('Nothing open yet'), `${SECURE} another user's workspace was shown`).toBeVisible();
  await expect(workspace(p2).getByTestId(/^tab-/)).toHaveCount(0);
  expect(await localKeys(p2), `${SECURE} the first user's workspace state stayed in this browser`).toEqual([]);
  // The first user's document is theirs, untouched.
  expect(await storedRefs(p2)).toEqual([RES.termA.id]);
});

test('[secure] the session becoming another user while a page is open: that page ends, and adopts and writes nothing of theirs', async ({ context }) => {
  const p1 = await context.newPage();
  await signIn(p1);
  await open(p1, RES.termA);
  await expect.poll(() => storedRefs(p1)).toEqual([RES.termA.id]);
  // Another user signs in in another tab of this browser (no sign-out
  // here): the cookie is theirs now, and they have a workspace of their own.
  const p2 = await context.newPage();
  await signIn(p2, 'u2', '/');
  const theirs = { v: 1 as const, tabs: [{ id: 'tab_bobbobbob', machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MG', kind: 'app', ref: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A4' }], layout: 'single', panes: ['tab_bobbobbob', ''] as [string, string], focus: 0 };
  await storeAs(p2, U2, theirs);
  const before = await stored(p2, 'u2');
  // The first page reads the workspace again (shown again), naming the user
  // it was built for: refused. It ends here, and says why.
  await untilShown(p1, async () => (await p1.getByRole('link', { name: 'Sign in' }).count()) > 0);
  await expect(p1.getByText('Someone signed in to Lem in another tab or window')).toBeVisible();
  await expect(p1.getByTestId('tab-app_01JDX5Q0Z8K3M4N5P6R7S8T9A4'), `${SECURE} another user's tab shown`).toHaveCount(0);
  // Its frames are gone.
  const origin = await originOf(RES.termA);
  await expect.poll(() => p1.frames().filter((f) => f.url().startsWith(origin)).length).toBe(0);
  // Nothing written: their document as they left it, and the first user's too.
  await p1.waitForTimeout(2500);
  expect(await stored(p2, 'u2'), `${SECURE} the other user's document was written by this page`).toEqual(before);
  expect(await storedRefs(p1)).toEqual([RES.termA.id]);
  const puts = (await cpState()).workspace_puts.filter((p) => p.user === 'u2');
  expect(puts, `${SECURE} a write reached the other user's document`).toHaveLength(1);
});

test('[secure] the session becoming another user while a page is open: a connection it asks for is refused, and the page ends', async ({ context }) => {
  const p1 = await context.newPage();
  await signIn(p1);
  await open(p1, RES.termA);
  // The first page's workspace write has landed before anyone else signs in.
  await expect.poll(() => storedRefs(p1)).toEqual([RES.termA.id]);
  // Another user signs in in another tab of this browser (no sign-out
  // here). The first page is not shown again, so its workspace sync reads
  // nothing: its connection request is what finds it out.
  const p2 = await context.newPage();
  await signIn(p2, 'u2', '/');
  const before = await cpState();
  // The first page reconnects its terminal: the request names the user it
  // was built for (Lem-User), under the other user's cookie.
  await reconnect(p1, RES.termA);
  await expect(p1.getByText('Someone signed in to Lem in another tab or window'), `${SECURE} the page did not end`).toBeVisible();
  await expect(p1.getByRole('link', { name: 'Sign in' }).first()).toBeVisible();
  const origin = await originOf(RES.termA);
  await expect.poll(() => p1.frames().filter((f) => f.url().startsWith(origin)).length, `${SECURE} the frames outlived the page`).toBe(0);
  // Refused once, as for the first user, before the route ran; no permit
  // for the second; and nothing asked again.
  await p1.waitForTimeout(2500);
  const after = await cpState();
  expect(after.user_refusals.slice(before.user_refusals.length), `${SECURE} the refusal`).toEqual([
    expect.objectContaining({ user: 'u2', named: U1, path: '/v1/connections' }),
  ]);
  expect(after.connection_refusals.length, 'refused by the header, before the route').toBe(before.connection_refusals.length);
  expect(after.connections.length, `${SECURE} a permit was made under the other user's session`).toBe(before.connections.length);
});

test('[secure] the session becoming another user, then signaling drops: the page ends, saying why, and never says access was revoked', async ({ context }) => {
  const p1 = await context.newPage();
  await signIn(p1);
  await open(p1, RES.termA);
  await expect.poll(() => storedRefs(p1)).toEqual([RES.termA.id]);
  // Everything the first page says from now on.
  await p1.evaluate(() => {
    const w = window as unknown as { __said: string[] };
    w.__said = [];
    new MutationObserver(() => w.__said.push(document.body.innerText)).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  const p2 = await context.newPage();
  await signIn(p2, 'u2', '/');
  const before = await cpState();
  // The control plane restarts: the first page's socket, opened as the
  // first user, closes; it is opened again under the second user's cookie,
  // naming the first user (?user=), and its terminal checks its machine.
  await dropSignaling();
  await expect(p1.getByText('Someone signed in to Lem in another tab or window'), `${SECURE} the page did not end`).toBeVisible();
  await expect(p1.getByRole('link', { name: 'Sign in' }).first()).toBeVisible();
  const origin = await originOf(RES.termA);
  await expect.poll(() => p1.frames().filter((f) => f.url().startsWith(origin)).length, `${SECURE} the frames outlived the page`).toBe(0);
  const said = await p1.evaluate(() => (window as unknown as { __said: string[] }).__said.join('\n'));
  expect(said, `${SECURE} the page said access was revoked`).not.toContain('Access was revoked.');
  // Refused as for the first user (the socket, or the machine check); no
  // permit under the second user's session.
  await p1.waitForTimeout(2500);
  const after = await cpState();
  const refused = after.user_refusals.slice(before.user_refusals.length);
  expect(refused.length, `${SECURE} nothing was refused`).toBeGreaterThan(0);
  for (const r of refused) expect(r, `${SECURE} the refusal`).toMatchObject({ user: 'u2', named: U1 });
  expect(after.connections.length, `${SECURE} a permit was made under the other user's session`).toBe(before.connections.length);
});

test('a stored workspace whose terminal has ended comes back without that tab, quietly', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signIn(page);
  // Stored on another device: alpha's shell, and a terminal that has ended
  // since (no longer listed), shown in the pane.
  const gone = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ';
  await storeAs(page, U1, {
    v: 1,
    tabs: [
      { id: 'tab_shellaaa', machine_id: RES.termA.machine, kind: 'terminal', ref: RES.termA.id },
      { id: 'tab_endedzzz', machine_id: RES.termA.machine, kind: 'terminal', ref: gone },
    ],
    layout: 'single',
    panes: ['tab_endedzzz', ''],
    focus: 0,
  });
  await page.goto(`${D}/workspace`);
  await expect(tab(page, RES.termA)).toHaveCount(1);
  await expect(page.getByTestId(`tab-${gone}`)).toHaveCount(0, { timeout: 15_000 });
  // The document follows: written without it.
  await expect.poll(() => storedRefs(page)).toEqual([RES.termA.id]);
  await expect(workspace(page).getByTestId('workspace-unsaved')).toHaveCount(0);
  await expect(workspace(page).getByRole('alert')).toHaveCount(0);
  expect(errors).toEqual([]);
  expect((await cpState()).connections.filter((c) => c.resource === gone)).toEqual([]);
});

test('Add to workspace: a picker of what there is; what is open shows its tab', async ({ page }) => {
  await signIn(page);
  await go(page, '/workspace');
  await workspace(page).getByRole('button', { name: 'Add to workspace' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add to workspace' });
  await expect(dialog.getByRole('list', { name: 'alpha' })).toBeVisible();
  await expect(dialog.getByRole('list', { name: 'beta' })).toBeVisible();
  await dialog.getByRole('searchbox', { name: 'Find a terminal or app' }).fill('two');
  await expect(dialog.getByRole('listitem')).toHaveCount(1);
  await dialog.getByRole('button', { name: new RegExp(`^${RES.a2.label}`) }).click();
  await expect(dialog).toBeHidden();
  await expect(tab(page, RES.a2)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  const before = await made(RES.a2);

  await workspace(page).getByRole('button', { name: 'Add to workspace' }).click();
  const open2 = dialog.getByRole('button', { name: new RegExp(`^${RES.a2.label}`) });
  await expect(open2).toContainText('open in a tab');
  await open2.click();
  await expect(dialog).toBeHidden();
  await expect(workspace(page).getByTestId(/^tab-/)).toHaveCount(1);
  expect(await made(RES.a2)).toEqual(before);

  // One Escape closes it, text in the field or not.
  await workspace(page).getByRole('button', { name: 'Add to workspace' }).click();
  await dialog.getByRole('searchbox', { name: 'Find a terminal or app' }).fill('app');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // The ways to make something new stay at its foot.
  await workspace(page).getByRole('button', { name: 'Add to workspace' }).click();
  await dialog.getByRole('button', { name: 'New terminal' }).click();
  await expect(page.getByRole('dialog', { name: 'New terminal' })).toBeVisible();
});

test("a pane's + opens a second tab onto the app: two frames, both serve, one closed leaves the other", async ({ page, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await open(page, RES.a1);
  const before = await made(RES.a1);
  await workspace(page).getByRole('button', { name: `Open ${RES.a1.label} in another tab` }).click();
  // The resource's tabs and slots share its data-testid; each tab is told
  // apart by its own ID, data-tab (docs/design/dashboard-workspace.md §5).
  const tabs = tab(page, RES.a1);
  await expect(tabs).toHaveCount(2);
  // Two tabs of one resource, each its own in the document.
  await expect.poll(() => storedRefs(page)).toEqual([RES.a1.id, RES.a1.id]);
  const [first, second] = (await stored(page))?.state.tabs.map((t) => t.id) ?? [];
  if (first === undefined || second === undefined || first === second) throw new Error('two tab IDs expected');
  const tabOf = (id: string) => workspace(page).locator(`[data-testid="tab-${RES.a1.id}"][data-tab="${id}"]`);
  const slotOf = (id: string) => workspace(page).locator(`[data-testid="slot-${RES.a1.id}"][data-tab="${id}"]`);
  for (const id of [first, second]) await expect(tabOf(id)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  expect((await made(RES.a1))[0]).toBe((before[0] ?? 0) + 1);
  // Side by side: the second (in the pane) on the left, the first on the right.
  await setLayout(page, 'split');
  await workspace(page).getByRole('button', { name: /^Right pane/ }).click();
  await tabOf(first).getByRole('button').first().click();
  for (const id of [first, second]) await expect(slotOf(id)).toBeVisible();
  // Two connection frames on the app's origin, each with the app in it.
  const origin = await originOf(RES.a1);
  const conns = () => page.frames().filter((f) => f.url() === `${origin}/__bb/start`);
  await expect.poll(() => conns().length).toBe(2);
  for (const f of conns()) {
    await expect.poll(() => f.childFrames().length, { timeout: 20_000 }).toBeGreaterThan(0);
    const app = f.childFrames()[0];
    if (!app) throw new Error('no content frame');
    await expect.poll(() => app.evaluate(() => document.getElementById('app')?.textContent ?? '')).toBe(RES.a1.id);
    expect(await app.evaluate(async () => (await fetch('/whoami?both')).status)).toBe(200);
  }
  // One closed: the other still serves.
  await tabOf(first).getByRole('button', { name: `Close ${RES.a1.label}` }).click();
  await expect(tabOf(first)).toHaveCount(0);
  await expect(tabOf(second)).toHaveAttribute('data-status', 'open');
  await expect.poll(() => conns().length).toBe(1);
  const left = await contentFrame(page, RES.a1);
  expect(await left.evaluate(async () => (await fetch('/whoami?after-close')).status)).toBe(200);
});
