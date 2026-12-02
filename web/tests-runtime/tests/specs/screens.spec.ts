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

// Screenshots of the dashboard's screens and states, for design review. Not
// a test: it asserts only what it needs to reach each state, and it is
// skipped unless RT_SCREENS=1 (scripts/runtime-e2e.sh passes it through):
//
//   RT_SCREENS=1 scripts/runtime-e2e.sh --project=chromium screens
//
// The images land in web/tests-runtime/out/playwright/screens/. States the
// fakes do not produce (an offline or removed machine, notices, the sign-in
// list, failures) are API answers replaced in the page with page.route; the
// connections themselves are real.

import { expect, test, type Page, type Route } from '@playwright/test';
import { D, RES, go, open, signIn, tab } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 300_000 });

const OUT = './results/screens';
const VIEWPORTS = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const;

/** Both widths, each a full-page image. */
async function shot(page: Page, name: string, { full = true, phone = true } = {}): Promise<void> {
  await page.setViewportSize(VIEWPORTS.desktop);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/${name}-desktop.png`, fullPage: full });
  if (!phone) return;
  await page.setViewportSize(VIEWPORTS.phone);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/${name}-phone.png`, fullPage: full });
  await page.setViewportSize(VIEWPORTS.desktop);
}

const jsonBody = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: status < 300 ? 'application/json' : 'application/problem+json', body: JSON.stringify(body) });
const unavailable = { type: 'about:blank', title: 'The control plane is unavailable', status: 503, code: 'unavailable' };

const min = 60_000;
const MIXED = {
  machines: [
    { machine_id: 'm_alpha', alias: 'alpha', status: 'active', online: true, key_version: 1 },
    { machine_id: 'm_beta', alias: 'beta', status: 'active', online: false, key_version: 1, last_seen: Date.now() - 190 * min },
    { machine_id: 'm_oldbox', alias: 'old-laptop', status: 'revoked', online: false, key_version: 2, last_seen: Date.now() - 9 * 24 * 60 * min },
  ],
};

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(VIEWPORTS.desktop);
});

test('screens: signed out', async ({ page }) => {
  await page.goto(D);
  await expect(page.getByRole('link', { name: /Sign in/ })).toBeVisible();
  await shot(page, '01-signed-out');
  await page.goto(`${D}/enroll`);
  await expect(page.getByRole('link', { name: /Sign in/ })).toBeVisible();
  await shot(page, '01b-signed-out-enroll');
});

test('screens: machines', async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole('list', { name: 'Machines' }).getByRole('listitem').filter({ hasText: 'beta' })).toContainText('nline');
  await shot(page, '02-machines');

  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, MIXED));
  await page.reload();
  await expect(page.getByText('old-laptop')).toBeVisible();
  await shot(page, '03-machines-mixed');

  await page.unroute(`${D}/v1/machines`);
  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, { machines: [] }));
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, '04-machines-empty');

  await page.unroute(`${D}/v1/machines`);
  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 503, unavailable));
  await page.reload();
  await expect(page.getByText('unavailable')).toBeVisible();
  await shot(page, '05-machines-error', { phone: false });
  await page.unroute(`${D}/v1/machines`);

  // The machine banner (ADR-0007 §3.4), one line.
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    const me = (await res.json()) as Record<string, unknown>;
    me.notices = [
      { seq: 2, kind: 'added', machine_id: 'm_alpha', alias: 'alpha', at: Date.now() - 30 * min, network: '203.0.113.0/24' },
      { seq: 1, kind: 'rekeyed', machine_id: 'm_beta', alias: 'beta', at: Date.now() - 3 * 24 * 60 * min },
    ];
    await jsonBody(r, 200, me);
  });
  await page.reload();
  await expect(page.getByTestId('machine-notices')).toContainText('2 machine changes');
  await shot(page, '06-machines-notices');
  await page.unroute(`${D}/v1/me`);

  await go(page, '/nothing-here');
  await page.waitForTimeout(300);
  await shot(page, '07-not-found', { phone: false });
});

test('screens: a machine', async ({ page }) => {
  await signIn(page);
  await go(page, '/machines/m_alpha');
  await expect(page.getByRole('list', { name: 'Terminals' })).toBeVisible();
  await shot(page, '08-machine');

  // A port served by another user: the approval (fakecp answers port 9999 so).
  await page.getByLabel('App name').fill('ollama');
  await page.getByLabel('Loopback port').fill('9999');
  await page.getByRole('button', { name: 'Publish app' }).click();
  await expect(page.getByRole('button', { name: 'Publish anyway' })).toBeVisible();
  await shot(page, '09-machine-foreign-listener');
  await page.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('button', { name: 'Remove machine' }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await shot(page, '10-machine-remove-confirm');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();

  // Stopping a terminal and deleting an app ask first; each is cancelled.
  const terminals = page.getByRole('list', { name: 'Terminals' });
  await terminals.getByRole('button', { name: 'Stop' }).first().click();
  await expect(terminals.getByRole('alertdialog')).toBeVisible();
  await shot(page, '10b-terminal-stop-confirm');
  await page.keyboard.press('Escape');
  const apps = page.getByRole('list', { name: 'Apps' });
  await apps.getByRole('button', { name: 'Delete' }).first().click();
  await expect(apps.getByRole('alertdialog')).toBeVisible();
  await shot(page, '10c-app-delete-confirm');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);

  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, { machines: [{ ...MIXED.machines[0], status: 'revoked' }, MIXED.machines[1]] }));
  await page.reload();
  await expect(page.getByText('was removed')).toBeVisible();
  await shot(page, '11-machine-removed', { phone: false });
  await page.unroute(`${D}/v1/machines`);

  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, MIXED));
  await go(page, '/machines/m_beta');
  await expect(page.getByRole('list', { name: 'Terminals' })).toBeVisible();
  await shot(page, '12-machine-offline', { phone: false });
});

