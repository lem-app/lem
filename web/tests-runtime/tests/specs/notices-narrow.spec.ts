// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A notice with buttons: on a narrow page its sentence has the whole width and the buttons sit under
// it, so it never reads as a column a few words wide; on a wide one they share a row.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, accountItem, drawn, open, signIn } from '../lib/rt.ts';

/** The machines' notice, and the one a layout the control plane refused brings up. */
async function notices(page: Page): Promise<void> {
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    const me = (await res.json()) as Record<string, unknown>;
    me.notices = ['machine-c', 'machine-b', 'machine-a'].map((alias, i) => ({
      seq: 3 - i,
      kind: 'added',
      machine_id: `m_${alias}`,
      alias,
      at: Date.now() - (i + 1) * 60_000,
    }));
    await r.fulfill({ response: res, json: me });
  });
  await page.route(`${D}/v1/workspace`, (r) =>
    r.request().method() === 'PUT'
      ? r.fulfill({
          status: 400,
          contentType: 'application/problem+json',
          body: JSON.stringify({ type: 'about:blank', title: 'Refused', status: 400, code: 'bad_request' }),
        })
      : r.continue(),
  );
}

/** Where a notice's sentence and buttons are, inside the box that holds both. */
async function places(page: Page, id: string) {
  await drawn(page);
  return page.getByTestId(id).evaluate((el) => {
    const text = el.querySelector('p, span')?.getBoundingClientRect();
    const buttons = [...el.querySelectorAll('button')].map((b) => b.getBoundingClientRect());
    const row = el.lastElementChild?.getBoundingClientRect();
    if (text === undefined || row === undefined || buttons.length === 0) throw new Error('no sentence, or no buttons');
    return {
      share: text.width / row.width,
      under: buttons.every((b) => b.top >= text.bottom),
      oneRow: buttons.every((b) => Math.abs(b.top - (buttons[0]?.top ?? 0)) < 1),
      toTheRight: Math.abs(row.right - Math.max(...buttons.map((b) => b.right))) < 1,
    };
  });
}

test('a notice keeps its sentence wide on a narrow page', async ({ page }) => {
  await notices(page);
  await signIn(page);
  await open(page, RES.termA);
  for (const id of ['machine-notices', 'workspace-refused']) {
    await expect(page.getByTestId(id)).toBeVisible();
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      const p = await places(page, id);
      expect(p, `${id} at ${width} px`).toMatchObject({ under: true, oneRow: true, toTheRight: true });
      expect(p.share, `${id} at ${width} px: how much of the row its sentence has`).toBeGreaterThan(0.95);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await places(page, id), `${id} at 1280 px`).toMatchObject({ under: false, oneRow: true, toTheRight: true });
  }
});

test('where the panes meet the edges, a notice keeps its room from them', async ({ page }) => {
  await notices(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await open(page, RES.termA);
  await (await accountItem(page, 'Compact')).click();
  await page.keyboard.press('Escape');
  const boxOf = async (id: string) => {
    const b = await page.getByTestId(id).boundingBox();
    if (b === null) throw new Error(`${id} is not drawn`);
    return b;
  };
  await expect(page.getByTestId('workspace-refused')).toBeVisible();
  const panes = await boxOf('panes');
  expect(panes.x + panes.width).toBe(1280);
  for (const id of ['machine-notices', 'workspace-refused']) {
    const n = await boxOf(id);
    expect([n.x - panes.x, panes.x + panes.width - (n.x + n.width)], `${id}: its room at the sides`).toEqual([8, 8]);
    expect(panes.y - (n.y + n.height), `${id}: its room above the panes`).toBeGreaterThanOrEqual(8);
  }
  expect((await boxOf('machine-notices')).y, 'its room at the top').toBe(8);
});
