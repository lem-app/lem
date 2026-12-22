// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The fake CP has no sharing: GET /v1/me is told it is on, and the owner's
// shares are answered here.

import type { Page, Route } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, U1, activate, held, holdable, open, signIn, workspace } from '../lib/rt.ts';

const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const day = 24 * 60 * 60_000;
/** Held because the program on its port changed. */
const HELD = {
  id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9H0',
  machine_id: RES.a1.machine,
  machine_alias: 'alpha',
  resource: RES.a1.id,
  resource_label: RES.a1.label,
  role: 'app.user',
  state: 'active',
  held: 'listener_changed',
  lifetime: 7 * day / 1000,
  created_at: Date.now() - day,
  invite_expires_at: Date.now() + 6 * day,
  not_after: Date.now() + 6 * day,
  owner_id: U1,
  owner_name: 'Ada',
  owner_provider: 'Google',
  grantee_id: 'u_bob',
  grantee_name: 'Bob Smith',
  grantee_provider: 'GitHub',
};

/** Returns the repins asked for. */
async function owner(page: Page): Promise<string[]> {
  const repins: string[] = [];
  let held = true;
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    if (!res.ok()) return r.fulfill({ response: res });
    return json(r, res.status(), { ...((await res.json()) as Record<string, unknown>), sharing: true, app_sharing: true });
  });
  await page.route(`${D}/v1/shares`, (r) =>
    r.request().method() === 'GET' ? json(r, 200, { shares: [held ? HELD : { ...HELD, held: undefined }] }) : r.fallback(),
  );
  await page.route(`${D}/v1/shares/*/repin`, (r) => {
    repins.push(new URL(r.request().url()).pathname);
    held = false;
    return json(r, 200, { share: { ...HELD, held: undefined } });
  });
  await page.route(`${D}/v1/shared`, (r) => json(r, 200, { shares: [], invitations_total: 0 }));
  await page.route(`${D}/v1/machines/*/presence`, (r) => json(r, 200, { online: true, attached_by: [] }));
  return repins;
}

test("a pointer press on a button in the line under a pane's header is its click: Shared opens who has it, Continue sharing continues; no drag, no keys to the frame", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const repins = await owner(page);
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.a1);
  // The frame has the keys: a press that gave them to it would leave them there.
  await activate(page, RES.a1);
  const line = workspace(page).getByTestId('shared-line');
  await expect(line).toBeVisible();
  const frame = workspace(page).locator(`[data-testid="slot-${RES.a1.id}"] iframe`).first();

  await line.getByRole('button', { name: `Shared: who has ${RES.a1.label}` }).click();
  const dialog = page.getByRole('dialog', { name: `Share "${RES.a1.label}"` });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  await activate(page, RES.a1);
  await line.getByTestId('held-owner').getByRole('button', { name: 'Continue sharing' }).click();
  await expect.poll(() => repins).toEqual([`/v1/shares/${HELD.id}/repin`]);
  await expect(line.getByTestId('held-owner')).toHaveCount(0);
  expect(await frame.evaluate((f) => document.activeElement === f), 'the press gave the frame the keys').toBe(false);
  await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-drag', /./);
});

test('a line that comes under a header takes no press until the settle ends: no button of it, no keys to the frame, no drag', async ({ page }) => {
  await holdable(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  const repins = await owner(page);
  let accepted = false;
  await page.route(`${D}/v1/shares`, (r) =>
    r.request().method() === 'GET' && !accepted ? json(r, 200, { shares: [] }) : r.fallback(),
  );
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.a1);
  await activate(page, RES.a1);
  const ws = workspace(page);
  const panes = ws.getByTestId('panes');
  const slot = ws.getByTestId(`slot-${RES.a1.id}`);
  const line = ws.getByTestId('shared-line');
  await expect(panes).not.toHaveAttribute('data-settling', 'true');
  await expect(line).toHaveCount(0);
  await ws.focus();
  await expect(slot).not.toHaveAttribute('data-keys', 'true');

  await held(page, async () => {
    accepted = true;
    // The page reads its shares again as it comes back into view.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(line).toBeVisible();
    await expect(panes).toHaveAttribute('data-settling', 'true');
    const box = await line.boundingBox();
    const go = await line.getByRole('button', { name: 'Continue sharing' }).boundingBox();
    if (box === null || go === null) throw new Error('the line has no box');
    await page.mouse.click(go.x + go.width / 2, go.y + go.height / 2);
    await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 60, box.y + box.height / 2 + 60, { steps: 4 });
    await expect(panes, 'a press on the line started a drag of its pane').not.toHaveAttribute('data-dragging', /./);
    await page.mouse.up();
    await expect(panes).toHaveAttribute('data-settling', 'true');
  });
  await expect(panes).not.toHaveAttribute('data-settling', 'true');
  await expect(slot, 'a press on the line gave the frame the keys').not.toHaveAttribute('data-keys', 'true');
  expect(repins, 'a press within the settle continued the sharing').toEqual([]);

  await line.getByRole('button', { name: 'Continue sharing' }).click();
  await expect.poll(() => repins).toEqual([`/v1/shares/${HELD.id}/repin`]);
});

