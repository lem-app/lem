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
// restoring it connects only the panes shown, not every pane in it. Another
// user's browser never sees it. The endpoint's own controls (401, another
// user's document, sizes, stale revisions, Origin) are SECURE: tests in
// internal/cp/workspace and internal/cp/server.

import path from 'node:path';
import { test, expect, SECURE } from '../lib/fixtures.ts';
import {
  D,
  MACHINES,
  asPage,
  createTerminal,
  docRefs,
  go,
  machineId,
  machines,
  permitRequests,
  resourceFrame,
  signIn,
  sleep,
  tab,
  typeIn,
  uniq,
  workspace,
  workspaceDoc,
} from '../lib/lem.ts';

test('a workspace made in one browser is there in a fresh one of the same user; restoring it connects only the pane shown', async ({ browser }) => {
  test.setTimeout(180_000);
  const one = await (await browser.newContext()).newPage();
  await signIn(one);
  const m = await machineId(one, 'a');
  const t1 = await createTerminal(one, m);
  const t2 = await createTerminal(one, m);
  // Written to the control plane (debounced), version 2: t1 in the first
  // workspace, t2 in a workspace of its own after it.
  await expect.poll(async () => docRefs((await workspaceDoc(one)).state), { timeout: 15_000 }).toEqual([t1.id, t2.id]);
  const doc = (await workspaceDoc(one)).state;
  expect(doc.v === 2 ? doc.workspaces.length : 0).toBe(2);

  // A second browser (nothing shared but the user): the same workspaces,
  // the first one shown.
  const ctx = await browser.newContext();
  const two = await ctx.newPage();
  const permits = permitRequests(two);
  await signIn(two, 'alice', '/workspace');
  await expect(two.locator('[data-ws-entry]')).toHaveCount(2);
  await expect(tab(two, t1)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  await expect(tab(two, t2)).toHaveCount(0);
  await two.waitForTimeout(2000);
  expect(permits, 'one connection, for the pane shown: none for the workspace not shown').toHaveLength(1);

  // A reload restores it again, with no connection more than the one shown.
  await two.reload();
  await expect(tab(two, t1)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  await expect(tab(two, t2)).toHaveCount(0);
  await two.waitForTimeout(2000);
  expect(permits).toHaveLength(2);
  await ctx.close();
  await one.context().close();
});

test('[secure] another user never sees the workspace', async ({ browser }) => {
  const one = await (await browser.newContext()).newPage();
  await signIn(one);
  const t = await createTerminal(one, await machineId(one, 'a'));
  await expect.poll(async () => docRefs((await workspaceDoc(one)).state), { timeout: 15_000 }).toEqual([t.id]);
  const two = await (await browser.newContext()).newPage();
  await signIn(two, 'bob', '/workspace');
  await expect(workspace(two).getByRole('button', { name: 'Empty pane', exact: true })).toBeVisible();
  await expect(tab(two, t), `${SECURE} bob was shown alice's workspace`).toHaveCount(0);
  expect(docRefs((await workspaceDoc(two)).state), `${SECURE} bob's document has alice's pane`).not.toContain(t.id);
  // Bob's page wrote nothing over alice's.
  expect(docRefs((await workspaceDoc(one)).state)).toEqual([t.id]);
  await one.context().close();
  await two.context().close();
});

// Renaming against the real engine and control plane (docs/design/
// dashboard-workspace.md §3, rename): a terminal from its pane's More menu
// (terminal.rename, done by its engine) and its machine from its page (the
// control plane's alias). The tab, the inventory and the frame follow; the
// terminal's connection is the same one and still answers.
test('a terminal and its machine renamed: the engine and the control plane keep the new names, the open tab follows, nothing reconnects', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const m = await machineId(page, 'a');
  const t = await createTerminal(page, m);
  const permits = permitRequests(page);
  const f = await resourceFrame(page, t);
  const wb = workspace(page);

  const renamed = uniq('logs');
  await wb.getByRole('button', { name: `More: ${t.label}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename terminal' });
  const name = dialog.getByRole('textbox', { name: 'Name' });
  await expect(name).toHaveValue(t.label);
  await name.fill(renamed);
  await name.press('Enter');
  await expect(dialog).toBeHidden({ timeout: 45_000 });
  // The pane's name says the terminal and its machine.
  await expect(wb.getByRole('button', { name: `${renamed} on ${MACHINES.a}`, exact: true })).toBeVisible();
  await expect(wb.locator(`iframe[title="Terminal: ${renamed}"]`)).toHaveCount(1);
  const r = await page.request.get(`${D}/v1/machines/${m}/resources`, { headers: await asPage(page) });
  const listed = ((await r.json()) as { resources: { ref: { id: string }; label: string }[] }).resources;
  expect(listed.find((x) => x.ref.id === t.id)?.label).toBe(renamed);
  await expect(tab(page, t)).toHaveAttribute('data-status', 'open');
  await typeIn(page, f, 'echo still-$((40+2))\r', 'still-42');
  expect(permits, 'no new connection for the renamed terminal').toHaveLength(0);

  // The machine: renamed from its page, and back at the end (the other
  // specs find it by name).
  const headers = { Origin: D, ...(await asPage(page)) };
  try {
    await go(page, `/machines/${m}`);
    await page.getByRole('button', { name: 'Rename', exact: true }).click();
    const md = page.getByRole('dialog', { name: 'Rename machine' });
    const mname = md.getByRole('textbox', { name: 'Name' });
    await expect(mname).toHaveValue(MACHINES.a);
    await mname.fill(MACHINES.b.toUpperCase());
    await expect(md.getByText(`You already have a machine named ${MACHINES.b.toUpperCase()}.`)).toBeVisible();
    await mname.fill(`${MACHINES.a} renamed`);
    await mname.press('Enter');
    await expect(md).toBeHidden();
    await expect(page.getByRole('heading', { name: `${MACHINES.a} renamed`, level: 1 })).toBeVisible();
    expect((await machines(page)).find((x) => x.machine_id === m)?.alias).toBe(`${MACHINES.a} renamed`);
    await go(page, '/workspace');
    await expect(workspace(page).getByRole('button', { name: `${renamed} on ${MACHINES.a} renamed`, exact: true })).toBeVisible();
    // The control plane refuses another machine's name itself.
    const taken = await page.request.post(`${D}/v1/machines/${m}/rename`, { headers, data: { alias: ` ${MACHINES.b} ` } });
    expect(taken.status()).toBe(409);
    expect(((await taken.json()) as { code: string }).code).toBe('alias_taken');
  } finally {
    const back = await page.request.post(`${D}/v1/machines/${m}/rename`, { headers, data: { alias: MACHINES.a } });
    expect(back.status()).toBe(204);
  }
});

test("the not-found page: lem.gg's 404 look, one way home; nothing overflows at 390 or 320 px, and nothing breaks the CSP", async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium', 'once, on Chromium');
  const csp: string[] = [];
  page.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) csp.push(m.text());
  });
  await signIn(page);
  await page.goto(`${D}/no-such-page`);
  const nf = page.getByTestId('not-found');
  await expect(nf.getByRole('heading', { name: 'Page not found', level: 1 })).toBeVisible({ timeout: 20_000 });
  await expect(nf.getByRole('button')).toHaveCount(1);
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await sleep(300);
    const box = await nf.boundingBox();
    if (box === null) throw new Error(`no not-found page at ${width} px`);
    expect(box.x + box.width, `the not-found page is wider than the screen at ${width} px`).toBeLessThanOrEqual(width);
    expect(await page.getByRole('main').evaluate((e) => e.scrollWidth - e.clientWidth), `the page scrolls sideways at ${width} px`).toBeLessThanOrEqual(0);
    await expect(nf.getByRole('button', { name: 'Back to home' })).toBeInViewport();
    if (width !== 320) await page.screenshot({ path: path.resolve(`results/polish-screens/not-found-${width === 1280 ? 'desktop' : width}.png`) });
  }
  expect(csp, 'the not-found page broke the CSP').toEqual([]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await nf.getByRole('button', { name: 'Back to home' }).click();
  await expect(page).toHaveURL(`${D}/`);
});
