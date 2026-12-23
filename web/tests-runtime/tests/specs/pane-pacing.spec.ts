// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, U1, cpState, originOf, signIn, since, workspace, type Res } from '../lib/rt.ts';

// How many frames the dashboard loads at once (web/dashboard/src/runtime/pacing.ts).
const LOADING_AT_ONCE = 4;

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

/**
 * The origins of the frames that closed a channel the browser had lost, one entry a channel.
 * Chromium at times takes an open channel back to connecting for good: nothing can be sent on it,
 * so the frame ends that connection and the pane asks for another.
 */
async function lostChannels(page: Page): Promise<string[]> {
  const lost: string[] = [];
  await page.exposeBinding('__lostChannel', ({ frame }) => void lost.push(new URL(frame.url()).origin));
  await page.addInitScript(() => {
    if (window === top) return;
    const close = RTCDataChannel.prototype.close;
    RTCDataChannel.prototype.close = function () {
      if (this.readyState === 'connecting') void (window as unknown as { __lostChannel: () => Promise<void> }).__lostChannel();
      close.call(this);
    };
  });
  return lost;
}

const showWorkspace = (page: Page, n: number) => page.locator('[data-ws-entry]').nth(n).getByRole('button').first().click();

const statuses = (page: Page, list: Res[]) =>
  page.evaluate((ids) => ids.map((id) => document.querySelector(`[data-testid="tab-${id}"]`)?.getAttribute('data-status') ?? null), list.map((r) => r.id));

test.afterEach(async ({ page }) => {
  expect((await page.request.post(`${D}/__rt/terminals/reset`)).status()).toBe(204);
});

test('a reload with 20 panes loads them a few at a time and connects them all with one permit each', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 2000, height: 1200 });
  await signIn(page, 'u1', '/workspace');
  const terms = await addTerminals(page, PANES);
  await store(page, terms);
  const groups = [terms.slice(0, 8), terms.slice(8, 16), terms.slice(16)];

  const loading = await countLoading(page);
  const lost = await lostChannels(page);
  const t0 = Date.now();
  await page.reload();
  // Every pane is shown once: a pane connects when first shown.
  for (const [w, g] of groups.entries()) {
    await showWorkspace(page, w);
    await expect(workspace(page).locator('[data-testid="pane-head"]:not([data-pane=""])')).toHaveCount(g.length);
  }

  // All of them connect, with no press.
  for (const [w, g] of groups.entries()) {
    await showWorkspace(page, w);
    await expect.poll(() => statuses(page, g), { timeout: 90_000 }).toEqual(g.map(() => 'open'));
  }

  // One permit request each, and one more only for a channel the browser lost.
  const asked = since((await cpState()).connections, t0).map((c) => c.resource);
  const origins = await Promise.all(terms.map((t) => originOf(t)));
  const due = terms.map((t, i) => ({ id: t.id, asks: 1 + lost.filter((o) => o === origins[i]).length }));
  expect(terms.map((t) => ({ id: t.id, asks: asked.filter((id) => id === t.id).length }))).toEqual(due);
  const { most, loaded } = await loading();
  expect(loaded).toBeGreaterThanOrEqual(PANES);
  expect(most).toBeLessThanOrEqual(LOADING_AT_ONCE);
});
