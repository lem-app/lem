// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, skipped unless RT_SCREENS=1. The fake CP has
// no sharing, so every sharing answer is routed in the page as the control
// plane gives it.

import type { Page, Route } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, HOST_API, RES, type Res, U1, U2, accountMenu, activityDialog, go, open, screenshotPage, signIn, tab, workspace } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';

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
    if (full) await screenshotPage(page, `${OUT}/${name}-${size}.png`);
    else await page.screenshot({ path: `${OUT}/${name}-${size}.png` });
  }
  await page.setViewportSize(VIEWPORTS.desktop);
}
const dialogShot = (page: Page, name: string) => shot(page, name, { full: false });

/** Full screen fixes the window's size: each size is entered, taken and left. */
async function fullScreenShot(page: Page, name: string, enter: () => Promise<void>, then?: () => Promise<void>): Promise<void> {
  for (const size of ['desktop', 'phone'] as Size[]) {
    await page.setViewportSize(VIEWPORTS[size]);
    await enter();
    if (then !== undefined) await then();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/${name}-${size}.png` });
    if (then !== undefined) await page.keyboard.press('Escape');
    await page.getByTestId('exit-full').click();
    await expect(page.getByTestId('exit-full')).toHaveCount(0);
  }
  await page.setViewportSize(VIEWPORTS.desktop);
}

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
const TITLE = `Share "${RES.termA.label}"`;

type Share = Record<string, unknown>;
function share(n: number, over: Share = {}): Share {
  return {
    id: sid(n),
    machine_id: RES.termA.machine,
    // Only the owner is told what the machine is called.
    ...(over.owner_id === undefined ? { machine_alias: 'alpha' } : {}),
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
const CAROL = { grantee_id: 'u_carol', grantee_name: 'Carol Nguyen', grantee_email: 'carol@example.org', grantee_provider: 'Google' };
const OWNED = [
  share(1, { state: 'invited', email: 'dave@example.net' }),
  share(2, { state: 'invited' }),
  share(3, { state: 'accepted', role: 'terminal.typist', lifetime: day / 1000, ...BOB }),
  share(4, { state: 'active', ...CAROL, not_after: Date.now() + 6.5 * day }),
  share(5, { state: 'active', role: 'terminal.typist', grantee_id: 'u_noam', grantee_name: 'נועם כהן', grantee_provider: 'GitHub', not_after: Date.now() + 20 * hour }),
  share(6, { state: 'revoked', ended_at: Date.now() - 3 * hour, grantee_id: 'u_erin', grantee_name: 'Erin' }),
  share(7, { state: 'ended', end_reason: 'lost_on_machine', ended_at: Date.now() - day }),
];
const ADA_HERE = { resource: RES.termA.id, user_id: U1, mode: 'control', name: 'Ada' };
const CAROL_HERE = { resource: RES.termA.id, user_id: 'u_carol', mode: 'view', name: 'Carol Nguyen' };
const NOAM_HERE = { resource: RES.termA.id, user_id: 'u_noam', mode: 'control', name: 'נועם כהן' };

/** Answers Settings reads that the fake CP does not serve. */
async function settingsAnswers(page: Page): Promise<void> {
  await page.route(`${D}/v1/sessions`, (r) =>
    json(r, 200, {
      provider: 'Google',
      sessions: [{ session_id: 'sd_AAAAAAAAAAAAAAAAAAAA', signed_in_at: Date.now() - 4 * min, current: true }],
      machine_changes: [],
    }),
  );
}

async function owner(page: Page, owned: Share[] = OWNED, here: Share[] = [ADA_HERE, CAROL_HERE]): Promise<void> {
  await settingsAnswers(page);
  await page.route(`${D}/v1/shares`, (r) => (r.request().method() === 'GET' ? json(r, 200, { shares: owned }) : r.fallback()));
  await page.route(`${D}/v1/shared`, (r) => json(r, 200, { shares: [], invitations_total: 0 }));
  await page.route(`${D}/v1/machines/*/presence`, (r) => json(r, 200, { online: true, attached_by: here }));
}

async function oldEngine(page: Page): Promise<void> {
  await page.route(`${D}/v1/machines`, async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { machines: Record<string, unknown>[] };
    for (const m of body.machines) if (m.machine_id === RES.termA.machine) m.engine_version = 'v0.1.6';
    return json(r, res.status(), body);
  });
}

async function shareDialog(page: Page) {
  await go(page, `/machines/${RES.termA.machine}`);
  await page.getByRole('list', { name: 'Terminals' }).getByRole('button', { name: `More: ${RES.termA.label}` }).click();
  await page.getByRole('dialog', { name: RES.termA.label }).getByRole('button', { name: 'Share…' }).click();
  const d = page.getByRole('dialog', { name: TITLE });
  await expect(d).toBeVisible();
  return d;
}

async function sharingOn(page: Page): Promise<void> {
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    if (!res.ok()) return r.fulfill({ response: res });
    return json(r, res.status(), { ...((await res.json()) as Record<string, unknown>), sharing: true });
  });
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(VIEWPORTS.desktop);
  await sharingOn(page);
});

test('sharing: the owner shares a terminal', async ({ page }) => {
  await owner(page, []);
  await signIn(page);
  let d = await shareDialog(page);
  await dialogShot(page, '01-share-form-email');
  await d.locator('label').filter({ hasText: 'Create a link' }).click();
  await dialogShot(page, '02-share-form-link');
  await d.locator('label').filter({ hasText: 'Invite by email' }).click();
  await d.getByRole('radio', { name: /Can type/ }).check({ force: true });
  await d.getByRole('textbox', { name: 'Email' }).fill('bob@example.com');
  await dialogShot(page, '03-share-form-typist');
  await d.getByRole('button', { name: 'Invite' }).click();
  await expect(d.getByText(/Never share it because someone contacted you/)).toBeVisible();
  await dialogShot(page, '04-share-typist-warning');
  await page.keyboard.press('Escape');

  await page.route(`${D}/v1/shares`, (r) =>
    r.request().method() === 'POST' ? json(r, 201, { share: share(1), token: TOKEN }) : r.fallback(),
  );
  d = await shareDialog(page);
  await d.locator('label').filter({ hasText: 'Create a link' }).click();
  await d.getByRole('button', { name: 'Create link' }).click();
  await expect(page.getByRole('dialog', { name: 'Send this invitation link' })).toBeVisible();
  await dialogShot(page, '05-share-link-ready');
  await page.keyboard.press('Escape');
  await page.unroute(`${D}/v1/shares`);
  await owner(page, []);
  await page.route(`${D}/v1/shares`, (r) =>
    r.request().method() === 'POST'
      ? json(r, 201, { share: share(1, { email: 'bob@example.com' }), token: TOKEN })
      : r.fallback(),
  );
  d = await shareDialog(page);
  await d.getByRole('textbox', { name: 'Email' }).fill('bob@example.com');
  await d.getByRole('button', { name: 'Invite' }).click();
  await expect(page.getByRole('dialog', { name: 'Send this link to bob@example.com' })).toBeVisible();
  await dialogShot(page, '06-share-email-ready');
  await page.keyboard.press('Escape');

  await page.unroute(`${D}/v1/shares`);
  const many = Array.from({ length: 20 }, (_, i) => share(i, { state: 'invited', email: `person${i}@example.net` }));
  await owner(page, many);
  await page.route(`${D}/v1/shares`, (r) =>
    r.request().method() === 'POST' ? problem(r, 429, 'limit_reached') : json(r, 200, { shares: many }),
  );
  await page.reload();
  d = await shareDialog(page);
  await d.getByRole('button', { name: 'Add people' }).click();
  await d.locator('label').filter({ hasText: 'Create a link' }).click();
  await d.getByRole('button', { name: 'Create link' }).click();
  await expect(d.getByText(/open invitations/)).toBeVisible();
  await dialogShot(page, '07-share-limit');
});

test('sharing: an engine too old to share', async ({ page }) => {
  await owner(page, []);
  await oldEngine(page);
  await signIn(page);
  const d = await shareDialog(page);
  await expect(d.getByTestId('engine-outdated')).toBeVisible();
  await dialogShot(page, '08-share-engine-outdated');
});

test('sharing: who has the terminal, and confirming who accepted', async ({ page }) => {
  await owner(page);
  await signIn(page);
  const d = await shareDialog(page);
  await expect(d.getByRole('list', { name: 'People and invitations' })).toBeVisible();
  await dialogShot(page, '10-share-people');
  await d.getByRole('button', { name: 'Add people' }).click();
  await dialogShot(page, '10b-share-people-add');
  await d.getByRole('button', { name: 'More: dave@example.net' }).click();
  await dialogShot(page, '10c-share-row-menu');
  await page.keyboard.press('Escape');

  await page.route(`${D}/v1/shares/*/revoke`, (r) => r.fulfill({ status: 204 }));
  await page.route(`${D}/v1/shares`, (r) =>
    r.request().method() === 'POST'
      ? json(r, 201, { share: share(9, { email: 'dave@example.net' }), token: TOKEN })
      : r.fallback(),
  );
  await d.getByRole('button', { name: 'More: dave@example.net' }).click();
  await page.getByRole('menuitem', { name: 'New link (the old one stops working)' }).click();
  await expect(page.getByRole('dialog', { name: 'Send this link to dave@example.net' })).toBeVisible();
  await dialogShot(page, '10d-share-new-link');
  await page.keyboard.press('Escape');
  await page.unroute(`${D}/v1/shares`);
  await page.unroute(`${D}/v1/shares/*/revoke`);
  await owner(page);

  await go(page, '/settings');
  await page.getByRole('button', { name: 'Review' }).first().click();
  const c = page.getByRole('dialog', { name: 'Give access?' });
  await expect(c).toBeVisible();
  await dialogShot(page, '11-confirm');

  // A sign-in needed goes straight to its own screen, so it is not here.
  const refusals: [string, number, string][] = [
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
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await go(page, '/settings');
    await page.getByRole('button', { name: 'Review' }).first().click();
    await expect(c).toBeVisible();
  }

  const accepted = OWNED[2] as Share;
  await page.route(`${D}/v1/shares/*/confirm`, (r) =>
    json(r, 200, { share: { ...accepted, state: 'active', not_after: Date.now() + day } }),
  );
  await c.getByRole('button', { name: 'Give access' }).click();
  await expect(page.getByRole('dialog', { name: 'Access given' })).toBeVisible();
  await dialogShot(page, '18-confirm-given');
});

test('sharing: back from the sign-in Give access needs', async ({ page }) => {
  await owner(page);
  await signIn(page);
  // A full load, as the sign-in's return is.
  await page.goto(`${D}/settings?confirm=${sid(3)}`);
  await expect(page.getByRole('dialog', { name: 'Give access?' })).toBeVisible();
  await dialogShot(page, '12-confirm-signed-in');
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
  await dialogShot(page, '17-confirm-risky');
});

test('sharing: Home, Activity, Settings, and the note when someone accepts', async ({ page }) => {
  await owner(page);
  await signIn(page);
  // An acceptance waits in Activity, behind the avatar's dot; Home has no notice of its own.
  await expect(accountMenu(page)).toHaveAccessibleName(/^Account menu, [^,]+, \d+ new$/);
  await expect(page.getByRole('main')).not.toContainText('accepted your invitation');
  await shot(page, '20-home-accepted');
  const needs = (await activityDialog(page)).getByRole('list', { name: 'Needs you' });
  await expect(needs).toContainText('accepted your invitation');
  await dialogShot(page, '20a-activity-accepted');
  await needs.getByRole('button', { name: 'Review' }).first().click();
  await expect(page.getByRole('dialog', { name: 'Give access?' })).toBeVisible();
  await page.keyboard.press('Escape');
  await go(page, '/settings');
  await expect(page.getByRole('heading', { name: 'Sharing' })).toBeVisible();
  await shot(page, '21-settings-sharing');

  await page.unroute(`${D}/v1/shares`);
  let accepted = false;
  const invited = share(8, { state: 'invited', email: 'bob@example.com', role: 'terminal.typist', lifetime: day / 1000 });
  await page.route(`${D}/v1/shares`, (r) =>
    json(r, 200, { shares: [accepted ? { ...invited, state: 'accepted', ...BOB } : invited] }),
  );
  await go(page, '/apps');
  await page.waitForTimeout(500);
  accepted = true;
  await expect(page.getByTestId('toast')).toBeVisible({ timeout: 20_000 });
  await shot(page, '22-toast-accepted', { full: false });
});

test('sharing: the owner sees who is connected', async ({ page }) => {
  let calls = 0;
  await owner(page);
  const owned = OWNED.map((s) => (s.id === sid(3) ? { ...s, state: 'active', not_after: Date.now() + 20 * hour } : s));
  await page.unroute(`${D}/v1/shares`);
  await page.route(`${D}/v1/shares`, (r) => (r.request().method() === 'GET' ? json(r, 200, { shares: owned }) : r.fallback()));
  await page.unroute(`${D}/v1/machines/*/presence`);
  await page.route(`${D}/v1/machines/*/presence`, (r) => {
    calls++;
    const bob = { resource: RES.termA.id, user_id: U2, mode: 'control', name: 'Bob Smith' };
    return json(r, 200, { online: true, attached_by: calls > 2 ? [ADA_HERE, CAROL_HERE, bob] : [ADA_HERE, CAROL_HERE] });
  });
  await signIn(page);
  await open(page, RES.termA);
  await expect(workspace(page).getByTestId('shared-line')).toContainText('Carol Nguyen');
  await expect(page.getByTestId('toast').filter({ hasText: '"Bob Smith" joined' })).toBeVisible({ timeout: 15_000 });
  await shot(page, '30-workspace-owner-presence', { full: false });
  await expect(workspace(page).getByTestId('shared-line')).toContainText('Bob Smith');
  await page.getByTestId('toasts').getByRole('button', { name: 'Dismiss' }).first().click();
  await workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true }).click();
  await shot(page, '31-workspace-owner-menu', { full: false });
  await page.keyboard.press('Escape');
  await workspace(page).getByRole('button', { name: 'Bob Smith (can type): actions' }).click();
  await shot(page, '32-workspace-presence-name-menu', { full: false });
  await page.keyboard.press('Escape');

  const full = async () => {
    await workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Full screen' }).click();
    await expect(page.getByTestId('presence-pill')).toBeVisible();
  };
  await fullScreenShot(page, '33-workspace-full-screen-presence', full);
  await fullScreenShot(page, '34-workspace-full-screen-stop', full, () =>
    page.getByTestId('presence-pill').getByRole('button').click(),
  );

  await page.route(`${D}/v1/shares/*/revoke`, (r) => r.fulfill({ status: 204 }));
  await workspace(page).getByRole('button', { name: 'Bob Smith (can type): actions' }).click();
  await page.getByRole('menuitem', { name: 'Stop sharing with Bob Smith' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Stopped sharing' })).toBeVisible();
  await shot(page, '35-workspace-stopped-toast', { full: false });
});

const ALICE = { owner_id: 'u_alice', owner_name: 'Alice Martin', owner_email: 'alice@example.com', owner_provider: 'Google' };
const MINE = [
  share(1, { ...ALICE, state: 'invited', resource_label: 'deploy' }),
  share(2, { owner_id: 'u_dave', owner_name: 'Dave', owner_provider: 'GitHub', state: 'accepted', resource_label: 'logs' }),
  share(3, { ...ALICE, state: 'active', role: 'terminal.typist', lifetime: day / 1000, not_after: Date.now() + 20 * hour }),
  share(4, { owner_id: 'u_erin', owner_name: 'Erin <img src=x onerror=alert(1)>', owner_provider: 'Google', state: 'active', role: 'terminal.viewer', resource_label: 'notes', lifetime: 7 * day / 1000, not_after: Date.now() + 6 * day }),
  share(5, { owner_id: 'u_frank', owner_name: 'Frank', owner_provider: 'Google', state: 'revoked', ended_at: Date.now() - day }),
];

async function grantee(page: Page, mine: Share[] = MINE): Promise<void> {
  await page.route(`${D}/v1/shares`, (r) => json(r, 200, { shares: [] }));
  await page.route(`${D}/v1/shared`, (r) => json(r, 200, { shares: mine, invitations_total: mine.filter((s) => s.state === 'invited').length }));
  await page.route(`${D}/v1/shared/*/presence`, (r) =>
    json(r, 200, {
      online: true,
      attached_by: [
        { resource: RES.termA.id, user_id: 'u_alice', mode: 'control', name: 'Alice Martin' },
        { resource: RES.termA.id, user_id: U1, mode: 'control', name: 'Ada' },
        { resource: RES.termA.id, mode: 'view' },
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
  await go(page, '/');
  await page.reload();
  await expect(page.getByTestId('new-count').first()).toBeVisible();
  await shot(page, '41a-nav-badge', { full: false });
  await go(page, '/shared');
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
  await page.route(`${D}/v1/shares/*/leave`, (r) => r.fulfill({ status: 204 }));
  await rep.getByLabel('Reason').selectOption('phishing');
  await rep.getByRole('button', { name: 'Send report' }).click();
  await expect(rep.getByRole('link', { name: 'abuse@lem.test' })).toBeVisible();
  await dialogShot(page, '45-report-rate-limited-and-left');
});

test('sharing: access given while the user is elsewhere', async ({ page }) => {
  let given = false;
  const waiting = share(3, { ...ALICE, state: 'accepted', role: 'terminal.typist', lifetime: day / 1000 });
  await page.route(`${D}/v1/shares`, (r) => json(r, 200, { shares: [] }));
  await page.route(`${D}/v1/shared`, (r) =>
    json(r, 200, { shares: [given ? { ...waiting, state: 'active', not_after: Date.now() + day - min } : waiting], invitations_total: 0 }),
  );
  await signIn(page);
  await page.waitForTimeout(500);
  given = true;
  await expect(page.getByTestId('toast')).toBeVisible({ timeout: 20_000 });
  await shot(page, '46-toast-given', { full: false });
});

test('sharing: a guest in a terminal shared with them', async ({ page }) => {
  await grantee(page);
  // Sent on to the fake's own terminal without the share, answered with its mode.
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
  await expect(page).toHaveURL(new RegExp(`^${D}/workspaces/`));
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect(workspace(page).getByTestId('shared-line')).toContainText('Alice Martin (owner)');
  await shot(page, '50-guest-workspace', { full: false });
  await fullScreenShot(page, '50b-guest-full-screen', async () => {
    await workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Full screen' }).click();
    await expect(page.getByTestId('presence-pill')).toBeVisible();
  });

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

test('sharing: a guest viewing a terminal (Can view): live, refused, ended', async ({ page }) => {
  // The fake engine plays the owner's side; its window is 100 x 30 until it says otherwise.
  const owner = async (q: string) => expect((await fetch(`${HOST_API}/view?${q}`)).status).toBe(200);
  const v = await openAsViewer(page);
  const ws = workspace(page);
  const end = ws.getByTestId('view-end');
  await owner('do=size&cols=132&rows=50');
  await expect(ws.getByTestId('view-size')).toHaveText(/132×50$/);
  await shot(page, '52-guest-view-live', { full: false });

  // An engine too old to view resets the view before its reply.
  await owner('do=end');
  await expect(end).toHaveAttribute('data-reason', 'ended');
  await owner('do=refuse-next');
  await end.getByRole('button', { name: 'Try again' }).click();
  await expect(end).toHaveAttribute('data-reason', 'refused', { timeout: 30_000 });
  await shot(page, '53-guest-view-refused', { full: false });

  await end.getByRole('button', { name: 'Try again' }).click();
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await owner('do=end');
  await expect(end).toHaveText('The view ended.Try again');
  await shot(page, '54-guest-view-ended', { full: false });

  v.share({ state: 'revoked', ended_at: Date.now() });
  await expect(end).toHaveText(/stopped sharing\.$/, { timeout: 15_000 });
  await shot(page, '55-guest-view-ended-stopped', { full: false });
});

test('sharing: the invitation page', async ({ page }) => {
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
  await expect(page.getByRole('heading', { name: /You accepted/ })).toBeVisible();
  await shot(page, '62-invitation-accepted');

  const refusals: [string, number, string][] = [
    ['63-invitation-gone', 404, 'not_found'],
    ['64-invitation-wrong-account', 403, 'invitation_mismatch'],
  ];
  for (const [name, status, code] of refusals) {
    await page.unroute(`${D}/v1/invitations/lookup`);
    await page.route(`${D}/v1/invitations/lookup`, (r) => problem(r, status, code));
    await page.evaluate((t) => sessionStorage.setItem('lem-invitation', t), TOKEN);
    await page.goto(`${D}/i`);
    await expect(page.getByRole('alert')).toBeVisible();
    await shot(page, name);
  }

  await page.unroute(`${D}/v1/invitations/lookup`);
  await page.route(`${D}/v1/invitations/lookup`, (r) =>
    json(r, 200, { share: { ...invite, role: 'terminal.typist', lifetime: day / 1000 } }),
  );
  await page.evaluate((t) => sessionStorage.setItem('lem-invitation', t), TOKEN);
  await page.goto(`${D}/i`);
  await expect(page.getByRole('button', { name: 'Decline', exact: true })).toBeVisible();
  await shot(page, '65-invitation-typist');
  await page.getByRole('button', { name: 'Report and decline' }).click();
  await expect(page.getByRole('dialog', { name: 'Report' })).toBeVisible();
  await dialogShot(page, '65b-invitation-report-and-decline');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Decline', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Invitation declined' })).toBeVisible();
  await shot(page, '66-invitation-declined');
});

test('sharing off: nothing of it shows', async ({ page }) => {
  await page.unroute(`${D}/v1/me`);
  await signIn(page);
  await expect(page.getByRole('navigation').getByText('Shared with me')).toHaveCount(0);
  await go(page, `/machines/${RES.termA.machine}`);
  await page.getByRole('list', { name: 'Terminals' }).getByRole('button', { name: `More: ${RES.termA.label}` }).click();
  const d = page.getByRole('dialog', { name: RES.termA.label });
  await expect(d.getByRole('button', { name: 'Rename' })).toBeVisible();
  await expect(d.getByRole('button', { name: 'Share…' })).toHaveCount(0);
  await dialogShot(page, '90-off-terminal-dialog');
});

test('sharing: stopping a shared terminal', async ({ page }) => {
  await owner(page);
  await signIn(page);
  await go(page, `/machines/${RES.termA.machine}`);
  await page.getByRole('list', { name: 'Terminals' }).getByRole('button', { name: `More: ${RES.termA.label}` }).click();
  const d = page.getByRole('dialog', { name: RES.termA.label });
  await d.getByRole('button', { name: 'Stop terminal' }).click();
  await expect(d.getByTestId('stop-ends-sharing')).toBeVisible();
  await dialogShot(page, '91-stop-shared-terminal');
});

test('sharing: a blank pane offers what is Shared with me', async ({ page }) => {
  await page.unroute(`${D}/v1/me`);
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    if (!res.ok()) return r.fulfill({ response: res });
    return json(r, res.status(), { ...((await res.json()) as Record<string, unknown>), sharing: true, app_sharing: true });
  });
  const ALICE_OWNS = { owner_id: 'u_alice', owner_name: 'Alice Martin', owner_provider: 'Google' };
  await grantee(page, [
    share(1, { ...ALICE_OWNS, state: 'active', resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZA', resource_label: 'deploy' }),
    share(2, { ...ALICE_OWNS, state: 'active', role: 'app.user', resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9ZB', resource_label: 'grafana' }),
    share(3, { owner_id: 'u_frank', owner_name: 'Frank', owner_provider: 'Google', state: 'revoked', resource_label: 'old logs', ended_at: Date.now() - day }),
  ]);
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await workspace(page).getByTestId('pane-head').first().getByRole('button', { name: 'Split right' }).click();
  const blank = workspace(page).getByTestId('empty-pane');
  await expect(blank.getByRole('list', { name: 'Shared with me' })).toBeVisible();
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 800 });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/blank-pane-shared-${width}.png` });
  }
});

test('sharing: a share chosen in a blank pane opens in that pane', async ({ page }) => {
  await grantee(page, [
    share(1, {
      owner_id: 'u_alice', owner_name: 'Alice Martin', owner_provider: 'Google', state: 'active', role: 'terminal.typist',
      machine_id: RES.termB.machine, resource: RES.termB.id, resource_label: 'deploy',
    }),
  ]);
  // Sent on to the fake's own terminal without the share, answered with its mode.
  await page.route(`${D}/v1/connections`, async (r) => {
    const body = JSON.parse(r.request().postData() ?? '{}') as Record<string, unknown>;
    if (body.share_id === undefined) return r.fallback();
    delete body.share_id;
    const res = await r.fetch({ postData: JSON.stringify(body) });
    const out = (await res.json()) as Record<string, unknown>;
    return json(r, res.status(), res.ok() ? { ...out, mode: 'control' } : out);
  });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  const heads = workspace(page).getByTestId('pane-head');
  const blank = workspace(page).getByTestId('empty-pane');
  await heads.filter({ has: tab(page, RES.termA) }).getByRole('button', { name: 'Split right' }).click();
  await open(page, RES.a1);
  // The blank pane between the two, not the last.
  await heads.filter({ has: tab(page, RES.termA) }).getByRole('button', { name: 'Split right' }).click();
  await expect(blank).toBeVisible();
  const spot = await blank.boundingBox();
  // By keyboard, as the user's own rows open.
  await blank.getByRole('list', { name: 'Shared with me' }).getByRole('button', { name: /deploy/ }).focus();
  await page.keyboard.press('Enter');
  await expect(tab(page, RES.termB)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect(blank).toHaveCount(0);
  await expect(heads).toHaveCount(3);
  const x = async (r: Res) => (await heads.filter({ has: tab(page, r) }).boundingBox())?.x ?? NaN;
  const [a, b, c] = [await x(RES.termA), await x(RES.termB), await x(RES.a1)];
  expect(a).toBeLessThan(b);
  expect(b).toBeLessThan(c);
  expect(Math.abs(b - (spot?.x ?? NaN))).toBeLessThan(40);
});
