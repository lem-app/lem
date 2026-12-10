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

// Screenshots of the dashboard's pages, dialogs and states, for design
// review. Not a test: it asserts only what it needs to reach each state, and
// it is skipped unless RT_SCREENS=1 (scripts/runtime-e2e.sh passes it
// through):
//
//   RT_SCREENS=1 scripts/runtime-e2e.sh --project=chromium screens
//
// The images land in web/tests-runtime/out/playwright/screens/: each at
// 1440x900 (-desktop) and 390x844 (-phone), the workspace also at 360x740
// (-small). States the fakes do not produce (an offline or removed machine,
// notices, the sign-in list, relay usage, failures) are API answers replaced
// in the page with page.route; the connections themselves are real.

import type { Page, Route } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, go, open, openConnection, screenshotPage, setLayout, signIn, tab, workspace } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 300_000 });

const OUT = './results/screens';
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
  small: { width: 360, height: 740 },
} as const;
type Size = keyof typeof VIEWPORTS;

/** One image per size: the whole page (full), or the viewport (dialogs, the workspace). */
async function shot(page: Page, name: string, { full = true, sizes = ['desktop', 'phone'] as Size[] } = {}): Promise<void> {
  for (const size of sizes) {
    await page.setViewportSize(VIEWPORTS[size]);
    await page.waitForTimeout(400);
    if (full) await screenshotPage(page, `${OUT}/${name}-${size}.png`);
    else await page.screenshot({ path: `${OUT}/${name}-${size}.png` });
  }
  await page.setViewportSize(VIEWPORTS.desktop);
}
const dialogShot = (page: Page, name: string) => shot(page, name, { full: false });
const banner = (page: Page) => page.getByRole('banner');

const jsonBody = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: status < 300 ? 'application/json' : 'application/problem+json', body: JSON.stringify(body) });
const unavailable = { type: 'about:blank', title: 'The control plane is unavailable', status: 503, code: 'unavailable' };

