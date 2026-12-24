// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The fake control plane has no sharing: what it would answer to an owner, but for the sign-in, which is its own.

import { type Locator, type Page, expect } from '@playwright/test';
import { D, RES, U1, go } from './rt.ts';

export async function shareAnswers(page: Page): Promise<void> {
  const me = async () => (await (await page.request.get(`${D}/v1/me`)).json()) as { step_up_fresh?: boolean };
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    if (!res.ok()) return r.fulfill({ response: res });
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), sharing: true } });
  });
  await page.route(`${D}/v1/shared`, (r) => r.fulfill({ json: { shares: [], invitations_total: 0 } }));
  await page.route(`${D}/v1/shares`, async (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { shares: [] } });
    if ((await me()).step_up_fresh !== true)
      return r.fulfill({ status: 401, contentType: 'application/problem+json', body: JSON.stringify({ type: 'about:blank', title: 'Recent sign-in required', status: 401, code: 'reauth_required' }) });
    const asked = r.request().postDataJSON() as { machine_id: string; resource: string; role: string; lifetime: number; email?: string };
    await r.fulfill({
      status: 201,
      json: {
        share: {
          id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9A0', machine_id: asked.machine_id, machine_alias: 'alpha', resource: asked.resource, resource_label: RES.termA.label,
          role: asked.role, state: 'invited', lifetime: asked.lifetime, email: asked.email, created_at: Date.now(), invite_expires_at: Date.now() + 86_400_000,
          owner_id: U1, owner_name: 'Ada', owner_provider: 'Google',
        },
        token: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_w',
      },
    });
  });
}

export async function shareForm(page: Page): Promise<Locator> {
  await go(page, `/machines/${RES.termA.machine}`);
  await page.getByRole('list', { name: 'Terminals' }).getByRole('button', { name: `More: ${RES.termA.label}` }).click();
  await page.getByRole('dialog', { name: RES.termA.label }).getByRole('button', { name: 'Share…' }).click();
  const d = page.getByRole('dialog', { name: `Share "${RES.termA.label}"` });
  await expect(d).toBeVisible();
  return d;
}
