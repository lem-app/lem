// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Giving access where little of the dialog is in sight: why nothing happened must be. The fake CP has no
// sharing, so its answers are routed in the page as the control plane gives them.

import type { Route } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, go, RES, signIn, U1, U2 } from '../lib/rt.ts';

const day = 86_400_000;
const json = (r: Route, status: number, body: unknown, contentType = 'application/json') =>
  r.fulfill({ status, contentType, body: JSON.stringify(body) });

// On the low one the dialog scrolls as a whole, on the other its body does and the buttons stay.
for (const height of [320, 600]) test(`${height} px high: why access was not given is brought into sight`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height });
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    if (!res.ok()) return r.fulfill({ response: res });
    return json(r, res.status(), { ...((await res.json()) as Record<string, unknown>), sharing: true });
  });
  const share = {
    id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9D0',
    machine_id: RES.termA.machine,
    machine_alias: 'alpha',
    resource: RES.termA.id,
    resource_label: RES.termA.label,
    role: 'terminal.typist',
    state: 'accepted',
    lifetime: day / 1000,
    created_at: Date.now() - 3_600_000,
    invite_expires_at: Date.now() + 5 * day,
    owner_id: U1,
    owner_name: 'Ada',
    owner_provider: 'Google',
    grantee_id: U2,
    grantee_name: 'Bob Smith',
  };
  await page.route(`${D}/v1/shares`, (r) => json(r, 200, { shares: [share] }));
  await page.route(`${D}/v1/shared`, (r) => json(r, 200, { shares: [], invitations_total: 0 }));
  await page.route(`${D}/v1/sessions`, (r) => json(r, 200, { provider: 'Google', sessions: [], machine_changes: [] }));
  await page.route(`${D}/v1/shares/*/confirm`, (r) =>
    json(r, 409, { type: 'about:blank', title: 'conflict', status: 409, code: 'conflict' }, 'application/problem+json'),
  );
  await signIn(page);
  await go(page, '/settings/sharing');
  await page.getByRole('button', { name: 'Review' }).first().click();
  const d = page.getByRole('dialog', { name: 'Give access?' });
  await d.getByRole('button', { name: 'Give access' }).click();
  await expect(d.getByText('This invitation changed while you were looking')).toBeInViewport({ ratio: 1 });
});