const min = 60_000;
const day = 24 * 60 * min;
const MIXED = {
  machines: [
    { machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', alias: 'alpha', status: 'active', online: true, key_version: 1 },
    { machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MB', alias: 'beta', status: 'active', online: false, key_version: 1, last_seen: Date.now() - 190 * min },
    { machine_id: 'm_oldbox', alias: 'old-laptop', status: 'revoked', online: false, key_version: 2, last_seen: Date.now() - 9 * day },
  ],
};
const NOTICES = [
  { seq: 2, kind: 'added', machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', alias: 'alpha', at: Date.now() - 30 * min, network: '203.0.113.0/24' },
  { seq: 1, kind: 'rekeyed', machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MB', alias: 'beta', at: Date.now() - 3 * day },
];

/** What the fake CP does not serve: the sign-ins (with the machine
 * changes) and the relay usage, as the real control plane answers them. */
async function securityAnswers(page: Page): Promise<void> {
  await page.route(`${D}/v1/sessions`, (r) =>
    jsonBody(r, 200, {
      provider: 'Google',
      sessions: [
        { session_id: 'sd_AAAAAAAAAAAAAAAAAAAA', signed_in_at: Date.now() - 4 * min, network: '203.0.113.0/24', agent: 'Chrome on Linux', current: true },
        { session_id: 'sd_BBBBBBBBBBBBBBBBBBBB', signed_in_at: Date.now() - 2 * day, network: '2001:db8:1::/48', agent: 'Safari on iOS', current: false },
        { session_id: 'sd_CCCCCCCCCCCCCCCCCCCC', signed_in_at: Date.now() - 6 * day, current: false },
      ],
      machine_changes: NOTICES,
    }),
  );
  await page.route(`${D}/v1/relay/usage`, (r) =>
    jsonBody(r, 200, {
      own: { used: 3.2e9, allowance: 10e9 },
      shared: { used: 0.4e9, allowance: 10e9 },
      resets_at: Date.now() + 21 * day,
    }),
  );
}

/** The machine notices on /v1/me (ADR-0007 §3.4). */
async function withNotices(page: Page): Promise<void> {
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    const me = (await res.json()) as Record<string, unknown>;
    me.notices = NOTICES;
    await jsonBody(r, 200, me);
  });
}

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

test('screens: pages', async ({ page }) => {
  await securityAnswers(page);
  await signIn(page);
  await expect(page.getByRole('list', { name: 'Machines' }).getByRole('listitem').filter({ hasText: 'beta' })).toContainText('nline');
  await page.waitForTimeout(500);
  await shot(page, '02-home');

  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, { machines: [] }));
  await page.reload();
  await expect(page.getByText('Add your first machine')).toBeVisible();
  await shot(page, '03-home-empty');
  await page.unroute(`${D}/v1/machines`);

  await withNotices(page);
  await page.reload();
  await expect(page.getByTestId('machine-notices')).toContainText('2 machine changes');
  await shot(page, '04-home-notices');
  await page.unroute(`${D}/v1/me`);
  await page.reload();
  await expect(page.getByRole('list', { name: 'Machines' })).toBeVisible();

  await go(page, '/apps');
  await expect(page.getByRole('list', { name: 'Apps' })).toBeVisible();
  await shot(page, '05-apps');
  await go(page, '/terminals');
  await expect(page.getByRole('list', { name: 'Terminals' })).toBeVisible();
  await shot(page, '06-terminals');
  await go(page, '/machines');
  await expect(page.getByRole('list', { name: 'Machines' })).toBeVisible();
  await shot(page, '07-machines');

  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, MIXED));
  await page.reload();
  const removed = page.getByRole('button', { name: /^Removed/ });
  await expect(removed).toHaveAttribute('aria-expanded', 'false');
  await shot(page, '08-machines-mixed');
  await removed.click();
  await expect(page.getByText('old-laptop')).toBeVisible();
  await shot(page, '08c-machines-removed-open');
  // Closed again: this browser keeps it, and the pages below start closed.
  await removed.click();
  await page.unroute(`${D}/v1/machines`);

  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 503, unavailable));
  await page.reload();
  await expect(page.getByText('unavailable').first()).toBeVisible();
  await shot(page, '08b-machines-error', { sizes: ['desktop'] });
  await page.unroute(`${D}/v1/machines`);

  await page.reload();
  // Two of its terminals stopped, which the fake host does not make.
  await page.route(`${D}/v1/machines/m_01JDX5Q0Z8K3M4N5P6R7S8T9MA/resources`, async (r) => {
    const body = (await (await r.fetch()).json()) as { resources: unknown[] };
    const ended = (id: string, label: string, state: string) => ({
      ref: { kind: 'terminal', id },
      label,
      created_at: Date.now() - 2 * day,
      updated_at: Date.now() - 5 * min,
      state,
      attached: 0,
    });
    body.resources.push(ended('trm_01JDX5Q0Z8K3M4N5P6R7S8T9TC', 'build', 'exited'), ended('trm_01JDX5Q0Z8K3M4N5P6R7S8T9TD', 'logs', 'stopped'));
    await jsonBody(r, 200, body);
  });
  await go(page, '/machines/m_01JDX5Q0Z8K3M4N5P6R7S8T9MA');
  await expect(page.getByRole('list', { name: 'Terminals' })).toBeVisible();
  const stopped = page.getByRole('button', { name: /^Stopped/ });
  await expect(stopped).toHaveAttribute('aria-expanded', 'false');
  await shot(page, '09-machine');
  await stopped.click();
  await expect(page.getByRole('list', { name: 'Stopped terminals' })).toBeVisible();
  await shot(page, '09c-machine-stopped-open');
  await stopped.click();
  await page.unroute(`${D}/v1/machines/m_01JDX5Q0Z8K3M4N5P6R7S8T9MA/resources`);

  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, MIXED));
  await go(page, '/machines/m_01JDX5Q0Z8K3M4N5P6R7S8T9MB');
  await page.reload();
  await expect(page.getByRole('list', { name: 'Terminals' })).toBeVisible();
  await shot(page, '09b-machine-offline', { sizes: ['desktop'] });
  await page.unroute(`${D}/v1/machines`);

  await go(page, '/enroll');
  await expect(page.getByLabel('Code')).toBeVisible();
  await shot(page, '10-enroll-step1');

  await go(page, '/settings');
  await expect(page.getByRole('list', { name: 'Sessions' })).toBeVisible();
  await shot(page, '11-settings');
  await page.getByRole('button', { name: 'Sign out everywhere' }).click();
  await expect(page.getByRole('alertdialog', { name: 'Sign out everywhere' })).toBeVisible();
  await shot(page, '11b-settings-sign-out-everywhere', { sizes: ['desktop'] });

  await go(page, '/nothing-here');
  await page.waitForTimeout(300);
  await shot(page, '12-not-found', { sizes: ['desktop'] });
});

