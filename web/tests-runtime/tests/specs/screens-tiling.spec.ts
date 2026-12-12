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

// Named states of the tiling (ADR-0015 steps 3 and 4, LEM_PANES on), for
// design review. Not a test. Skipped unless RT_SCREENS=1:
//
//   scripts/preview.sh screens-tiling
//
// Images: tiling-<state>.png under results/screens/preview/ (scripts/preview.sh
// copies them out).

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { accountItem, activate, D, RES, go, open, setGlobalHooks, signIn, workspace, type Res } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

/** r's pane header (by resource: two terminals are both "shell"). */
const head = (page: Page, r: Res) => workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });

async function boxOf(page: Page, l: ReturnType<Page['getByTestId']>) {
  const b = await l.boundingBox();
  if (b === null) throw new Error('not drawn');
  return b;
}

const shot = async (page: Page, name: string) => {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/tiling-${name}.png` });
};

async function view(page: Page, item: string) {
  await (await accountItem(page, item)).click();
  // A choice or an on/off keeps the menu open: closed here (Focus, hiding
  // the sidebar, closed it).
  if ((await page.getByRole('menu').count()) > 0) await page.keyboard.press('Escape');
  // Split and Zoom take no press within the menus' settle (300 ms).
  await page.waitForTimeout(400);
}

async function split(page: Page, r: Res, how: 'Split right' | 'Split down', then: Res) {
  await head(page, r).getByRole('button', { name: how }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, then);
}

test('the tiling, state by state', async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await shot(page, `1-${style.toLowerCase()}`);
  }
  await view(page, 'Compact');

  await split(page, RES.termA, 'Split right', RES.a1);
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await shot(page, `2-${style.toLowerCase()}`);
  }
  await view(page, 'Compact');

  await split(page, RES.termA, 'Split down', RES.termB);
  await split(page, RES.a1, 'Split down', RES.a2);
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await shot(page, `4-${style.toLowerCase()}`);
  }
  await view(page, 'Compact');

  await split(page, RES.a2, 'Split right', RES.a3);
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await shot(page, `nested-${style.toLowerCase()}`);
  }
  await view(page, 'Compact');

  // An empty pane.
  await head(page, RES.termB).getByRole('button', { name: 'Split right' }).click();
  await shot(page, 'empty-pane');
  await workspace(page).getByTestId('empty-pane').getByRole('button', { name: /^Close/ }).first().click().catch(() => undefined);

  // A second workspace to drop on, then back to the first.
  await page.getByRole('button', { name: 'New workspace' }).first().click();
  await page.getByRole('button', { name: /workspace 1 of 2/ }).click();
  await expect(head(page, RES.termA)).toBeVisible();
  await page.waitForTimeout(400);

  // Each drop zone mid-drag: termA's header over a1.
  const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
  const a = await boxOf(page, page.getByTestId(`slot-${RES.a1.id}`));
  const ws = await boxOf(page, workspace(page).getByTestId('panes'));
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  const zones: [string, number, number][] = [
    ['left', a.x + a.width * 0.1, a.y + a.height / 2],
    ['right', a.x + a.width * 0.9, a.y + a.height / 2],
    ['top', a.x + a.width / 2, a.y + a.height * 0.1],
    ['bottom', a.x + a.width / 2, a.y + a.height * 0.9],
    ['centre', a.x + a.width / 2, a.y + a.height / 2],
    ['edge-bottom', ws.x + ws.width / 2, ws.y + ws.height - 4],
    ['edge-right', ws.x + ws.width - 4, ws.y + ws.height / 2],
  ];
  for (const [z, x, y] of zones) {
    await page.mouse.move(x, y, { steps: 6 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${OUT}/tiling-drop-${z}.png` });
  }
  // A workspace entry in the sidebar.
  const entry = page.locator('[data-ws-entry]').last();
  if ((await entry.count()) > 0) {
    const e = await boxOf(page, entry);
    await page.mouse.move(e.x + e.width / 2, e.y + e.height / 2, { steps: 6 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${OUT}/tiling-drop-workspace.png` });
  }
  await page.keyboard.press('Escape');
  await page.mouse.up();

  // A divider mid-slide.
  // The tallest upright divider: the root's, between the two columns.
  const upright = workspace(page).locator('[data-testid="divider"][aria-orientation="vertical"]');
  const boxes = await upright.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  const d = await boxOf(page, upright.nth(boxes.indexOf(Math.max(...boxes))));
  await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2);
  await page.mouse.down();
  await page.mouse.move(d.x + d.width / 2 + 180, d.y + d.height / 2, { steps: 12 });
  await page.waitForTimeout(100);
  await page.screenshot({ path: `${OUT}/tiling-divider-mid-slide.png` });
  await page.keyboard.press('Escape');
  await page.mouse.up();

  // Focus.
  await view(page, 'Focus');
  await shot(page, 'focus');
  await workspace(page).getByRole('button', { name: 'Exit focus' }).click();

  // The sidebar hidden: the strip.
  await page.getByRole('button', { name: 'Hide sidebar' }).click();
  await shot(page, 'sidebar-hidden');
  await page.getByRole('button', { name: 'Show sidebar' }).click();

  // Zoomed.
  await head(page, RES.a1).getByRole('button', { name: 'Zoom' }).click();
  await shot(page, 'zoom');
  await head(page, RES.a1).getByRole('button', { name: 'Unzoom' }).click();

  // A phone.
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, 'phone');
  await page.getByRole('button', { name: /^Workspace: / }).click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/tiling-phone-workspace-menu.png` });
  await page.keyboard.press('Escape');
});

