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

// The workspace kept across reloads (docs/design/dashboard-workspace.md §4):
// a reload brings the tabs, the layout and the focus back, and connects only
// the tabs shown; sign-out leaves nothing of it; another user never sees it.
// Then the tab strip's "Add to workspace" picker, and a pane's "+" opening
// a second tab onto one app.

import { expect, test, type Page } from '@playwright/test';
import { D, RES, SECURE, U1, contentFrame, cpState, go, open, originOf, setLayout, signIn, tab, workspace, type Res } from '../lib/rt.ts';

/** Connections made so far, per resource. */
async function made(...rs: Res[]): Promise<number[]> {
  const all = (await cpState()).connections;
  return rs.map((r) => all.filter((c) => c.resource === r.id).length);
}

/** Every kept workspace in D's localStorage. */
const keptKeys = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lem.workspace.')));

/** Shows a tab: its button in the strip. */
const show = (page: Page, r: Res) => tab(page, r).first().getByRole('button').first().click();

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
  expect(await keptKeys(page)).toEqual([`lem.workspace.v1.${U1}`]);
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

  // Closed, a tab is not kept.
  await wb.getByRole('button', { name: `Close ${RES.a1.label}` }).click();
  await page.reload();
  await expect(workspace(page).getByTestId(/^tab-/)).toHaveCount(2);
  await expect(tab(page, RES.a1)).toHaveCount(0);
});

test('a reload elsewhere than the workspace connects nothing until the workspace is shown', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  const before = await made(RES.termA);
  await go(page, '/machines');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await expect(page).toHaveURL(`${D}/machines`);
  await page.waitForTimeout(1500);
  expect(await made(RES.termA)).toEqual(before);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'idle');
  await go(page, '/workspace');
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  expect((await made(RES.termA))[0]).toBe((before[0] ?? 0) + 1);
});

test('a second dashboard tab restores the workspace without breaking the first one', async ({ context, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  const t1 = await context.newPage();
  await signIn(t1);
  await open(t1, RES.a1);
  const c1 = await contentFrame(t1, RES.a1);
  const t2 = await context.newPage();
  await t2.goto(`${D}/workspace`);
  await expect(tab(t2, RES.a1)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await contentFrame(t2, RES.a1);
  // The first tab's connection and app are as they were.
  await expect(tab(t1, RES.a1)).toHaveAttribute('data-status', 'open');
  expect(await c1.evaluate(async () => (await fetch('/whoami?first-tab')).status)).toBe(200);
  // Each writes its own changes, whole: the last one wins.
  await t2.getByRole('button', { name: `Close ${RES.a1.label}` }).click();
  const kept = await t2.evaluate((k) => localStorage.getItem(k), `lem.workspace.v1.${U1}`);
  expect(JSON.parse(kept ?? 'null')).toMatchObject({ v: 1, tabs: [] });
  await expect(tab(t1, RES.a1)).toHaveAttribute('data-status', 'open');
});

test('[secure] sign-out leaves no workspace state, and the next sign-in starts empty', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await open(page, RES.a1);
  await setLayout(page, 'split');
  expect(await keptKeys(page), 'precondition: the workspace is kept').toEqual([`lem.workspace.v1.${U1}`]);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  expect(await keptKeys(page), `${SECURE} sign-out left the workspace in this browser`).toEqual([]);
  await signIn(page, 'u1', '/workspace');
  await expect(workspace(page).getByText('Nothing open yet'), `${SECURE} the workspace came back after sign-out`).toBeVisible();
  await expect(workspace(page).getByTestId(/^tab-/)).toHaveCount(0);
});

test('[secure] another user signing in never sees the first user workspace, and it is removed', async ({ context }) => {
  const p1 = await context.newPage();
  await signIn(p1);
  await open(p1, RES.termA);
  expect(await keptKeys(p1), 'precondition: the workspace is kept').toEqual([`lem.workspace.v1.${U1}`]);
  await p1.close(); // no sign-out
  const p2 = await context.newPage();
  await signIn(p2, 'u2', '/workspace');
  await expect(workspace(p2).getByText('Nothing open yet'), `${SECURE} another user's workspace was shown`).toBeVisible();
  await expect(workspace(p2).getByTestId(/^tab-/)).toHaveCount(0);
  expect(await keptKeys(p2), `${SECURE} the first user's workspace stayed in this browser`).toEqual([]);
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
  const tabs = tab(page, RES.a1);
  await expect(tabs).toHaveCount(2);
  for (const i of [0, 1]) await expect(tabs.nth(i)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  expect((await made(RES.a1))[0]).toBe((before[0] ?? 0) + 1);
  // Side by side: the second (in the pane) on the left, the first on the right.
  await setLayout(page, 'split');
  await workspace(page).getByRole('button', { name: /^Right pane/ }).click();
  await tabs.nth(0).getByRole('button').first().click();
  await expect(workspace(page).getByTestId(`slot-${RES.a1.id}`)).toHaveCount(2);
  for (const i of [0, 1]) await expect(workspace(page).getByTestId(`slot-${RES.a1.id}`).nth(i)).toBeVisible();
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
  await workspace(page).getByRole('button', { name: `Close ${RES.a1.label}` }).first().click();
  await expect(tabs).toHaveCount(1);
  await expect(tabs).toHaveAttribute('data-status', 'open');
  await expect.poll(() => conns().length).toBe(1);
  const left = await contentFrame(page, RES.a1);
  expect(await left.evaluate(async () => (await fetch('/whoami?after-close')).status)).toBe(200);
});