test('screens: dialogs', async ({ page }) => {
  await securityAnswers(page);
  await withNotices(page);
  await signIn(page);
  await go(page, '/machines/m_01JDX5Q0Z8K3M4N5P6R7S8T9MA');
  await expect(page.getByRole('list', { name: 'Terminals' })).toBeVisible();
  const header = page.getByRole('banner');
  const escape = async () => {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  };

  await header.getByRole('button', { name: 'Create', exact: true }).click();
  const create = page.getByRole('dialog', { name: 'Create' });
  await expect(create).toBeVisible();
  await dialogShot(page, '20-dialog-create');
  await create.getByRole('button', { name: /^New terminal/ }).click();
  await expect(page.getByRole('dialog', { name: 'New terminal' })).toBeVisible();
  await dialogShot(page, '21-dialog-new-terminal');
  await escape();

  await page.getByRole('main').getByRole('button', { name: 'Connect app', exact: true }).click();
  const app = page.getByRole('dialog', { name: 'Connect an app' });
  await expect(app).toBeVisible();
  await dialogShot(page, '22-dialog-connect-app');
  // A port served by another user: the approval step (the fake CP answers port 9999 so).
  await app.getByLabel('Name', { exact: true }).fill('ollama');
  await app.getByLabel('Loopback port').fill('9999');
  await app.getByRole('button', { name: 'Connect and open' }).click();
  await expect(app.getByRole('button', { name: 'Connect anyway' })).toBeVisible();
  await dialogShot(page, '23-dialog-connect-app-approval');
  await escape();

  await page.getByRole('list', { name: 'Terminals' }).getByRole('button', { name: `More: ${RES.termA.label}` }).first().click();
  const resource = page.getByRole('dialog', { name: RES.termA.label });
  await expect(resource.getByText('Terminal session')).toBeVisible();
  await dialogShot(page, '24-dialog-resource');
  await resource.getByRole('button', { name: 'Stop terminal' }).click();
  await expect(resource.getByRole('alertdialog')).toBeVisible();
  await dialogShot(page, '25-dialog-resource-confirm');
  await resource.getByRole('button', { name: 'Cancel' }).click();
  await resource.getByRole('button', { name: 'Rename', exact: true }).click();
  const rename = page.getByRole('dialog', { name: 'Rename terminal' });
  await rename.getByLabel('Name').fill('Shell');
  await dialogShot(page, '25b-dialog-rename');
  await escape();
  await page.getByRole('list', { name: 'Apps' }).getByRole('button', { name: `More: ${RES.a1.label}` }).click();
  await expect(page.getByRole('dialog', { name: RES.a1.label }).getByText('Address')).toBeVisible();
  await dialogShot(page, '24b-dialog-resource-app');
  await escape();

  await header.getByRole('button', { name: 'Search' }).click();
  const search = page.getByRole('dialog', { name: 'Search' });
  await search.getByRole('combobox', { name: 'Search' }).fill('a');
  await expect(search.getByRole('option').first()).toBeVisible();
  await dialogShot(page, '26-dialog-search');
  await escape();

  await header.getByRole('button', { name: /^Security activity/ }).click();
  await expect(page.getByRole('dialog', { name: 'Security activity' })).toBeVisible();
  await page.waitForTimeout(500);
  await dialogShot(page, '27-dialog-security-activity');
  await escape();

  await page.getByRole('button', { name: 'Remove machine' }).click();
  await expect(page.getByRole('alertdialog', { name: 'Remove alpha' })).toBeVisible();
  await dialogShot(page, '28-dialog-remove-machine');
  await page.keyboard.press('Escape');
});