// The flip (desktop use, 2026-12-11): four panes, the root's divider dragged
// far right so one column takes most of the room, at 1280 px and at 1152 px
// (a 1440 px window at 125 % browser zoom). The workspace stays tiled.
for (const width of [1280, 1152]) {
  test(`a divider dragged towards one big pane, ${width} px`, async ({ page }) => {
    await setGlobalHooks(['panes']);
    await page.setViewportSize({ width, height: 800 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    await split(page, RES.termA, 'Split down', RES.termB);
    await split(page, RES.a1, 'Split down', RES.a2);
    await page.waitForTimeout(400);
    const upright = workspace(page).locator('[data-testid="divider"][aria-orientation="vertical"]');
    const boxes = await upright.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    const d = await boxOf(page, upright.nth(boxes.indexOf(Math.max(...boxes))));
    const ws = await boxOf(page, workspace(page).getByTestId('panes'));
    await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2);
    await page.mouse.down();
    await page.mouse.move(ws.x + ws.width - 40, d.y + d.height / 2, { steps: 12 });
    await page.mouse.up();
    await shot(page, `flip-${width}`);
  });
}

// Two of four panes on an offline machine (beta), the top left one with the
// keys, in both styles; then Home, its sidebar's workspace entry unmarked.
test('offline panes beside the active one, and the sidebar on Home', async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await view(page, 'Compact');
  await split(page, RES.termA, 'Split right', RES.a1);
  await split(page, RES.termA, 'Split down', RES.termB);
  await split(page, RES.a1, 'Split down', RES.a3);
  // Written to the control plane about a second after the last change.
  await page.waitForTimeout(1500);
  type M = { machine_id: string; online: boolean };
  const offline = (m: M) => (m.machine_id === RES.termB.machine ? { ...m, online: false, last_seen: Date.now() - 5 * 60_000 } : m);
  await page.route(`${D}/v1/machines`, async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { machines: M[] };
    await r.fulfill({ response: res, json: { ...body, machines: body.machines.map(offline) } });
  });
  await page.reload();
  await expect(workspace(page).getByText('Machine offline', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await head(page, RES.termA).getByTestId('pane-name').click();
  await expect(head(page, RES.termA)).toHaveAttribute('data-tone', 'active');
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await shot(page, `offline-${style.toLowerCase()}`);
  }
  await go(page, '/');
  await page.waitForTimeout(500);
  await shot(page, 'sidebar-home');
  await page.unroute(`${D}/v1/machines`);
});

// Pane mode (ADR-0015 §6.4, step 5): the chord in termA, then the pane to
// its right selected; the line names it. Compact, Comfortable and a phone.
test('pane mode', async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await split(page, RES.termA, 'Split right', RES.a1);
  await split(page, RES.termA, 'Split down', RES.termB);
  await split(page, RES.a1, 'Split down', RES.a2);
  // Not shot(): its blur would end pane mode.
  const snap = async (name: string) => {
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/tiling-pane-mode-${name}.png` });
  };
  const status = workspace(page).getByTestId('pane-status');
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await activate(page, RES.termA);
    await page.waitForTimeout(300);
    // Limited: the chord in the terminal.
    await page.keyboard.press('Control+Shift+Space');
    await expect(status).toHaveAttribute('data-level', 'limited');
    await snap(`${style.toLowerCase()}-limited`);
    await page.keyboard.press('ArrowRight');
    await snap(`${style.toLowerCase()}-limited-selected`);
    // Full: the chord again, in the dashboard.
    await page.keyboard.press('Control+Shift+Space');
    await expect(status).toHaveAttribute('data-level', 'full');
    await snap(`${style.toLowerCase()}-full`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await activate(page, RES.termA);
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+Shift+Space');
  await expect(status).toHaveAttribute('data-level', 'limited');
  await snap('phone-limited');
  await page.keyboard.press('Control+Shift+Space');
  await expect(status).toHaveAttribute('data-level', 'full');
  await snap('phone-full');
  await page.keyboard.press('Escape');
});
