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

// Lem's tab shell under the fake CP's "own-tab" and "lem-shell" hooks: how a
// spec reaches a live bar, as specs/own-tab-shell.spec.ts does, for the
// specs that only need to get there (screens-tab-bar.spec.ts). Kept beside
// own-tab-shell's own copies so a spec split out of it can import them.

import { expect, type BrowserContext, type Page } from '@playwright/test';
import { D, RES, U1, coreOf, type Res } from './rt.ts';

export const tabOf = async (r: Res, user = U1) => `https://t${await coreOf(r, user)}.u.lem.test`;

/** One of the fake CP's tab routes (/__rt/tab/<path>): reset, me-names, presence, … */
export async function tabRt(path: string, body: unknown = {}): Promise<void> {
  const r = await fetch(`${D}/__rt/tab/${path}`, { method: 'POST', body: JSON.stringify(body) });
  expect(r.status).toBeLessThan(300);
}

/** The dashboard's confirm page (no Workspace intent came): its armed Open. */
export async function confirm(p: Page): Promise<void> {
  const card = p.getByTestId('own-tab-confirm');
  await expect(card).toBeVisible({ timeout: 30_000 });
  const open = card.getByRole('button', { name: 'Open', exact: true });
  for (let i = 0; i < 3; i++) {
    await open.click({ timeout: 15_000 });
    try {
      await p.waitForURL((u) => !u.pathname.startsWith('/tab/'), { timeout: 5_000 });
      return;
    } catch {
      if (!(await card.isVisible())) return;
    }
  }
  throw new Error('the confirm page did not leave /tab/ after three armed presses');
}

/** A shell page at path on r's t host, through the dashboard's confirm page. */
export async function shellAt(context: BrowserContext, r: Res, path = '/__lem/tab/start', user = U1): Promise<Page> {
  const p = await context.newPage();
  await p.goto(`${await tabOf(r, user)}${path}`);
  await confirm(p);
  return p;
}

/** The bar is up and the connection open. */
export async function live(p: Page): Promise<void> {
  await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 30_000 });
  await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
}

/** Sharing on, and u1's share of `of` as the dashboard lists it to its
 * grantee (the fake does not serve the sharing routes). */
export async function guestOf(context: BrowserContext, of: Res = RES.termA, role = 'terminal.typist', share = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1'): Promise<void> {
  await context.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), sharing: true, ...(of.id.startsWith('app_') ? { app_sharing: true } : {}) } });
  });
  await context.route(`${D}/v1/shares`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"shares":[]}' }));
  await context.route(`${D}/v1/shared`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        shares: [
          {
            id: share,
            machine_id: of.machine,
            machine_alias: 'alpha',
            resource: of.id,
            resource_label: of.label,
            role,
            state: 'active',
            lifetime: 86_400,
            created_at: Date.now() - 3_600_000,
            invite_expires_at: Date.now() + 86_400_000,
            not_after: Date.now() + 3_600_000,
            owner_id: U1,
            owner_name: 'Ada',
            owner_provider: 'Google',
          },
        ],
        invitations_total: 0,
      }),
    }),
  );
}