test('screens: workspace', async ({ page }) => {
  await signIn(page);
  await go(page, '/workspace');
  await expect(page.getByText('Nothing open yet')).toBeVisible();
  await shot(page, '30-workspace-empty', { full: false, sizes: ['desktop', 'phone', 'small'] });

  await open(page, RES.termA);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-path', 'direct');
  await page.waitForTimeout(1000);
  await shot(page, '31-workspace-terminal-rail-open', { full: false, sizes: ['desktop', 'phone', 'small'] });

  await openConnection(page, RES.termA);
  await dialogShot(page, '32-dialog-connection');
  await page.keyboard.press('Escape');

  const rail = workspace(page).getByRole('button', { name: 'Resources', exact: true });
  await rail.click();
  await expect(rail).toHaveAttribute('aria-pressed', 'false');
  await shot(page, '33-workspace-rail-closed', { full: false, sizes: ['desktop'] });
  await rail.click();

  await open(page, RES.a1);
  await page.waitForTimeout(1000);
  await shot(page, '34-workspace-app', { full: false, sizes: ['desktop', 'phone', 'small'] });

  await setLayout(page, 'split');
  await workspace(page).getByRole('button', { name: /^Right pane/ }).click();
  await tab(page, RES.termA).getByRole('button').first().click();
  await page.waitForTimeout(800);
  await shot(page, '35-workspace-split', { full: false, sizes: ['desktop'] });
  // A pane's More menu, open (opened at each size: a resize may close it).
  const more = workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true });
  for (const size of ['desktop', 'phone'] as Size[]) {
    await page.setViewportSize(VIEWPORTS[size]);
    await page.waitForTimeout(400);
    await more.click();
    await expect(page.getByRole('menu', { name: `More: ${RES.termA.label}` })).toBeVisible();
    await page.screenshot({ path: `${OUT}/35b-workspace-pane-more-${size}.png` });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
  }
  await page.setViewportSize(VIEWPORTS.desktop);
  await setLayout(page, 'stack');
  await page.waitForTimeout(800);
  await shot(page, '36-workspace-stack', { full: false, sizes: ['desktop'] });
  await setLayout(page, 'single');

  // Connecting: the connection request never answers.
  await page.route(`${D}/v1/connections`, () => {});
  await open(page, RES.termB, { expectOpen: false });
  await expect(tab(page, RES.termB)).toHaveAttribute('data-status', /loading|connecting/);
  await page.waitForTimeout(500);
  await shot(page, '37-workspace-connecting', { full: false });
  await page.unroute(`${D}/v1/connections`);

  // Failed: the control plane refuses the connection.
  await page.route(`${D}/v1/connections`, (r) => jsonBody(r, 503, unavailable));
  await open(page, RES.a3, { expectOpen: false });
  await expect(tab(page, RES.a3)).toHaveAttribute('data-status', 'failed', { timeout: 30_000 });
  await page.waitForTimeout(500);
  await shot(page, '38-workspace-failed', { full: false });
});

// The workspace from the control plane after a reload (on a phone one
// pane, the focused one): the tab shown on the left connects,
// the one on the right waits for its machine (beta, offline in MIXED), and
// the one in no pane is not connected yet. Then the "Add to workspace"
// picker, and a pane's "+": two tabs of one app, side by side.
test('screens: workspace kept, the picker, a second tab of an app', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await open(page, RES.a1);
  await open(page, RES.termB);
  await setLayout(page, 'split');
  const wb = workspace(page);
  await tab(page, RES.termA).getByRole('button').first().click();
  await wb.getByRole('button', { name: /^Right pane/ }).click();
  await tab(page, RES.termB).getByRole('button').first().click();
  // Written to the control plane about a second after the last change.
  await page.waitForTimeout(1500);
  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, MIXED));
  await page.reload();
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect(tab(page, RES.termB)).toHaveAttribute('data-status', 'offline');
  await expect(tab(page, RES.a1)).toHaveAttribute('data-status', 'idle');
  await page.waitForTimeout(1000);
  await shot(page, '60-workspace-kept', { full: false, sizes: ['desktop', 'phone', 'small'] });
  await page.unroute(`${D}/v1/machines`);

  await wb.getByRole('button', { name: 'Add to workspace' }).click();
  const picker = page.getByRole('dialog', { name: 'Add to workspace' });
  // Only what can be opened: beta is offline, so only alpha is listed.
  await expect(picker.getByRole('list', { name: 'alpha' })).toBeVisible();
  await expect(picker.getByRole('list', { name: 'beta' })).toHaveCount(0);
  await shot(page, '61-dialog-add-to-workspace', { full: false, sizes: ['desktop', 'phone', 'small'] });
  await picker.getByRole('searchbox').fill('app');
  await page.waitForTimeout(300);
  await shot(page, '62-dialog-add-to-workspace-filtered', { full: false, sizes: ['phone'] });
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();

  // The app on the right (the focused pane), then that pane's +: a second
  // tab of it, which takes the right pane; the first then goes on the left.
  await tab(page, RES.a1).getByRole('button').first().click();
  await expect(tab(page, RES.a1)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await wb.getByRole('button', { name: `Open ${RES.a1.label} in another tab` }).click();
  await expect(tab(page, RES.a1)).toHaveCount(2);
  await wb.getByRole('button', { name: /^Left pane/ }).click();
  await tab(page, RES.a1).first().getByRole('button').first().click();
  for (const i of [0, 1]) await expect(tab(page, RES.a1).nth(i)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await page.waitForTimeout(1500);
  await shot(page, '63-workspace-app-twice', { full: false, sizes: ['desktop', 'phone', 'small'] });
});

