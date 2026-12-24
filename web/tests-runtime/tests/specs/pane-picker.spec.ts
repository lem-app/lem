// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { entry, frames, layoutSettled, showWorkspace, untilShown } from '../lib/panes.ts';
import { D, RES, closePane, hostLog, open, paneHead, phoneMore, phoneShow, signIn, since, splitOpen, splitPane, tab, workspace, type Res } from '../lib/rt.ts';

interface Cell {
  workspace: number;
  pane?: string;
  away?: number;
}
interface Stored {
  workspaces: { id: string }[];
  panes: { id: string; ref: string }[];
  cells: Cell[];
}

const NONE: Stored = { workspaces: [], panes: [], cells: [] };

async function stored(page: Page): Promise<Stored> {
  const all = (await (await page.request.get(`${D}/__rt/workspaces`)).json()) as Record<string, { state: Stored }>;
  return all.u1?.state ?? NONE;
}

const cellsOf = (s: Stored, w: number) => s.cells.filter((c) => c.workspace === w);

/** Where r has a pane, by the workspace's position: the live one first, then in the order they would be next. */
async function places(page: Page, r: Res): Promise<number[]> {
  const s = await stored(page);
  const id = s.panes.find((p) => p.ref === r.id)?.id;
  return s.cells
    .filter((c) => id !== undefined && c.pane === id)
    .sort((a, b) => (a.away ?? 0) - (b.away ?? 0))
    .map((c) => c.workspace);
}

/** The size the terminal was last given. */
const shellCols = async (): Promise<number> => Number((await hostLog('resize')).filter((l) => l.terminal === RES.termA.id).at(-1)?.cols);

const empty = (page: Page) => workspace(page).getByTestId('empty-pane');
const list = (page: Page) => empty(page).getByRole('list', { name: 'Terminals and apps' });
const row = (page: Page, name: string): Locator => list(page).getByRole('listitem').filter({ hasText: new RegExp(`^${name}$`) });
const card = (page: Page) => workspace(page).getByTestId('pane-elsewhere');
const newWorkspace = (page: Page) => page.getByRole('button', { name: 'New workspace' }).first().click();

const SHELL = 'shellalpha';

/** termA beside a1 in the first workspace; the second, shown, has an empty pane. */
async function two(page: Page): Promise<Stored> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await open(page, RES.termA);
  await splitOpen(page, RES.termA, RES.a1);
  await newWorkspace(page);
  await expect(empty(page)).toBeVisible();
  await expect.poll(async () => (await stored(page)).workspaces.length).toBe(2);
  return stored(page);
}

async function pressRow(page: Page, name: string): Promise<void> {
  await layoutSettled(page);
  await row(page, name).getByRole('button').first().click();
}

async function takeShell(page: Page): Promise<void> {
  await pressRow(page, SHELL);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
  await expect.poll(() => places(page, RES.termA)).toEqual([1, 0]);
}

test('the list leaves out what has a pane here, and says when nothing is left', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await open(page, RES.termA);
  await splitPane(page, RES.termA);
  await expect(list(page).getByRole('listitem')).toHaveText(['app onealpha', 'app twoalpha', 'shellbeta', 'app threebeta', 'New terminal']);
  for (const [r, name] of [[RES.a1, 'app onealpha'], [RES.a2, 'app twoalpha'], [RES.termB, 'shellbeta'], [RES.a3, 'app threebeta']] as const) {
    if ((await empty(page).count()) === 0) await splitPane(page, RES.termA, 'Split down');
    await pressRow(page, name);
    await expect(paneHead(page, r)).toBeVisible();
  }
  await splitPane(page, RES.termA, 'Split down');
  await expect(list(page).getByRole('listitem')).toHaveText(['Nothing else to open.', 'New terminal']);
});

