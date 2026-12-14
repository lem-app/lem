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

// The fake CP has no sharing, so its answers are routed in the page as the
// control plane gives them; the permit request reaches the fake CP with the
// share stripped and comes back with mode "view". The rest is the dashboard's.

import { expect, type Page, type Route } from '@playwright/test';
import { D, RES, go, signIn, tab } from './rt.ts';

const T = RES.termA;
export const SHARE_ID = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9V0';
const day = 86_400_000;

const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

export const VIEW_SHARE = {
  id: SHARE_ID,
  machine_id: T.machine,
  machine_alias: 'alpha',
  resource: T.id,
  resource_label: T.label,
  role: 'terminal.viewer',
  state: 'active',
  lifetime: (7 * day) / 1000,
  created_at: Date.now() - day,
  invite_expires_at: Date.now() + 5 * day,
  not_after: Date.now() + 6 * day,
  owner_id: 'u_alice',
  owner_name: 'Alice Martin',
  owner_provider: 'Google',
};

export interface Viewer {
  permits(): number;
  strays(): number;
  /** From now on the permit says control, as for a Can type share. */
  control(): void;
  share(over: Record<string, unknown>): void;
}

/** cid is the connection the answer gave; none if refused. */
export interface Permit {
  transport: unknown;
  replaces: unknown;
  cid?: string;
}

/** Counts requests other than the first 'auto' one and the single relay-only
 * replacement the dashboard falls back to when it does not connect within
 * AUTO_FALLBACK_MS, as on a loaded machine. */
export function straysOf(made: readonly Permit[]): number {
  const [first, second, ...rest] = made;
  let n = rest.length;
  if (first !== undefined && first.transport !== 'auto') n++;
  if (second !== undefined && (second.transport !== 'relay' || first?.cid === undefined || second.replaces !== first.cid)) n++;
  return n;
}

export async function asViewer(page: Page): Promise<Viewer> {
  let mode: 'view' | 'control' = 'view';
  const made: Permit[] = [];
  let share: Record<string, unknown> = VIEW_SHARE;
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    if (!res.ok()) return r.fulfill({ response: res });
    return json(r, res.status(), { ...((await res.json()) as Record<string, unknown>), sharing: true });
  });
  await page.route(`${D}/v1/shares`, (r) => json(r, 200, { shares: [] }));
  await page.route(`${D}/v1/shared`, (r) => json(r, 200, { shares: [share], invitations_total: 0 }));
  await page.route(`${D}/v1/shared/*/presence`, (r) =>
    json(r, 200, { online: true, attached_by: [{ resource: T.id, user_id: 'u_alice', mode: 'control', name: 'Alice Martin' }] }),
  );
  await page.route(`${D}/v1/connections`, async (r) => {
    const body = JSON.parse(r.request().postData() ?? '{}') as Record<string, unknown>;
    expect(body.share_id, "the guest's permit request names the share").toBe(SHARE_ID);
    const p: Permit = { transport: body.transport, replaces: body.replaces };
    made.push(p);
    delete body.share_id;
    const res = await r.fetch({ postData: JSON.stringify(body) });
    const out = (await res.json()) as Record<string, unknown>;
    if (res.ok() && typeof out.cid === 'string') p.cid = out.cid;
    return json(r, res.status(), res.ok() ? { ...out, mode } : out);
  });
  return {
    permits: () => made.length,
    strays: () => straysOf(made),
    control: () => {
      mode = 'control';
    },
    share: (over) => {
      share = { ...VIEW_SHARE, ...over };
    },
  };
}

/** `typist` opens as a Can type guest, the permit saying control. */
export async function openAsViewer(page: Page, { expectOpen = true, typist = false } = {}): Promise<Viewer> {
  const v = await asViewer(page);
  if (typist) {
    v.control();
    v.share({ role: 'terminal.typist' });
  }
  await signIn(page);
  await go(page, '/shared');
  await page.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${T.label}` }).click();
  // /workspace redirects to /workspaces.
  await expect(page).toHaveURL(new RegExp(`^${D}/workspaces?$`));
  if (expectOpen) await expect(tab(page, T)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  return v;
}
