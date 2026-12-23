// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, U1, cpState, signIn, since, workspace, type Res } from '../lib/rt.ts';

// How many frames the dashboard loads at once (web/dashboard/src/runtime/pacing.ts).
const LOADING_AT_ONCE = 2;

const PANES = 20;
const MACHINE = RES.termA.machine;

async function addTerminals(page: Page, count: number): Promise<Res[]> {
  const r = await page.request.post(`${D}/__rt/terminals`, { data: { machine: MACHINE, count } });
  expect(r.status()).toBe(200);
  return (await r.json()) as Res[];
}

// As another device left it: workspaces of 8, 8 and 4 panes, each a grid four wide.
async function store(page: Page, terms: Res[]): Promise<void> {
  const cur = (await (await page.request.get(`${D}/v1/workspace`, { headers: { 'Lem-User': U1 } })).json()) as { revision: number };
  const paneId = (i: number) => `pane_paced${String(i).padStart(2, '0')}`;
  const groups = [terms.slice(0, 8), terms.slice(8, 16), terms.slice(16)];
  const cells: { workspace: number; parent?: number; weight: number; split?: string; pane?: string }[] = [];
  let n = 0;
  for (const [w, g] of groups.entries()) {
    const rows = g.length > 4 ? [g.slice(0, 4), g.slice(4)] : [g];
    const at = cells.length;
    if (rows.length > 1) cells.push({ workspace: w, weight: 10000, split: 'column' });
    for (const row of rows) {
      const parent = cells.length - at;
      cells.push({ workspace: w, weight: 10000 / rows.length, split: 'row', ...(rows.length > 1 ? { parent: 0 } : {}) });
      for (let i = 0; i < row.length; i++) cells.push({ workspace: w, parent, weight: 10000 / row.length, pane: paneId(n++) });
    }
  }
  const put = await page.request.put(`${D}/v1/workspace`, {
    headers: { Origin: D, 'Lem-User': U1 },
    data: {
      user_id: U1,
      revision: cur.revision,
      state: {
        v: 2,
        workspaces: groups.map((_, w) => ({ id: `work_paced0${w}` })),
        panes: terms.map((t, i) => ({ id: paneId(i), machine_id: MACHINE, kind: 'terminal', ref: t.id })),
        cells,
      },
    },
  });
  expect(put.status()).toBe(200);
}

/** Counts the page's frames that are loading: from their address to their first word. */
async function countLoading(page: Page): Promise<() => Promise<{ most: number; loaded: number }>> {
  await page.addInitScript(() => {
    if (window !== top) return;
    const loading = new Set<HTMLIFrameElement>();
    const count = { most: 0, loaded: 0 };
    (window as unknown as { __loading: typeof count }).__loading = count;
    const look = () => {
      for (const f of loading) if (!f.isConnected) loading.delete(f);
      count.most = Math.max(count.most, loading.size);
    };
    new MutationObserver((records) => {
      for (const n of records.flatMap((m) => [m.target, ...m.addedNodes])) if (n instanceof HTMLIFrameElement && n.src !== '') loading.add(n);
      look();
    }).observe(document, { childList: true, subtree: true, attributeFilter: ['src'] });
    addEventListener('message', (e: MessageEvent<{ t?: unknown } | null>) => {
      if (e.data?.t !== 'ready') return;
      for (const f of loading) if (f.contentWindow === e.source && loading.delete(f)) count.loaded++;
    });
  });
  return () => page.evaluate(() => (window as unknown as { __loading: { most: number; loaded: number } }).__loading);
}

const showWorkspace = (page: Page, n: number) => page.locator('[data-ws-entry]').nth(n).getByRole('button').first().click();

const statuses = (page: Page, list: Res[]) =>
  page.evaluate((ids) => ids.map((id) => document.querySelector(`[data-testid="tab-${id}"]`)?.getAttribute('data-status') ?? null), list.map((r) => r.id));

test.afterEach(async ({ page }) => {
  expect((await page.request.post(`${D}/__rt/terminals/reset`)).status()).toBe(204);
});

test('a reload with 20 panes loads them a few at a time, says which wait, and connects them all with one permit each', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 2000, height: 1200 });
  await signIn(page, 'u1', '/workspace');
  const terms = await addTerminals(page, PANES);
  await store(page, terms);
  const groups = [terms.slice(0, 8), terms.slice(8, 16), terms.slice(16)];

  const loading = await countLoading(page);
  const t0 = Date.now();
  await page.reload();
  // Every pane is shown once: a pane connects when first shown.
  for (const [w, g] of groups.entries()) {
    await showWorkspace(page, w);
    await expect(workspace(page).locator('[data-testid="pane-head"]:not([data-pane=""])')).toHaveCount(g.length);
  }

  // More panes than the bucket holds: some wait, and a waiting pane on screen says so.
  const card = workspace(page).getByTestId('pane-waiting').first();
  let said = '';
  for (let i = 0; said === '' && i < 9; i++) {
    await showWorkspace(page, i % groups.length);
    said = await card.innerText({ timeout: 1_000 }).catch(() => '');
  }
  if (said !== '' && process.env.RT_SCREENS === '1') {
    await page.screenshot({ path: './results/screens/pane-waiting.png' });
    await card.screenshot({ path: './results/screens/pane-waiting-card.png' });
    // A phone shows one pane: the waiting one is chosen first, by a press on its header's edge.
    await workspace(page).getByTestId('pane-head').filter({ hasText: 'Waiting to connect' }).first().click({ position: { x: 4, y: 4 } });
    await page.setViewportSize({ width: 390, height: 800 });
    if (await card.isVisible()) await page.screenshot({ path: './results/screens/pane-waiting-390.png' });
    await page.setViewportSize({ width: 2000, height: 1200 });
  }
  expect(said.replace(/\s+/g, ' ').trim()).toMatch(/^Waiting to connect Lem starts a few connections at a time About \d+ s$/);
  await expect(card.getByRole('button')).toHaveCount(0);

  // All of them connect, with no press.
  for (const [w, g] of groups.entries()) {
    await showWorkspace(page, w);
    await expect.poll(() => statuses(page, g), { timeout: 90_000 }).toEqual(g.map(() => 'open'));
  }

  // One permit request each.
  const asked = since((await cpState()).connections, t0).filter((c) => terms.some((t) => t.id === c.resource));
  expect(asked.map((c) => c.resource).sort()).toEqual(terms.map((t) => t.id).sort());
  const { most, loaded } = await loading();
  expect(loaded).toBeGreaterThanOrEqual(PANES);
  expect(most).toBeLessThanOrEqual(LOADING_AT_ONCE);
});