test('the row opens it here on the connection it had; the workspace it was in keeps every cell; Use here brings it back', async ({ page }) => {
  const before = await two(page);
  const narrow = await shellCols();
  const t0 = Date.now();
  await takeShell(page);

  const after = await stored(page);
  const shell = before.panes.find((p) => p.ref === RES.termA.id)?.id;
  expect(cellsOf(after, 0)).toEqual(cellsOf(before, 0).map((c) => (c.pane === shell ? { ...c, away: 1 } : c)));
  expect(after.panes).toEqual(before.panes);
  expect(after.workspaces).toEqual(before.workspaces);
  await expect(card(page)).toHaveCount(0);

  await expect.poll(shellCols).toBeGreaterThan(narrow * 1.5);
  const wide = await shellCols();
  await showWorkspace(page, 0);
  await expect(card(page)).toHaveText('In another workspaceUse here');
  await expect(workspace(page).getByTestId(`slot-${RES.termA.id}`)).toBeHidden();
  // wait-ok: longer than a pane takes to size its terminal, to see that it does not
  await page.waitForTimeout(1000);
  expect(await shellCols(), 'the pane away gave the terminal a size').toBe(wide);
  expect(await frames(page)).toBe(2);

  await card(page).getByRole('button', { name: 'Go to another workspace' }).click();
  await expect(entry(page, 1).locator('[aria-current]')).toHaveCount(1);
  await expect(workspace(page).getByTestId(`slot-${RES.termA.id}`)).toBeVisible();

  await showWorkspace(page, 0);
  await card(page).getByRole('button', { name: 'Use here' }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(workspace(page).getByTestId(`slot-${RES.termA.id}`)).toBeVisible();
  await expect.poll(() => places(page, RES.termA)).toEqual([0, 1]);
  const back = await stored(page);
  expect(cellsOf(back, 0)).toEqual(cellsOf(before, 0));
  expect(cellsOf(back, 1)).toEqual([{ ...cellsOf(after, 1)[0], away: 1 }]);
  await showWorkspace(page, 1);
  await expect(card(page)).toHaveText('In another workspaceUse here');
  expect(since(await hostLog('syn'), t0).filter((l) => l.resource === RES.termA.id)).toEqual([]);
});

test('the icon goes to it where it is, by a press and by the keyboard, and changes no layout', async ({ page }) => {
  const before = await two(page);
  const go = row(page, SHELL).getByRole('button', { name: 'Go to shell +1' });
  await expect(go).toHaveAttribute('title', 'Go to shell +1');
  await go.click();
  await expect(paneHead(page, RES.termA)).toHaveAttribute('data-on', 'true');
  await expect(card(page)).toHaveCount(0);
  await showWorkspace(page, 1);
  await go.focus();
  await page.keyboard.press('Enter');
  await expect(paneHead(page, RES.termA)).toHaveAttribute('data-on', 'true');
  // wait-ok: longer than a change of layout takes to be saved, to see that none was
  await page.waitForTimeout(1500);
  expect(await stored(page)).toEqual(before);
});

test('the live pane closed, it is live where it was before, still connected', async ({ page }) => {
  await two(page);
  await takeShell(page);
  const t0 = Date.now();
  await splitPane(page, RES.termA);
  await closePane(page, RES.termA);
  await expect.poll(() => places(page, RES.termA)).toEqual([0]);
  await expect(row(page, SHELL)).toHaveCount(1);
  await showWorkspace(page, 0);
  await expect(card(page)).toHaveCount(0);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
  expect(since(await hostLog('syn'), t0).filter((l) => l.resource === RES.termA.id)).toEqual([]);
});

test('two browsers have it live in the same workspace, and each follows the other', async ({ browser }) => {
  const one = await (await browser.newContext()).newPage();
  await two(one);
  await takeShell(one);
  const other = await (await browser.newContext()).newPage();
  await other.setViewportSize({ width: 1440, height: 900 });
  await signIn(other, 'u1', '/workspaces');
  await expect(entry(other, 1)).toBeVisible();
  await showWorkspace(other, 0);
  await expect(card(other)).toHaveText('In another workspaceUse here');
  await showWorkspace(one, 0);
  await expect(card(one)).toHaveText('In another workspaceUse here');

  await card(other).getByRole('button', { name: 'Use here' }).click();
  await expect.poll(() => places(other, RES.termA)).toEqual([0, 1]);
  await untilShown(one, async () => (await card(one).count()) === 0);
  await showWorkspace(one, 1);
  await expect(card(one)).toHaveText('In another workspaceUse here');
  await showWorkspace(other, 1);
  await expect(card(other)).toHaveText('In another workspaceUse here');
  await one.context().close();
  await other.context().close();
});

test('on a phone the row and its icon are a finger each, on one line', async ({ page }) => {
  await two(page);
  await page.setViewportSize({ width: 320, height: 640 });
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(1);
  const [opens, goes] = await Promise.all([row(page, SHELL).getByRole('button').first().boundingBox(), row(page, SHELL).getByRole('button', { name: 'Go to shell +1' }).boundingBox()]);
  if (opens === null || goes === null) throw new Error('not drawn');
  expect(opens.height).toBe(44);
  expect(goes.height).toBe(44);
  expect(goes.width).toBe(44);
  expect(goes.x).toBeGreaterThanOrEqual(opens.x + opens.width);
  expect(goes.x + goes.width).toBeLessThanOrEqual(320);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

  await takeShell(page);
  await phoneMore(page).click();
  await page.getByRole('menuitem', { name: 'Workspaces' }).click();
  await page.getByRole('menuitem', { name: /^shell \+1/ }).click();
  await phoneShow(page, RES.termA);
  await expect(card(page)).toHaveText('In another workspaceUse here');
  const back = card(page).getByRole('button', { name: 'Use here' });
  expect((await back.boundingBox())?.height).toBe(44);
  await back.click();
  await expect(card(page)).toHaveCount(0);
  await expect.poll(() => places(page, RES.termA)).toEqual([0, 1]);
});
