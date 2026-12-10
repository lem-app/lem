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

// SPIKE (ADR-0015 step 3/4, never merged): round 2 of the tiling pictures:
// two collapsed chromes (toolbar, sidebar), comfortable and compact panes,
// focus, moving panes by their headers (pane zones, the workspace's edges,
// a strip entry), a resource dragged in, a live divider, Even sizes, and
// reordering the strip. Skipped unless RT_SCREENS=1:
//
//   scripts/preview.sh screens-panes-r2

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, HOST_API, RES, hostLog, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 600_000 });

const OUT = './results/screens/panes-r2';
const G = {
  server: 'Terminal: server on nas',
  metrics: 'App: metrics on nas',
  deploy: 'Terminal: deploy on buildbox',
  photos: 'App: photos on buildbox',
  logs: 'Terminal: logs on nas',
};

async function soft(what: string, wait: () => Promise<unknown>): Promise<void> {
  try {
    await wait();
  } catch {
    console.log(`panes r2: ${what} not reached; pictured as it stands`);
  }
}

async function openHere(page: Page, label: string, id: string): Promise<void> {
  await page.getByTestId('empty-pane').getByRole('button', { name: new RegExp(`^${label}`) }).first().click();
  await soft(`${label} open`, () => expect(page.getByTestId(`tab-${id}`)).toHaveAttribute('data-status', 'open', { timeout: 30_000 }));
  await page.waitForTimeout(id.startsWith('app_') ? 2500 : 800);
}

async function act(page: Page, group: string, action: string): Promise<void> {
  const g = page.getByRole('group', { name: group });
  const direct = g.getByRole('button', { name: action, exact: true });
  if ((await direct.count()) > 0) {
    await direct.click();
    return;
  }
  await g.getByRole('button', { name: /^More: / }).click();
  await page.getByRole('menuitem', { name: action }).click();
}

async function view(page: Page, item: string): Promise<void> {
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await page.getByRole('menuitem', { name: item }).click();
  await page.waitForTimeout(500);
}

