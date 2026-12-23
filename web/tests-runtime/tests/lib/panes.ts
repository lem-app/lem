// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Many panes at once: terminals added to the fake control plane, and a layout stored as another
// device would have left it.

import { expect, type Page } from '@playwright/test';
import { D, RES, U1, cpState, since, workspace, type Res } from './rt.ts';

export const MACHINE = RES.termA.machine;

export async function addTerminals(page: Page, count: number): Promise<Res[]> {
  const r = await page.request.post(`${D}/__rt/terminals`, { data: { machine: MACHINE, count } });
  expect(r.status()).toBe(200);
  return (await r.json()) as Res[];
}

export async function resetTerminals(page: Page): Promise<void> {
  expect((await page.request.post(`${D}/__rt/terminals/reset`)).status()).toBe(204);
}

/** One workspace per group, its panes side by side. */
export async function storeWorkspaces(page: Page, groups: Res[][]): Promise<void> {
  const cur = (await (await page.request.get(`${D}/v1/workspace`, { headers: { 'Lem-User': U1 } })).json()) as { revision: number };
  const terms = groups.flat();
  const paneId = (i: number) => `pane_caps${String(i).padStart(3, '0')}`;
  const cells: { workspace: number; parent?: number; weight: number; split?: string; pane?: string }[] = [];
  let n = 0;
  for (const [w, g] of groups.entries()) {
    if (g.length === 1) {
      cells.push({ workspace: w, weight: 10000, pane: paneId(n++) });
      continue;
    }
    cells.push({ workspace: w, weight: 10000, split: 'row' });
    // Whole numbers that add up to 10000: the last pane takes what the division left.
    const each = Math.floor(10000 / g.length);
    for (let i = 0; i < g.length; i++) cells.push({ workspace: w, parent: 0, weight: i === g.length - 1 ? 10000 - each * i : each, pane: paneId(n++) });
  }
  const put = await page.request.put(`${D}/v1/workspace`, {
    headers: { Origin: D, 'Lem-User': U1 },
    data: {
      user_id: U1,
      revision: cur.revision,
      state: {
        v: 2,
        workspaces: groups.map((_, w) => ({ id: `work_caps${String(w).padStart(3, '0')}` })),
        panes: terms.map((t, i) => ({ id: paneId(i), machine_id: MACHINE, kind: 'terminal', ref: t.id })),
        cells,
      },
    },
  });
  expect(put.status()).toBe(200);
}

export const entry = (page: Page, n: number) => page.locator('[data-ws-entry]').nth(n);

/** On a wide page: the workspace list's nth entry. */
export const showWorkspace = (page: Page, n: number) => entry(page, n).getByRole('button').first().click();

/** Which workspaces the list marks Suspended, by position. */
export const suspendedEntries = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-ws-entry]')].flatMap((e, i) =>
      e.querySelector('[data-testid="workspace-suspended"]') === null ? [] : [i],
    ),
  );

/** The resource frames on the page: one for each live pane. */
export const frames = (page: Page) => page.evaluate(() => document.querySelectorAll('iframe').length);

/** The permit requests the control plane answered since `from`, by resource, in `of`'s order. */
export async function asked(of: Res[], from = 0): Promise<number[]> {
  const got = since((await cpState()).connections, from);
  return of.map((t) => got.filter((c) => c.resource === t.id).length);
}

/** Plays the page hidden and shown, so the dashboard reads the workspace again. */
const shownAgain = (page: Page) =>
  page.evaluate(() => {
    for (const v of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }
  });

/** The dashboard reads it again only if its last read was 2 s ago or more. */
export async function untilShown(page: Page, done: () => Promise<boolean>): Promise<void> {
  await expect
    .poll(
      async () => {
        await shownAgain(page);
        return done();
      },
      { timeout: 20_000, intervals: [2100] },
    )
    .toBe(true);
}

/** An empty pane's list takes no press within the layout's settle. */
export const layoutSettled = (page: Page) => expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