test("a person's menu open in the line takes a press while the line grows: Stop sharing stops it", async ({ page }) => {
  await holdable(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await owner(page);
  let changed = false;
  await page.route(`${D}/v1/shares`, (r) =>
    r.request().method() === 'GET' && !changed ? json(r, 200, { shares: [{ ...HELD, held: undefined }] }) : r.fallback(),
  );
  await page.route(`${D}/v1/machines/*/presence`, (r) =>
    json(r, 200, { online: true, attached_by: [{ resource: RES.a1.id, user_id: HELD.grantee_id, name: HELD.grantee_name, mode: 'use' }] }),
  );
  const stopped: string[] = [];
  await page.route(`${D}/v1/shares/*/revoke`, (r) => {
    stopped.push(new URL(r.request().url()).pathname);
    return r.fulfill({ status: 204 });
  });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.a1);
  const panes = workspace(page).getByTestId('panes');
  const line = workspace(page).getByTestId('shared-line');
  await line.getByRole('button', { name: 'Bob Smith (using): actions' }).click();
  const stop = page.getByRole('menuitem', { name: 'Stop sharing with Bob Smith' });
  await expect(stop).toBeVisible();
  await expect(panes).not.toHaveAttribute('data-settling', 'true');
  await held(page, async () => {
    changed = true;
    // The page reads its shares again as it comes back into view.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(line.getByTestId('held-owner')).toBeVisible();
    await expect(panes).toHaveAttribute('data-settling', 'true');
    const box = await stop.boundingBox();
    if (box === null) throw new Error('the menu has no box');
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect.poll(() => stopped, 'the press on the menu was lost').toEqual([`/v1/shares/${HELD.id}/revoke`]);
  });
});

test('a pane header is one row on a phone: at 390 and 320 px every control is on the row and inside it, and the name keeps at least 40 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  const head = workspace(page).getByTestId('pane-head').first();
  const row = head.locator(':scope > div').first();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    // The tiling lays the pane out from the box it measured, which a loaded
    // browser does late: its settle starts only then, so first the pane must
    // span the panes' new box.
    await expect
      .poll(() => page.evaluate((id) => {
        const p = document.querySelector('[data-testid="panes"]')?.getBoundingClientRect();
        const s = document.querySelector(`[data-testid="slot-${id}"]`)?.getBoundingClientRect();
        return p !== undefined && s !== undefined && Math.abs(p.width - s.width) <= 1;
      }, RES.termA.id))
      .toBe(true);
    await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
    const box = await row.boundingBox();
    if (box === null) throw new Error(`no header row at ${width} px`);
    expect(box.x + box.width, `the header is wider than the screen at ${width} px`).toBeLessThanOrEqual(width);
    expect(await row.evaluate((e) => e.scrollWidth - e.clientWidth), `the header overflows at ${width} px`).toBeLessThanOrEqual(0);
    const buttons = row.getByRole('button');
    const n = await buttons.count();
    expect(n).toBeGreaterThan(1);
    for (let i = 0; i < n; i++) {
      const b = buttons.nth(i);
      if (!(await b.isVisible())) continue;
      const bb = await b.boundingBox();
      if (bb === null) continue;
      expect(bb.x + bb.width, `a header button leaves the header at ${width} px`).toBeLessThanOrEqual(box.x + box.width + 0.5);
      expect(Math.abs(bb.y + bb.height / 2 - (box.y + box.height / 2)), `a header button wrapped at ${width} px`).toBeLessThan(4);
    }
    const name = await head.getByTestId('pane-name').evaluate((e) => e.clientWidth);
    expect(name, `the pane's name cut to nothing at ${width} px`).toBeGreaterThanOrEqual(40);
  }
});
