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

// Screenshots of the sharing screens, for design review, as screens.spec.ts
// takes the others: skipped unless RT_SCREENS=1.
//
//   RT_SCREENS=1 scripts/runtime-e2e.sh --project=chromium screens-sharing
//
// The fake CP has no sharing: every sharing answer is replaced in the page
// with page.route, as the real control plane gives it (docs/design/
// sharing-api.md). A terminal shared with the user connects to the fake's
// own terminal (the request is sent without its share_id, and the answer
// says control), so the guest's tab is a live one.

import { expect, test, type Page, type Route } from '@playwright/test';
import { D, RES, U1, U2, go, open, signIn, tab, workspace } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 300_000 });

const OUT = './results/screens/sharing';
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
} as const;
type Size = keyof typeof VIEWPORTS;

async function shot(page: Page, name: string, { full = true, sizes = ['desktop', 'phone'] as Size[] } = {}): Promise<void> {
  for (const size of sizes) {
    await page.setViewportSize(VIEWPORTS[size]);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/${name}-${size}.png`, fullPage: full });
  }
  await page.setViewportSize(VIEWPORTS.desktop);
}
const dialogShot = (page: Page, name: string) => shot(page, name, { full: false });

const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const problem = (route: Route, status: number, code: string, extra: Record<string, unknown> = {}) =>
  route.fulfill({
    status,
    contentType: 'application/problem+json',
    body: JSON.stringify({ type: 'about:blank', title: code, status, code, ...extra }),
  });

const min = 60_000;
const hour = 60 * min;
const day = 24 * hour;
const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_w';
const sid = (n: number) => `shr_01JDX5Q0Z8K3M4N5P6R7S8T9${'ABCDEFGHJKMNPQRSTVWXYZ'[n] ?? 'A'}0`;

type Share = Record<string, unknown>;
/** A share of alpha's shell, made by Ada (u1). */
function share(n: number, over: Share = {}): Share {
  return {
    id: sid(n),
    machine_id: RES.termA.machine,
    machine_alias: 'alpha',
    resource: RES.termA.id,
    resource_label: RES.termA.label,
    role: 'terminal.viewer',
    state: 'invited',
    lifetime: 7 * day / 1000,
    created_at: Date.now() - 2 * hour,
    invite_expires_at: Date.now() + 5 * day,
    owner_id: U1,
    owner_name: 'Ada',
    owner_provider: 'Google',
    ...over,
  };
}
const BOB = { grantee_id: U2, grantee_name: 'Bob Smith', grantee_email: 'bob@example.com', grantee_provider: 'GitHub', grantee_since: Date.now() - 400 * day };
const OWNED = [
  share(1, { state: 'invited', email: 'dave@example.net' }),
  share(2, { state: 'invited' }),
  share(3, { state: 'accepted', role: 'terminal.typist', lifetime: day / 1000, ...BOB }),
  share(4, { state: 'active', grantee_id: 'u_carol', grantee_name: 'Carol Nguyen', grantee_email: 'carol@example.org', grantee_provider: 'Google', not_after: Date.now() + 6.5 * day }),
  share(5, { state: 'active', role: 'terminal.typist', grantee_id: 'u_noam', grantee_name: 'נועם כהן', grantee_provider: 'GitHub', not_after: Date.now() + 20 * hour }),
  share(6, { state: 'revoked', ended_at: Date.now() - 3 * hour, grantee_name: 'Erin' }),
  share(7, { state: 'ended', end_reason: 'lost_on_machine', ended_at: Date.now() - day }),
];

/** What the fake CP does not serve and Settings reads. */
async function settingsAnswers(page: Page): Promise<void> {
  await page.route(`${D}/v1/sessions`, (r) =>
    json(r, 200, {
      provider: 'Google',
      sessions: [{ session_id: 'sd_AAAAAAAAAAAAAAAAAAAA', signed_in_at: Date.now() - 4 * min, agent: 'Chrome on Linux', current: true }],
      machine_changes: [],
    }),
  );
}

/** The owner's list, and presence on alpha. */
async function owner(page: Page, owned: Share[] = OWNED): Promise<void> {
  await settingsAnswers(page);
  await page.route(`${D}/v1/shares`, (r) => (r.request().method() === 'GET' ? json(r, 200, { shares: owned }) : r.fallback()));
  await page.route(`${D}/v1/shared`, (r) => json(r, 200, { shares: [] }));
  await page.route(`${D}/v1/machines/*/presence`, (r) =>
    json(r, 200, {
      online: true,
      attached_by: [
        { resource: RES.termA.id, user_id: U1, mode: 'control', name: 'Ada' },
        { resource: RES.termA.id, user_id: 'u_carol', mode: 'view', name: 'Carol Nguyen' },
      ],
    }),
  );
}

async function shareDialog(page: Page) {
  await go(page, `/machines/${RES.termA.machine}`);
  await page.getByRole('list', { name: 'Terminals' }).getByRole('button', { name: `More: ${RES.termA.label}` }).click();
  await page.getByRole('dialog', { name: RES.termA.label }).getByRole('button', { name: 'Share…' }).click();
  const d = page.getByRole('dialog', { name: `Share ${RES.termA.label}` });
  await expect(d).toBeVisible();
  return d;
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(VIEWPORTS.desktop);
});

test('sharing: the owner shares a terminal', async ({ page }) => {
  await owner(page, []);
  await signIn(page);
  let d = await shareDialog(page);
  await dialogShot(page, '01-share-form-empty');
  await d.getByRole('radio', { name: /Can type/ }).check();
  await d.getByLabel('Email').fill('bob@example.com');
  await dialogShot(page, '02-share-form-typist');
  await d.getByRole('button', { name: 'Invite' }).click();
  await expect(d.getByText(/Never share it because someone contacted you/)).toBeVisible();
  await dialogShot(page, '03-share-typist-warning');
  await page.keyboard.press('Escape');

  // A link invitation, created.
  await page.route(`${D}/v1/shares`, (r) =>
    r.request().method() === 'POST' ? json(r, 201, { share: share(1), token: TOKEN }) : r.fallback(),
  );
  d = await shareDialog(page);
  await d.getByRole('button', { name: 'Create link' }).click();
  await expect(page.getByRole('dialog', { name: 'Invitation ready' })).toBeVisible();
  await dialogShot(page, '04-share-link-ready');
  await page.keyboard.press('Escape');

  // Refusals: the limit, and a sign-in for Can type.
  await page.unroute(`${D}/v1/shares`);
  const many = Array.from({ length: 20 }, (_, i) => share(i, { state: 'invited', resource: RES.termA.id }));
  await owner(page, many);
  await page.route(`${D}/v1/shares`, (r) =>
    r.request().method() === 'POST' ? problem(r, 429, 'limit_reached') : json(r, 200, { shares: many }),
  );
  await page.reload();
  d = await shareDialog(page);
  await d.getByRole('button', { name: 'Create link' }).click();
  await expect(d.getByText(/open invitations/)).toBeVisible();
  await dialogShot(page, '05-share-limit');
});

test('sharing: who has the terminal, and confirming who accepted', async ({ page }) => {
  await owner(page);
  await signIn(page);
  const d = await shareDialog(page);
  await expect(d.getByRole('list', { name: 'People with access' })).toBeVisible();
  await dialogShot(page, '10-share-people');
  await d.getByRole('button', { name: 'Review' }).first().click();
  const c = page.getByRole('dialog', { name: 'Give access?' });
  await expect(c).toBeVisible();
  await dialogShot(page, '11-confirm');

  // Each refusal of Give access.
  const refusals: [string, number, string][] = [
    ['12-confirm-step-up', 401, 'reauth_required'],
    ['13-confirm-changed', 409, 'conflict'],
    ['14-confirm-engine-outdated', 409, 'engine_outdated'],
    ['15-confirm-offline', 503, 'unavailable'],
    ['16-confirm-limit', 429, 'limit_reached'],
  ];
  for (const [name, status, code] of refusals) {
    await page.route(`${D}/v1/shares/*/confirm`, (r) => problem(r, status, code));
    await c.getByRole('button', { name: 'Give access' }).click();
    await page.waitForTimeout(600);
    await dialogShot(page, name);
    await page.unroute(`${D}/v1/shares/*/confirm`);
    // Each from a fresh confirmation.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await go(page, '/settings');
    await page.getByRole('button', { name: 'Review' }).first().click();
    await expect(c).toBeVisible();
  }
});

test('sharing: confirming an account with no verified email, made today', async ({ page }) => {
  const fresh = share(3, {
    state: 'accepted',
    role: 'terminal.typist',
    lifetime: day / 1000,
    grantee_id: U2,
    grantee_name: 'Support Team',
    grantee_provider: 'GitHub',
    grantee_since: Date.now() - 2 * hour,
  });
  await owner(page, [fresh]);
  await signIn(page);
  await go(page, '/settings');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByRole('dialog', { name: 'Give access?' })).toBeVisible();
  await dialogShot(page, '17-confirm-no-email-new-account');
});

test('sharing: Home and Settings', async ({ page }) => {
  await owner(page);
  await signIn(page);
  await expect(page.getByText(/accepted/).first()).toBeVisible();
  await shot(page, '20-home-accepted');
  await go(page, '/settings');
  await expect(page.getByRole('heading', { name: 'Sharing' })).toBeVisible();
  await shot(page, '21-settings-sharing');
});

test('sharing: the owner sees who is connected', async ({ page }) => {
  await owner(page);
  await signIn(page);
  await open(page, RES.termA);
  await expect(workspace(page).getByTestId('shared-line')).toContainText('Carol Nguyen');
  await shot(page, '30-workspace-owner-presence', { full: false });
  await workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true }).click();
  await shot(page, '31-workspace-owner-menu', { full: false });
});

const ALICE = { owner_id: 'u_alice', owner_name: 'Alice Martin', owner_email: 'alice@example.com', owner_provider: 'Google' };
const MINE = [
  share(1, { ...ALICE, state: 'invited', resource_label: 'deploy', machine_alias: 'build-server' }),
  share(2, { owner_id: 'u_dave', owner_name: 'Dave', owner_provider: 'GitHub', state: 'accepted', resource_label: 'logs' }),
  share(3, { ...ALICE, state: 'active', role: 'terminal.typist', not_after: Date.now() + 20 * hour }),
  share(4, { owner_id: 'u_erin', owner_name: 'Erin <img src=x onerror=alert(1)>', owner_provider: 'Google', state: 'active', role: 'terminal.viewer', resource_label: 'notes', not_after: Date.now() + 60 * day }),
  share(5, { owner_id: 'u_frank', owner_name: 'Frank', owner_provider: 'Google', state: 'revoked', ended_at: Date.now() - day }),
];

async function grantee(page: Page, mine: Share[] = MINE): Promise<void> {
  await page.route(`${D}/v1/shares`, (r) => json(r, 200, { shares: [] }));
  await page.route(`${D}/v1/shared`, (r) => json(r, 200, { shares: mine }));
  await page.route(`${D}/v1/shared/*/presence`, (r) =>
    json(r, 200, {
      online: true,
      attached_by: [
        { resource: RES.termA.id, user_id: 'u_alice', mode: 'control', name: 'Alice Martin' },
        { resource: RES.termA.id, user_id: U1, mode: 'control', name: 'Ada' },
      ],
    }),
  );
}

test('sharing: Shared with me', async ({ page }) => {
  await grantee(page, []);
  await signIn(page);
  await go(page, '/shared');
  await expect(page.getByText('Nothing is shared with you yet.')).toBeVisible();
  await shot(page, '40-shared-empty');
  await page.unroute(`${D}/v1/shared`);
  await grantee(page);
  await page.reload();
  await expect(page.getByRole('list', { name: 'Shared with you' })).toBeVisible();
  await shot(page, '41-shared-list');
  await page.getByRole('list', { name: 'Invitations' }).getByRole('button', { name: 'Review' }).click();
  await expect(page.getByRole('dialog', { name: /wants to share a terminal with you/ })).toBeVisible();
  await dialogShot(page, '42-shared-review-invitation');
  await page.keyboard.press('Escape');
  await page.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `More: ${RES.termA.label}` }).click();
  await shot(page, '43-shared-menu', { full: false });
  await page.getByRole('menuitem', { name: 'Report' }).click();
  const rep = page.getByRole('dialog', { name: 'Report' });
  await expect(rep).toBeVisible();
  await dialogShot(page, '44-report');
  await page.route(`${D}/v1/reports`, (r) => problem(r, 429, 'rate_limited', { contact: 'abuse@lem.test' }));
  await rep.getByLabel('Reason').selectOption('phishing');
  await rep.getByRole('button', { name: 'Send report' }).click();
  await expect(rep.getByRole('link', { name: 'abuse@lem.test' })).toBeVisible();
  await dialogShot(page, '45-report-rate-limited');
});

test('sharing: a guest in a terminal shared with them', async ({ page }) => {
  await grantee(page);
  // The guest connection reaches the fake's own terminal: sent without the
  // share, answered with its mode.
  await page.route(`${D}/v1/connections`, async (r) => {
    const body = JSON.parse(r.request().postData() ?? '{}') as Record<string, unknown>;
    if (body.share_id === undefined) return r.fallback();
    delete body.share_id;
    const res = await r.fetch({ postData: JSON.stringify(body) });
    const out = (await res.json()) as Record<string, unknown>;
    return json(r, res.status(), res.ok() ? { ...out, mode: 'control' } : out);
  });
  await signIn(page);
  await go(page, '/shared');
  await page.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${RES.termA.label}` }).click();
  await expect(page).toHaveURL(`${D}/workspace`);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect(workspace(page).getByTestId('shared-line')).toContainText('Shared by Alice Martin');
  await shot(page, '50-guest-workspace', { full: false });

  // Signed in too long ago for Can type: the tab asks for a sign-in.
  await page.unroute(`${D}/v1/connections`);
  await page.route(`${D}/v1/connections`, (r) =>
    (JSON.parse(r.request().postData() ?? '{}') as Record<string, unknown>).share_id === undefined
      ? r.fallback()
      : problem(r, 401, 'reauth_required'),
  );
  await page.reload();
  await expect(workspace(page)).toBeVisible();
  await go(page, '/shared');
  await page.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${RES.termA.label}` }).click();
  await expect(workspace(page).getByRole('link', { name: 'Sign in again' })).toBeVisible({ timeout: 30_000 });
  await shot(page, '51-guest-sign-in-again', { full: false });
});

test('sharing: the invitation page', async ({ page }) => {
  // Signed out: the link names nothing until the visitor signs in.
  await page.goto(`${D}/i#${TOKEN}`);
  await expect(page.getByText('Sign in to see your invitation')).toBeVisible();
  await shot(page, '60-invitation-signed-out');

  const invite = share(1, { ...ALICE, state: 'invited' });
  await grantee(page, []);
  await page.route(`${D}/v1/invitations/lookup`, (r) => json(r, 200, { share: invite }));
  await page.route(`${D}/v1/invitations/accept`, (r) => json(r, 200, { share: { ...invite, state: 'accepted' } }));
  await page.route(`${D}/v1/invitations/decline`, (r) => r.fulfill({ status: 204 }));
  await page.evaluate((t) => sessionStorage.setItem('lem-invitation', t), TOKEN);
  await signIn(page, 'u1', '/i');
  await expect(page.getByRole('button', { name: 'Accept' })).toBeVisible();
  await shot(page, '61-invitation');
  await page.getByRole('button', { name: 'Accept' }).click();
  await expect(page.getByText(/Waiting for Alice Martin/)).toBeVisible();
  await shot(page, '62-invitation-accepted');

  const refusals: [string, number, string][] = [
    ['63-invitation-gone', 404, 'not_found'],
    ['64-invitation-not-for-you', 403, 'invitation_mismatch'],
  ];
  for (const [name, status, code] of refusals) {
    await page.unroute(`${D}/v1/invitations/lookup`);
    await page.route(`${D}/v1/invitations/lookup`, (r) => problem(r, status, code));
    await page.evaluate((t) => sessionStorage.setItem('lem-invitation', t), TOKEN);
    await page.goto(`${D}/i`);
    await expect(page.getByRole('alert')).toBeVisible();
    await shot(page, name);
  }

  // A typist invitation, and a Decline.
  await page.unroute(`${D}/v1/invitations/lookup`);
  await page.route(`${D}/v1/invitations/lookup`, (r) =>
    json(r, 200, { share: { ...invite, role: 'terminal.typist', lifetime: day / 1000 } }),
  );
  await page.evaluate((t) => sessionStorage.setItem('lem-invitation', t), TOKEN);
  await page.goto(`${D}/i`);
  await expect(page.getByRole('button', { name: 'Decline' })).toBeVisible();
  await shot(page, '65-invitation-typist');
  await page.getByRole('button', { name: 'Decline' }).click();
  await expect(page.getByText('Declined. Nothing was shared.')).toBeVisible();
  await shot(page, '66-invitation-declined');
});

test('sharing off: nothing of it shows', async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole('navigation').getByText('Shared with me')).toHaveCount(0);
  await go(page, `/machines/${RES.termA.machine}`);
  await page.getByRole('list', { name: 'Terminals' }).getByRole('button', { name: `More: ${RES.termA.label}` }).click();
  const d = page.getByRole('dialog', { name: RES.termA.label });
  await expect(d.getByRole('button', { name: 'Rename' })).toBeVisible();
  await expect(d.getByRole('button', { name: 'Share…' })).toHaveCount(0);
  await dialogShot(page, '90-off-terminal-dialog');
});