// An offline machine's last reported terminal and app (beta in MIXED):
// "Machine offline", what they last reported, no Open or Resume, after the
// online machine's, dimmed; the workspace rail leaves them out. Then alpha
// too reports offline while its terminal is open: the tab stays as it is,
// and the rail has nothing to open.
test('screens: offline machine', async ({ page }) => {
  await securityAnswers(page);
  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, MIXED));
  await signIn(page);
  await expect(page.getByRole('list', { name: 'Apps' }).getByText('Machine offline').first()).toBeVisible();
  await shot(page, '50-offline-home');

  await go(page, '/terminals');
  await expect(page.getByRole('list', { name: 'Terminals' }).getByText('Machine offline')).toBeVisible();
  await shot(page, '51-offline-terminals');
  await go(page, '/apps');
  await expect(page.getByRole('list', { name: 'Apps' }).getByText('Machine offline')).toBeVisible();
  await shot(page, '52-offline-apps');
  await go(page, '/machines/m_01JDX5Q0Z8K3M4N5P6R7S8T9MB');
  await expect(page.getByRole('list', { name: 'Terminals' }).getByText('Machine offline')).toBeVisible();
  await shot(page, '53-offline-machine');

  const escape = async () => {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  };
  await page.getByRole('list', { name: 'Terminals' }).getByRole('button', { name: `More: ${RES.termB.label}` }).click();
  await expect(page.getByRole('dialog', { name: RES.termB.label }).getByText('machine offline')).toBeVisible();
  await dialogShot(page, '54-offline-dialog-terminal');
  await escape();
  await page.getByRole('list', { name: 'Apps' }).getByRole('button', { name: `More: ${RES.a3.label}` }).click();
  await expect(page.getByRole('dialog', { name: RES.a3.label }).getByText('machine offline')).toBeVisible();
  await dialogShot(page, '55-offline-dialog-app');
  await escape();

  await banner(page).getByRole('button', { name: 'Search' }).click();
  await page.getByRole('dialog', { name: 'Search' }).getByRole('combobox', { name: 'Search' }).fill('a');
  await expect(page.getByRole('option').filter({ hasText: 'machine offline' }).first()).toBeVisible();
  await dialogShot(page, '56-offline-search');
  await escape();

  await open(page, RES.termA);
  await page.waitForTimeout(1000);
  await shot(page, '57-offline-workspace-rail', { full: false });

  // alpha reports offline too; its open terminal keeps its tab and pane.
  await page.unroute(`${D}/v1/machines`);
  const allDown = { machines: MIXED.machines.map((m) => (m.machine_id === 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA' ? { ...m, online: false, last_seen: Date.now() - 2 * min } : m)) };
  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, allDown));
  // The inventory is read again on focus, at most every 15 s.
  await page.waitForTimeout(15_500);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const rail = page.getByRole('complementary', { name: 'Resources' });
  await expect(rail.getByText('Nothing running to open.')).toBeVisible();
  await expect(rail.getByRole('list')).toHaveCount(0);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
  await shot(page, '58-offline-workspace-open-tab', { full: false });
});

test('screens: enrollment', async ({ page }) => {
  // A sign-in older than the step-up window.
  await page.goto(`${D}/auth/login?as=u1&stale=1&return_to=${encodeURIComponent('/enroll')}`);
  await expect(page.getByRole('link', { name: 'Confirm it is you' })).toBeVisible();
  await shot(page, '40-enroll-step-up');

  await signIn(page, 'u1', '/enroll');
  await page.getByLabel('Code').fill('ZZZZ-ZZZZ');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForTimeout(800);
  await shot(page, '41-enroll-code-error', { sizes: ['desktop'] });

  await page.getByLabel('Code').fill('BCDF-GHJK');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByTestId('key-fingerprint')).toBeVisible();
  await shot(page, '42-enroll-verify');

  await page.getByLabel('Name it').fill('new-box');
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText("Last step: type yes in the machine's terminal.")).toBeVisible();
  await shot(page, '43-enroll-confirm');

  // The machine joins: the next poll of the list has it, online.
  const joined = { machine_id: 'm_newbox', alias: 'new-box', status: 'active', online: true, key_version: 1 };
  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, { machines: [...MIXED.machines, joined] }));
  await expect(page.getByText('new-box has joined and is online.')).toBeVisible();
  await shot(page, '44-enroll-joined');
  await page.unroute(`${D}/v1/machines`);
});
