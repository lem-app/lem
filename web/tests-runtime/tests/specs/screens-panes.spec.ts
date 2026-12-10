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

// SPIKE (ADR-0015 step 3, never merged): pictures of the tiling layer's three
// variants (components/workspace/Tiling.tsx), driven through its own
// controls. Skipped unless RT_SCREENS=1:
//
//   scripts/preview.sh screens-panes
//
// Images: <variant>-<nn>-<state>.png under results/screens/panes/.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, HOST_API, RES, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 400_000 });

const OUT = './results/screens/panes';
const NAMES = {
  machines: { [RES.termA.machine]: 'nas', [RES.termB.machine]: 'buildbox' },
  resources: {
    [RES.termA.id]: 'server',
    [RES.termB.id]: 'deploy',
    [RES.a1.id]: 'metrics',
    [RES.a2.id]: 'notes',
    [RES.a3.id]: 'photos',
  },
};
const G = {
  server: 'Terminal: server on nas',
  metrics: 'App: metrics on nas',
  deploy: 'Terminal: deploy on buildbox',
  photos: 'App: photos on buildbox',
};

type V = 'a' | 'b' | 'c';

async function soft(what: string, wait: () => Promise<unknown>): Promise<void> {
  try {
    await wait();
  } catch {
    console.log(`panes preview: ${what} not reached; pictured as it stands`);
  }
}

const shot = async (page: Page, v: V, name: string) => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/${v}-${name}.png` });
};

async function openHere(page: Page, v: V, label: string, r: { id: string }): Promise<void> {
  const pane = page.getByTestId('empty-pane');
  const name = new RegExp(`^${label}`);
  if (v === 'c') {
    await pane.getByRole('button', { name: 'Open…' }).click();
    await page.getByRole('dialog').getByRole('button', { name }).first().click();
  } else {
    await pane.getByRole('button', { name }).first().click();
  }
  await soft(`${label} open`, () =>
    expect(page.getByTestId(`tab-${r.id}`)).toHaveAttribute('data-status', 'open', { timeout: 30_000 }),
  );
  await page.waitForTimeout(r.id.startsWith('app_') ? 2500 : 800);
}

async function paneAction(page: Page, v: V, group: string, action: string): Promise<void> {
  const g = page.getByRole('group', { name: group });
  if (v === 'b' && action !== 'Zoom' && action !== 'Unzoom') {
    await g.getByRole('button', { name: /^Pane: / }).click();
    await page.getByRole('menuitem', { name: action }).click();
    return;
  }
  await g.hover();
  await g.getByRole('button', { name: action, exact: true }).click();
}

async function wsMenu(page: Page, label: RegExp, item: string): Promise<void> {
  await page.getByRole('button', { name: label }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

for (const v of ['a', 'b', 'c'] as const) {
  test(`panes preview: variant ${v}`, async ({ page, context }) => {
    await context.addInitScript((x) => {
      try {
        if (location.origin === 'https://app.lem.test') localStorage.setItem('lem-spike-variant', x);
      } catch {
        /* another origin's frame */
      }
    }, v);
    await fetch(`${HOST_API}/preview?on=1`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspace');
    // After signIn, which puts the names back.
    expect((await page.request.post(`${D}/__rt/names/set`, { data: NAMES })).status()).toBe(204);
    await page.goto(`${D}/workspace`);
    const empty = page.getByTestId('empty-pane');
    await expect(empty).toBeVisible();
    if (v !== 'c') await soft('the list', () => expect(empty.getByRole('button', { name: /^server/ })).toBeVisible());
    await shot(page, v, '01-empty');

    await openHere(page, v, 'server', RES.termA);
    await shot(page, v, '02-one-pane');

    await paneAction(page, v, G.server, 'Split right');
    await shot(page, v, '03-split-empty');
    if (v === 'c') {
      await empty.getByRole('button', { name: 'Open…' }).click();
      await shot(page, v, '03b-open-dialog');
      await page.keyboard.press('Escape');
    }
    await openHere(page, v, 'metrics', RES.a1);
    await shot(page, v, '04-two-panes');

    await paneAction(page, v, G.server, 'Split down');
    await openHere(page, v, 'deploy', RES.termB);
    await paneAction(page, v, G.metrics, 'Split down');
    await openHere(page, v, 'photos', RES.a3);
    // The selection on deploy, the pointer away.
    await page.getByRole('group', { name: G.deploy }).locator('span.truncate').first().click();
    await page.mouse.move(720, 2);
    await shot(page, v, '05-four-panes');

    await page.getByRole('group', { name: G.metrics }).hover();
    await shot(page, v, '06-hover-header');
    if (v !== 'a') {
      await page.getByRole('group', { name: G.metrics }).getByRole('button', { name: /^(Pane|More): / }).click();
      await shot(page, v, '06b-pane-menu');
      await page.keyboard.press('Escape');
    } else {
      await page.getByRole('group', { name: G.metrics }).getByRole('button', { name: /^More: / }).click();
      await shot(page, v, '06b-pane-menu');
      await page.keyboard.press('Escape');
    }

    await paneAction(page, v, G.deploy, 'Zoom');
    await page.mouse.move(720, 2);
    await shot(page, v, '07-zoomed');
    await paneAction(page, v, G.deploy, 'Unzoom');

    // A divider mid-drag: the outline, nothing applied yet; then released.
    const sep = page.locator('[data-testid=divider][aria-orientation=vertical]').first();
    const box = await sep.boundingBox();
    if (box !== null) {
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x - 90, y, { steps: 4 });
      await page.mouse.move(x - 180, y, { steps: 4 });
      await shot(page, v, '08-drag-mid');
      await page.mouse.up();
      await page.mouse.move(720, 2);
      await page.waitForTimeout(800);
      await shot(page, v, '09-after-drag');
    }

    // The workspace strip: a new one, renamed, then back to the first.
    await page.getByRole('button', { name: 'New workspace' }).first().click();
    await shot(page, v, '10-new-workspace');
    await wsMenu(page, /^Workspace menu: New workspace/, 'Rename…');
    await page.getByRole('textbox', { name: 'Name' }).fill('ops');
    await shot(page, v, '11-rename-dialog');
    await page.getByRole('button', { name: 'Save' }).click();
    await openHere(page, v, 'notes', RES.a2);
    await page.getByRole(v === 'b' ? 'button' : 'tab', { name: /workspace 1 of 2/ }).click();
    await page.mouse.move(720, 2);
    await shot(page, v, '12-two-workspaces');
    await wsMenu(page, /^Workspace menu: server/, 'Close workspace…');
    await shot(page, v, '13-close-dialog');
    await page.getByRole('button', { name: 'Cancel' }).click();

    // The phone: one pane at a time, a switcher.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(800);
    await shot(page, v, '14-phone');
    await page.getByRole('button', { name: /^Workspace: / }).click();
    await shot(page, v, '15-phone-workspace-menu');
    await page.keyboard.press('Escape');
    if (v === 'c') await page.getByRole('button', { name: 'Next pane' }).click();
    else await page.getByRole('tab', { name: /metrics/ }).click();
    await page.waitForTimeout(800);
    await shot(page, v, '16-phone-other-pane');
  });
}
