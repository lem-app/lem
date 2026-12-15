// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The fake CP has no sharing, so its answers are routed in the page as the control plane gives
// them: an app of the user's own machine stands in for one that someone else shares, and the
// permit request reaches the fake CP with the share stripped.

import { expect, type Page, type Route } from '@playwright/test';
import { D, RES, go, tab } from './rt.ts';

export const SHARED_APP = RES.a1;
const APP = SHARED_APP;

const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const day = 86_400_000;
export const APP_SHARE = {
  id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9V1',
  machine_id: APP.machine,
  machine_alias: 'alpha',
  resource: APP.id,
  resource_label: APP.label,
  upstream: { port: 8080, family: 'v4' },
  role: 'app.user',
  state: 'active',
  lifetime: (7 * day) / 1000,
  created_at: Date.now() - day,
  invite_expires_at: Date.now() + 5 * day,
  not_after: Date.now() + 6 * day,
  owner_id: 'u_alice',
  owner_name: 'Alice Martin',
  owner_provider: 'Google',
};

/** Before the sign-in. */
export async function asAppGuest(page: Page): Promise<void> {
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    if (!res.ok()) return r.fulfill({ response: res });
    return json(r, res.status(), { ...((await res.json()) as Record<string, unknown>), sharing: true, app_sharing: true });
  });
  await page.route(`${D}/v1/shares`, (r) => json(r, 200, { shares: [] }));
  await page.route(`${D}/v1/shared`, (r) => json(r, 200, { shares: [APP_SHARE], invitations_total: 0 }));
  await page.route(`${D}/v1/shared/*/presence`, (r) => json(r, 200, { online: true, attached_by: [] }));
  await page.route(`${D}/v1/connections`, async (r) => {
    const body = JSON.parse(r.request().postData() ?? '{}') as Record<string, unknown>;
    expect(body.share_id, "the guest's permit request names the share").toBe(APP_SHARE.id);
    delete body.share_id;
    return r.fulfill({ response: await r.fetch({ postData: JSON.stringify(body) }) });
  });
}

/** Opens the shared app from Shared with me, as a pane. */
export async function openSharedApp(page: Page): Promise<void> {
  await go(page, '/shared');
  await page.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${APP.label}` }).click();
  await expect(tab(page, APP)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  // Saved, so that a reload finds the pane: the layout is written a moment after it changes.
  await expect
    .poll(async () => {
      const all = (await (await page.request.get(`${D}/__rt/workspaces`)).json()) as Record<string, { state?: { panes?: { ref: string }[] } }>;
      return Object.values(all).some((w) => w.state?.panes?.some((p) => p.ref === APP.id) === true);
    })
    .toBe(true);
}
