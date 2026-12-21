// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Not a test: screenshots for design review, asserting only what reaching each state needs,
// skipped unless RT_SCREENS=1. States the fakes do not produce are API answers replaced with
// page.route; the connections themselves are real.

import type { Page, Route } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activityDialog, go, open, safariKeyboard, screenshotPage, signIn, tab } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 300_000 });

const OUT = './results/screens';
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
  small: { width: 360, height: 740 },
} as const;
type Size = keyof typeof VIEWPORTS;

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

/** What the fake CP does not serve, answered as the real control plane does. */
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
      connected: ['fake'],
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
  await expect(page.getByRole('list', { name: 'Sign-in providers' })).toContainText('Connected');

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

  await activityDialog(page);
  await page.waitForTimeout(500);
  await dialogShot(page, '27-dialog-activity');
  await escape();

  await page.getByRole('button', { name: 'Remove machine' }).click();
  await expect(page.getByRole('alertdialog', { name: 'Remove alpha' })).toBeVisible();
  await dialogShot(page, '28-dialog-remove-machine');
  await page.keyboard.press('Escape');
});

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
  await shot(page, '57-offline-workspace', { full: false });

  await page.unroute(`${D}/v1/machines`);
  const allDown = { machines: MIXED.machines.map((m) => (m.machine_id === 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA' ? { ...m, online: false, last_seen: Date.now() - 2 * min } : m)) };
  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, allDown));
  // The inventory is read again on focus, at most every 15 s.
  await page.waitForTimeout(15_500);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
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

  const joined = { machine_id: 'm_newbox', alias: 'new-box', status: 'active', online: true, key_version: 1 };
  await page.route(`${D}/v1/machines`, (r) => jsonBody(r, 200, { machines: [...MIXED.machines, joined] }));
  await expect(page.getByText('new-box has joined and is online.')).toBeVisible();
  await shot(page, '44-enroll-joined');
  await page.unroute(`${D}/v1/machines`);
});

// What shows above Safari's keyboard: the visible part only, as it comes up and scrolled to the end.
test('screens: dialogs above the keyboard', async ({ page }) => {
  for (const width of [320, 390]) {
    const left = 340;
    await page.setViewportSize({ width, height: 844 });
    await signIn(page, 'u1', '/machines/m_01JDX5Q0Z8K3M4N5P6R7S8T9MA');
    await expect(page.getByRole('list', { name: 'Terminals' })).toBeVisible();
    for (const [item, name, file] of [
      ['New terminal', 'New terminal', 'new-terminal'],
      ['Connect an app', 'Connect an app', 'connect-app'],
    ] as const) {
      await banner(page).getByRole('button', { name: 'Create', exact: true }).click();
      await page.getByRole('dialog', { name: 'Create' }).getByRole('button', { name: new RegExp(`^${item}`) }).click();
      const d = page.getByRole('dialog', { name });
      await expect(d).toBeVisible();
      await safariKeyboard(page, left);
      await page.waitForTimeout(400);
      const clip = { x: 0, y: 0, width, height: left };
      await page.screenshot({ path: `${OUT}/40-keyboard-${file}-${width}.png`, clip });
      await d.evaluate((el) => (el.scrollTop = el.scrollHeight));
      await page.waitForTimeout(200);
      await page.screenshot({ path: `${OUT}/40-keyboard-${file}-${width}-end.png`, clip });
      await safariKeyboard(page, null);
      await page.keyboard.press('Escape');
      await expect(d).toBeHidden();
    }
  }
});
