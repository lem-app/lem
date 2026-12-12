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

// The line under a pane's header (a share's line: Shared, Continue
// sharing; ADR-0015 §8.1) is not part of the header's drag handle: a
// pointer press on one of its buttons is that button's click, starts no
// drag and gives the pane's frame no keys. The fake CP has no sharing: GET
// /v1/me is told it is on, and the owner's shares are answered here.

import type { Page, Route } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, U1, activate, open, setGlobalHooks, signIn, workspace } from '../lib/rt.ts';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const day = 24 * 60 * 60_000;
/** u1's share of app one with Bob, active, held: the program on its port changed. */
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

/** Sharing on (apps too), u1's shares, and no one connected. Returns the repins asked for. */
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
  await setGlobalHooks(['panes']);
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