test('screens: workspace', async ({ page }) => {
  await signIn(page);
  await go(page, '/workspace');
  await page.waitForTimeout(300);
  await shot(page, '13-workspace-empty', { phone: false });

  await open(page, RES.termA);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-path', 'direct');
  await page.waitForTimeout(1000);
  await shot(page, '14-workspace-terminal-direct', { full: false });

  await page.getByRole('button', { name: 'Relay only' }).click();
  await expect(tab(page, RES.termA)).toHaveAttribute('data-path', 'relay', { timeout: 30_000 });
  await page.waitForTimeout(1000);
  await shot(page, '15-workspace-terminal-relay', { full: false });

  await open(page, RES.a1);
  await page.waitForTimeout(1000);
  await shot(page, '16-workspace-app-open', { full: false });

  await page.getByRole('button', { name: 'Split' }).click();
  await page.waitForTimeout(500);
  await shot(page, '17-workspace-split', { full: false, phone: false });
  await page.getByRole('button', { name: /Single pane/ }).click();

  // Connecting: the connection request never answers.
  await page.route(`${D}/v1/connections`, () => {});
  await open(page, RES.termB, { expectOpen: false });
  await expect(tab(page, RES.termB)).toHaveAttribute('data-status', /loading|connecting/);
  await page.waitForTimeout(500);
  await shot(page, '18-workspace-connecting', { full: false });
  await page.unroute(`${D}/v1/connections`);

  // Failed: the control plane refuses the connection.
  await page.route(`${D}/v1/connections`, (r) => jsonBody(r, 503, unavailable));
  await open(page, RES.a3, { expectOpen: false });
  await expect(tab(page, RES.a3)).toHaveAttribute('data-status', 'failed', { timeout: 30_000 });
  await page.waitForTimeout(500);
  await shot(page, '19-workspace-failed', { full: false });
});

test('screens: enrollment', async ({ page }) => {
  // A sign-in older than the step-up window.
  await page.goto(`${D}/auth/login?as=u1&stale=1&return_to=${encodeURIComponent('/enroll')}`);
  await expect(page.getByRole('link', { name: 'Confirm it is you' })).toBeVisible();
  await shot(page, '20-enroll-step-up');

  await signIn(page, 'u1', '/enroll');
  await expect(page.getByLabel('Code')).toBeVisible();
  await shot(page, '21-enroll-code');

  await page.getByLabel('Code').fill('ZZZZ-ZZZZ');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForTimeout(800);
  await shot(page, '22-enroll-code-error', { phone: false });

  await page.getByLabel('Code').fill('BCDF-GHJK');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByTestId('key-fingerprint')).toBeVisible();
  await shot(page, '23-enroll-review');

  await page.getByLabel('Name it').fill('new-box');
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText("Last step: type yes in the machine's terminal.")).toBeVisible();
  await shot(page, '24-enroll-done');

  // The machine joins: the next poll of the list has it, online.
  const joined = { machine_id: 'm_newbox', alias: 'new-box', status: 'active', online: true, key_version: 1 };
  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, { machines: [...MIXED.machines, joined] }));
  await expect(page.getByText('new-box has joined and is online.')).toBeVisible();
  await shot(page, '24b-enroll-connected');
  await page.unroute(`${D}/v1/machines`);
});

test('screens: enrollment, an account with no email', async ({ page }) => {
  await signIn(page, 'u2', '/enroll');
  await page.getByLabel('Code').fill('BCDF-GHJK');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByTestId('key-fingerprint')).toBeVisible();
  await shot(page, '25-enroll-review-no-email', { phone: false });
});

test('screens: sign-ins', async ({ page }) => {
  await signIn(page);
  await page.route(`${D}/v1/sessions`, (r) =>
    jsonBody(r, 200, {
      provider: 'Google',
      sessions: [
        { session_id: 'sd_AAAAAAAAAAAAAAAAAAAA', signed_in_at: Date.now() - 4 * min, network: '203.0.113.0/24', agent: 'Chrome on Linux', current: true },
        { session_id: 'sd_BBBBBBBBBBBBBBBBBBBB', signed_in_at: Date.now() - 2 * 24 * 60 * min, network: '2001:db8:1::/48', agent: 'Safari on iOS', current: false },
        { session_id: 'sd_CCCCCCCCCCCCCCCCCCCC', signed_in_at: Date.now() - 6 * 24 * 60 * min, current: false },
      ],
    }),
  );
  await go(page, '/sessions');
  await expect(page.getByRole('list', { name: 'Sessions' })).toBeVisible();
  await shot(page, '26-sessions');
  await page.getByRole('button', { name: 'Sign out everywhere' }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await shot(page, '27-sessions-confirm', { phone: false });
});
