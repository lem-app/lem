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

// The workspace is the control plane's (GET and PUT /v1/workspace, per
// user): made in one browser, it is there in another of the same user, and
// restoring it connects only the tab shown, not every tab in it. Another
// user's browser never sees it. The endpoint's own controls (401, another
// user's document, sizes, stale revisions, Origin) are SECURE: tests in
// internal/cp/workspace and internal/cp/server.

import { test, expect, SECURE } from '../lib/fixtures.ts';
import { createTerminal, machineId, permitRequests, signIn, tab, workspace, workspaceDoc } from '../lib/lem.ts';

test('a workspace made in one browser is there in a fresh one of the same user; restoring it connects only the tab shown', async ({ browser }) => {
  test.setTimeout(180_000);
  const one = await (await browser.newContext()).newPage();
  await signIn(one);
  const m = await machineId(one, 'a');
  const t1 = await createTerminal(one, m);
  const t2 = await createTerminal(one, m);
  // Written to the control plane (debounced), in the strip's order, t2 shown.
  await expect.poll(async () => (await workspaceDoc(one)).state.tabs.map((t) => t.ref), { timeout: 15_000 }).toEqual([t1.id, t2.id]);
  const doc = (await workspaceDoc(one)).state;
  expect(doc.panes[0]).toBe(doc.tabs[1]?.id);

  // A second browser (nothing shared but the user): the same workspace.
  const ctx = await browser.newContext();
  const two = await ctx.newPage();
  const permits = permitRequests(two);
  await signIn(two, 'alice', '/workspace');
  await expect(workspace(two).getByTestId(/^tab-/)).toHaveCount(2);
  await expect(tab(two, t2)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  await expect(tab(two, t1)).toHaveAttribute('data-status', 'idle');
  await expect(tab(two, t1)).toContainText(t1.label);
  await two.waitForTimeout(2000);
  expect(permits, 'one connection, for the tab shown: none for the tab in no pane').toHaveLength(1);

  // A reload restores it again, with no connection more than the one shown.
  await two.reload();
  await expect(tab(two, t2)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  await expect(tab(two, t1)).toHaveAttribute('data-status', 'idle');
  await two.waitForTimeout(2000);
  expect(permits).toHaveLength(2);
  await ctx.close();
  await one.context().close();
});

test('[secure] another user never sees the workspace', async ({ browser }) => {
  const one = await (await browser.newContext()).newPage();
  await signIn(one);
  const t = await createTerminal(one, await machineId(one, 'a'));
  await expect.poll(async () => (await workspaceDoc(one)).state.tabs.map((x) => x.ref), { timeout: 15_000 }).toEqual([t.id]);
  const two = await (await browser.newContext()).newPage();
  await signIn(two, 'bob', '/workspace');
  await expect(workspace(two).getByText('Nothing open yet')).toBeVisible();
  await expect(tab(two, t), `${SECURE} bob was shown alice's workspace`).toHaveCount(0);
  expect((await workspaceDoc(two)).state.tabs.map((x) => x.ref), `${SECURE} bob's document has alice's tab`).not.toContain(t.id);
  // Bob's page wrote nothing over alice's.
  expect((await workspaceDoc(one)).state.tabs.map((x) => x.ref)).toEqual([t.id]);
  await one.context().close();
  await two.context().close();
});
