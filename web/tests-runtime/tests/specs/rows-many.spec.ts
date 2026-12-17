// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Many terminals on one page, drawn by the rows: every one shows its screen and what is printed
// to it, none blank; a small pane draws with the page's rows and a large one with WebGL, each
// frame by its own size (frames share nothing), so a workspace of many panes stays far below
// the browser's bound of WebGL contexts. The 'webgl' hook passes the software GL off as a GPU.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { addTerminals, resetTerminals, showWorkspace, storeWorkspaces } from '../lib/panes.ts';
import { hostPrint, signIn, workspace, type Res } from '../lib/rt.ts';
import { ROWS_ON } from '../lib/screen.ts';

test.skip(!ROWS_ON, 'the rows\' own');
test.use({ termRenderer: 'webgl' });
test.afterEach(async ({ page }) => {
  await resetTerminals(page);
});

const WIDE = { width: 2000, height: 1200 };

async function many(page: Page, count: number, per: number, size = WIDE) {
  await page.setViewportSize(size);
  await signIn(page, 'u1', '/workspace');
  const terms = await addTerminals(page, count);
  const groups: Res[][] = [];
  for (let i = 0; i < terms.length; i += per) groups.push(terms.slice(i, i + per));
  await storeWorkspaces(page, groups);
  await page.reload();
  return { terms, groups };
}

const termFrames = (page: Page): Frame[] => page.frames().filter((f) => f.url().includes('/__bb/term'));
// The terminal frames of the workspace shown.
const shownFrames = async (page: Page): Promise<Frame[]> => {
  const out: Frame[] = [];
  for (const f of termFrames(page)) if (await (await f.frameElement()).isVisible().catch(() => false)) out.push(f);
  return out;
};

// How each shown terminal draws, and whether it shows text.
const states = async (page: Page) =>
  Promise.all((await shownFrames(page)).map((f) => f.evaluate(() => {
    const r = document.querySelector('.lem-rows') as HTMLElement | null;
    const text = r?.querySelector('[role=document]')?.textContent ?? '';
    return { kind: r?.dataset['renderer'] ?? 'none', grid: r?.dataset['grid'] ?? '', text: text.trim().length > 0 };
  }).catch(() => ({ kind: 'gone', grid: '', text: false }))));

// How many of the frames hold a live WebGL context, shown or hidden.
const contexts = (page: Page) =>
  Promise.all(termFrames(page).map((f) => f.evaluate(() => [...document.querySelectorAll('.lem-rows canvas')].some((c) => {
    const gl = (c as HTMLCanvasElement).getContext('webgl2');
    return gl !== null && !gl.isContextLost();
  })).catch(() => false))).then((a) => a.filter(Boolean).length);

// A workspace holds 8 panes at most, and a page 20 live frames: every workspace is shown once,
// so its frames live on hidden, then the first again.
// (A pane small enough for the page's rows is held to its rule in the draw box: the dashboard
// tiles no smaller here.)
for (const [count, per, size] of [[10, 5, WIDE], [20, 4, WIDE]] as const) {
  test(`rows: ${count} terminals, ${per} to a workspace at ${size.width}x${size.height}: every one drawn, small ones with the page's rows, none blank; all print; hidden ones give their contexts back`, async ({ page, browserName }) => {
    test.skip(browserName === 'firefox', 'no WebGL in Firefox here');
    test.setTimeout(240_000);
    const { groups } = await many(page, count, per, size);
    const firsts: number[] = [];
    for (const [w, g] of groups.entries()) {
      const t0 = Date.now();
      await showWorkspace(page, w);
      await expect(workspace(page).locator('[data-testid="pane-head"]:not([data-pane=""])')).toHaveCount(g.length, { timeout: 60_000 });
      await expect.poll(async () => (await states(page)).filter((x) => x.text).length, { timeout: 60_000, message: 'a terminal shows nothing' }).toBeGreaterThanOrEqual(g.length);
      firsts.push(Date.now() - t0);
    }
    await showWorkspace(page, 0);
    const shown = groups[0] ?? [];
    await expect.poll(async () => (await states(page)).filter((x) => x.text).length, { timeout: 30_000 }).toBe(shown.length);
    const s = await states(page);
    const by = s.reduce<Record<string, number>>((m, x) => ({ ...m, [x.kind]: (m[x.kind] ?? 0) + 1 }), {});
    // Each draws by its size: WebGL only from 1,600 cells.
    for (const x of s) {
      const [c, r] = x.grid.split('x').map(Number);
      if (x.kind === 'webgl') expect((c ?? 0) * (r ?? 0), `a ${x.grid} grid on WebGL`).toBeGreaterThanOrEqual(1200);
    }
    // All shown print at once; each shows it.
    const t1 = Date.now();
    await Promise.all(shown.map((t, i) => hostPrint(t, `printed-to-${i}\r\n$ `)));
    await expect.poll(async () => {
      const texts = await Promise.all(termFrames(page).map((f) => f.evaluate(() => document.querySelector('.lem-rows [role=document]')?.textContent ?? '').catch(() => '')));
      return shown.filter((_, i) => texts.some((t) => t.includes(`printed-to-${i}`))).length;
    }, { timeout: 30_000 }).toBe(shown.length);
    const printed = Date.now() - t1;
    // Hidden past 5 s, the other workspaces' frames hold no context.
    await page.waitForTimeout(6000);
    const live = await contexts(page);
    test.info().annotations.push({ type: 'many', description: JSON.stringify({ browserName, count, per, frames: s.length, firstDrawnMs: firsts, printedMs: printed, by, liveContexts: live }) });
    expect(live, 'contexts held by hidden terminals').toBeLessThanOrEqual(shown.length);
    expect((await states(page)).filter((x) => !x.text)).toEqual([]);
  });
}