async function wsMenu(page: Page, label: RegExp, item: string): Promise<void> {
  await page.getByRole('button', { name: label }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

async function center(page: Page, sel: Locator): Promise<{ x: number; y: number; w: number; h: number }> {
  const b = await sel.boundingBox();
  if (b === null) throw new Error('no box');
  return { x: b.x, y: b.y, w: b.width, h: b.height };
}

/** Presses a pane's header (its name) and starts moving it. */
async function grab(page: Page, group: string): Promise<void> {
  const b = await center(page, page.getByRole('group', { name: group }).locator('span.truncate').first());
  await page.mouse.move(b.x + b.w / 2, b.y + b.h / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.w / 2 + 14, b.y + b.h / 2 + 10, { steps: 3 });
}

const to = async (page: Page, x: number, y: number) => {
  await page.mouse.move(x, y, { steps: 8 });
  await page.waitForTimeout(150);
};

/** The extra terminal, made once: the fakes keep it across both tests. */
let logsId = '';

for (const c of ['toolbar', 'sidebar'] as const) {
  test(`panes r2: ${c}`, async ({ page, context }) => {
    const shot = async (name: string) => {
      await page.waitForTimeout(350);
      await page.screenshot({ path: `${OUT}/${c}-${name}.png` });
    };
    await context.addInitScript((x) => {
      try {
        if (location.origin === 'https://app.lem.test') {
          localStorage.setItem('lem-spike-chrome', x);
          localStorage.removeItem('lem-spike-style');
        }
      } catch {
        /* another origin's frame */
      }
    }, c);
    await fetch(`${HOST_API}/preview?on=1`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspace');
    // One more terminal on nas, for the drag from the resources list.
    if (logsId === '') {
      const made = (await (await page.request.post(`${D}/__rt/terminals`, { data: { machine: RES.termA.machine, count: 1 } })).json()) as { id: string }[];
      logsId = made[0]?.id ?? '';
    }
    const names = {
      machines: { [RES.termA.machine]: 'nas', [RES.termB.machine]: 'buildbox' },
      resources: { [RES.termA.id]: 'server', [RES.termB.id]: 'deploy', [RES.a1.id]: 'metrics', [RES.a2.id]: 'notes', [RES.a3.id]: 'photos', [logsId]: 'logs' },
    };
    expect((await page.request.post(`${D}/__rt/names/set`, { data: names })).status()).toBe(204);
    await page.goto(`${D}/workspace`);
    await expect(page.getByTestId('empty-pane')).toBeVisible();
    await soft('the list', () => expect(page.getByTestId('empty-pane').getByRole('button', { name: /^server/ })).toBeVisible());
    await shot('01-empty');

    await openHere(page, 'server', RES.termA.id);
    await act(page, G.server, 'Split right');
    await openHere(page, 'metrics', RES.a1.id);
    await act(page, G.server, 'Split down');
    await openHere(page, 'deploy', RES.termB.id);
    await act(page, G.metrics, 'Split down');
    await openHere(page, 'photos', RES.a3.id);
    await page.mouse.move(720, 450);
    await page.mouse.move(700, 4);
    await shot('02-four-comfortable');
    await view(page, 'Compact');
    await shot('03-four-compact');
    await view(page, 'Comfortable');

    // A second workspace, "ops", for the strip's drop.
    await page.getByRole('button', { name: 'New workspace' }).first().click();
    await wsMenu(page, /^Workspace menu: New workspace/, 'Rename…');
    await page.getByRole('textbox', { name: 'Name' }).fill('ops');
    await page.getByRole('button', { name: 'Save' }).click();
    await openHere(page, 'notes', RES.a2.id);
    const entry = (n: RegExp) => page.getByRole(c === 'toolbar' ? 'tab' : 'button', { name: n });
    await entry(/workspace 1 of 2/).click();
    await page.waitForTimeout(600);

    // Moving deploy by its header: each kind of drop zone.
    const photos = await center(page, page.getByTestId(`slot-${RES.a3.id}`));
    const panes = await center(page, page.getByTestId('panes'));
    await grab(page, G.deploy);
    await to(page, photos.x + photos.w * 0.1, photos.y + photos.h / 2);
    await shot('04-move-zone-left');
    await to(page, photos.x + photos.w * 0.9, photos.y + photos.h / 2);
    await shot('05-move-zone-right');
    await to(page, photos.x + photos.w / 2, photos.y + photos.h * 0.06);
    await shot('06-move-zone-top');
    await to(page, photos.x + photos.w / 2, photos.y + photos.h * 0.9);
    await shot('07-move-zone-bottom');
    await to(page, photos.x + photos.w / 2, photos.y + photos.h / 2);
    await shot('08-move-zone-centre-swap');
    await to(page, panes.x + 8, panes.y + panes.h / 2);
    await shot('09-move-workspace-edge');
    const ops = await center(page, page.locator('[data-ws-id]', { hasText: 'ops' }).first());
    await to(page, ops.x + ops.w / 2, ops.y + ops.h / 2);
    await shot('10-move-to-workspace-entry');
    await to(page, photos.x + photos.w * 0.1, photos.y + photos.h / 2);
    await page.mouse.up();
    await page.mouse.move(700, 4);
    await page.waitForTimeout(800);
    await shot('11-dropped-nested-three-way');

    // A live divider: deploy | photos. The boxes follow; the frames are held
    // until the pointer rests 250 ms.
    const sep = page.locator('[data-testid=divider][aria-orientation=vertical]').nth(1);
    const s = await center(page, sep);
    const before = (await hostLog('resize')).length;
    await page.mouse.move(s.x + s.w / 2, s.y + s.h / 2);
    await page.mouse.down();
    for (let i = 1; i <= 24; i++) await page.mouse.move(s.x + s.w / 2 - i * 4, s.y + s.h / 2);
    await page.screenshot({ path: `${OUT}/${c}-12-divider-live-moving.png` });
    await page.waitForTimeout(700);
    await shot('13-divider-live-rested');
    await page.mouse.up();
    await page.mouse.move(700, 4);
    await page.waitForTimeout(800);
    const after = (await hostLog('resize')).length;
    console.log(`panes r2 ${c}: terminal resizes reaching the host for one live drag of 24 steps: ${after - before}`);
    await shot('14-divider-released');
    await act(page, G.deploy, 'Even sizes');
    await page.mouse.move(700, 4);
    await shot('15-even-sizes');

    // The workspace's bottom edge: metrics spans the full width.
    const p2 = await center(page, page.getByTestId('panes'));
    await grab(page, G.metrics);
    await to(page, p2.x + p2.w / 2, p2.y + p2.h - 8);
    await shot('16-move-edge-bottom');
    await page.mouse.up();
    await page.mouse.move(700, 4);
    await page.waitForTimeout(800);
    await shot('17-edge-dropped-full-width');

    // A resource dragged from the list onto a pane's edge opens there.
    await view(page, 'Show resources');
    const item = await center(page, page.getByTestId('res-panel').locator('[data-res="logs"]'));
    const server = await center(page, page.getByTestId(`slot-${RES.termA.id}`));
    await page.mouse.move(item.x + item.w / 2, item.y + item.h / 2);
    await page.mouse.down();
    await page.mouse.move(item.x + item.w / 2 - 20, item.y + item.h / 2 + 10, { steps: 3 });
    await to(page, server.x + server.w / 2, server.y + server.h * 0.9);
    await shot('18-resource-drag-onto-edge');
    await page.mouse.up();
    await soft('logs open', () => expect(page.getByTestId(`tab-${logsId}`)).toHaveAttribute('data-status', 'open', { timeout: 30_000 }));
    await page.mouse.move(700, 4);
    await page.waitForTimeout(1000);
    await shot('19-resource-dropped');
    await view(page, 'Hide resources');

    await view(page, 'Compact');
    // The keys to server: compact draws the keys ring over the frame's edge.
    await page.getByTestId(`slot-${RES.termA.id}`).click({ position: { x: 300, y: 200 } });
    await page.mouse.move(700, 450);
    await shot('20-nested-compact');
    await view(page, 'Focus');
    await page.mouse.move(700, 450);
    await shot('21-focus');
    await page.getByRole('button', { name: 'Exit focus' }).click();

    // A third workspace, then the first entry dragged to the end.
    await page.getByRole('button', { name: 'New workspace' }).first().click();
    await wsMenu(page, /^Workspace menu: New workspace/, 'Rename…');
    await page.getByRole('textbox', { name: 'Name' }).fill('media');
    await page.getByRole('button', { name: 'Save' }).click();
    await entry(/workspace 1 of 3/).click();
    await page.waitForTimeout(500);
    const first = await center(page, entry(/workspace 1 of 3/));
    const last = await center(page, entry(/workspace 3 of 3/));
    await page.mouse.move(first.x + first.w / 2, first.y + first.h / 2);
    await page.mouse.down();
    if (c === 'toolbar') await to(page, last.x + last.w + 6, last.y + last.h / 2);
    else await to(page, last.x + last.w / 2, last.y + last.h + 4);
    await shot('22-reorder-workspaces-mid');
    await page.mouse.up();
    await page.mouse.move(700, 450);
    await shot('23-reorder-workspaces-after');

    await page.getByRole('button', { name: c === 'toolbar' ? 'Hide navigation' : 'Hide sidebar' }).first().click();
    await page.mouse.move(700, 450);
    await shot('24-nav-hidden');
    await page.getByRole('button', { name: c === 'toolbar' ? 'Show navigation' : 'Show sidebar' }).first().click();

    // The phone.
    await view(page, 'Comfortable');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(900);
    await soft('phone server open', () => expect(page.getByTestId(`tab-${RES.termA.id}`)).toHaveAttribute('data-status', 'open', { timeout: 30_000 }));
    await page.waitForTimeout(1200);
    await shot('25-phone');
    await view(page, 'Compact');
    await shot('26-phone-compact');
    await view(page, 'Focus');
    await shot('27-phone-focus');
    await page.getByRole('button', { name: 'Exit focus' }).click();
    await page.getByRole('button', { name: 'Navigation' }).click();
    await shot('28-phone-navigation-menu');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^Workspace: / }).click();
    await shot('29-phone-workspace-menu');
    await page.keyboard.press('Escape');
  });
}
