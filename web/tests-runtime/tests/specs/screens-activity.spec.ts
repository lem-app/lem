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

// Activity, for design review: the avatar with and without its dot, the
// account menu with Activity, and the Activity dialog with both sections,
// with Recent only (Browser notifications blocked), and with nothing. Not a
// test. Skipped unless RT_SCREENS=1:
//
//   scripts/preview.sh screens-activity
//
// Images: activity-<width>-<state>.png under results/screens/preview/
// (scripts/preview.sh copies them out). The fake CP has no sign-ins,
// notices or sharing: those answers are replaced in the page.

import type { Page, Route } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, U1, accountMenu, activityDialog, go, open, resourceFrame, signIn, tab } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';
const min = 60_000;
const day = 24 * 60 * min;

const json = (r: Route, status: number, body: unknown) =>
  r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const NOTICE = {
  seq: 3,
  kind: 'added',
  machine_id: RES.termA.machine,
  alias: 'alpha',
  at: Date.now() - 30 * min,
  network: '203.0.113.0/24',
};

const SESSIONS = [
  { session_id: 'sd_AAAAAAAAAAAAAAAAAAAA', signed_in_at: Date.now() - 4 * min, network: '203.0.113.0/24', agent: 'Chrome on Linux', current: true },
  { session_id: 'sd_BBBBBBBBBBBBBBBBBBBB', signed_in_at: Date.now() - 2 * day, network: '2001:db8:1::/48', agent: 'Safari on iOS', current: false },
];

async function answers(page: Page, mode: 'empty' | 'recent' | 'busy'): Promise<void> {
  await page.route(`${D}/v1/sessions`, (r) =>
    json(r, 200, {
      provider: 'Google',
      sessions: mode === 'empty' ? [] : SESSIONS,
      machine_changes:
        mode === 'empty'
          ? []
          : [
              ...(mode === 'busy' ? [NOTICE] : []),
              { seq: 1, kind: 'rekeyed', machine_id: RES.termB.machine, alias: 'beta', at: Date.now() - 3 * day },
            ],
    }),
  );
  if (mode !== 'busy') return;
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    const me = (await res.json()) as Record<string, unknown>;
    await json(r, 200, { ...me, notices: [NOTICE], sharing: true });
  });
  await page.route(`${D}/v1/shares`, (r) => (r.request().method() === 'GET' ? json(r, 200, { shares: [] }) : r.fallback()));
  await page.route(`${D}/v1/shared`, (r) =>
    json(r, 200, {
      invitations_total: 1,
      shares: [
        {
          id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW',
          machine_id: 'm_bob',
          machine_alias: 'studio',
          resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ',
          resource_label: 'deploy',
          role: 'terminal.viewer',
          state: 'invited',
          lifetime: 7 * 86400,
          created_at: Date.now() - 12 * min,
          invite_expires_at: Date.now() + 5 * day,
          owner_id: 'u_bob',
          owner_name: 'Bob Lin',
          owner_provider: 'Google',
        },
      ],
    }),
  );
}

/** The avatar's corner (the sidebar's foot, or the phone's top bar), or the
 * whole window. */
async function snap(page: Page, name: string, whole: boolean) {
  await page.waitForTimeout(400);
  const vp = page.viewportSize() ?? { width: 1280, height: 800 };
  const clip = whole
    ? { x: 0, y: 0, width: vp.width, height: vp.height }
    : vp.width < 768
      ? { x: 0, y: 0, width: vp.width, height: 380 }
      : { x: 0, y: vp.height - 380, width: 520, height: 380 };
  await page.screenshot({ path: `${OUT}/activity-${name}.png`, clip });
}

async function blockedNotifications(page: Page): Promise<void> {
  await page.context().addInitScript((d) => {
    if (location.origin !== d) return;
    class N {
      onclick: unknown = null;
      close(): void {}
      static get permission(): NotificationPermission {
        return 'denied';
      }
      static requestPermission(): Promise<NotificationPermission> {
        return Promise.resolve('denied');
      }
    }
    Object.defineProperty(window, 'Notification', { value: N, configurable: true });
  }, D);
}

// A sign-in from a browser this one has not listed raises the dot: this
// browser's record (activity.ts, persist.ts signinsKey) holds only its own
// session, so the other one in the list is new.
test('activity at 390: a new sign-in raises the dot', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().addInitScript(
    ([d, key]) => {
      if (location.origin === d) localStorage.setItem(key, JSON.stringify(['sd_AAAAAAAAAAAAAAAAAAAA']));
    },
    [D, `lem.workspace.signins.v1.${U1}`] as const,
  );
  await answers(page, 'recent');
  await signIn(page);
  await expect(accountMenu(page)).toHaveAccessibleName(/^Account menu, [^,]+, 1 new$/);
  await snap(page, '390-avatar-dot-signin', false);
  await activityDialog(page);
  await expect(page.getByRole('list', { name: 'Recent' })).toBeVisible();
  await snap(page, '390-dialog-signin', true);
});

// On a touch screen a dialog opens with the focus on itself, not a field:
// no on-screen keyboard comes up.
test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test('dialog at 390: New terminal opens with no field focused', async ({ page }) => {
    await answers(page, 'recent');
    await signIn(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'a coarse pointer').toBe(true);
    await go(page, `/machines/${RES.termA.machine}`);
    await page.getByRole('banner').getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('dialog', { name: 'Create' }).getByRole('button', { name: /^New terminal/ }).click();
    const d = page.getByRole('dialog', { name: 'New terminal' });
    await expect(d).toBeVisible();
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('DIALOG');
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/activity-390-dialog-touch-no-focus.png` });
  });
});

for (const [width, height] of [
  [1280, 800],
  [390, 844],
] as const) {
  test(`activity at ${width}: nothing pending, Recent only, notifications blocked`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await blockedNotifications(page);
    await answers(page, 'recent');
    await signIn(page);
    await expect(accountMenu(page)).toHaveAccessibleName(/^Account menu, [^,]+$/);
    await snap(page, `${width}-avatar`, false);
    await activityDialog(page);
    await expect(page.getByRole('list', { name: 'Recent' })).toBeVisible();
    await snap(page, `${width}-dialog-recent-blocked`, true);
  });

  test(`activity at ${width}: nothing at all`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await answers(page, 'empty');
    await signIn(page);
    await activityDialog(page);
    await expect(page.getByText('Nothing new.')).toBeVisible();
    await snap(page, `${width}-dialog-empty`, true);
  });

  test(`activity at ${width}: something waits`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await answers(page, 'busy');
    await signIn(page);
    // Two terminals; the one not shown needs the user, the other is done.
    await open(page, RES.termB);
    await open(page, RES.termA);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
    const fb = await resourceFrame(page, RES.termB);
    await fb.evaluate((d) => window.parent.postMessage({ v: 1, t: 'status', s: 'blocked' }, d), D);
    await go(page, '/');
    await expect(accountMenu(page)).toHaveAccessibleName(/^Account menu, [^,]+, \d+ new$/);
    await snap(page, `${width}-avatar-dot`, false);
    await accountMenu(page).click();
    await expect(page.getByRole('menu', { name: 'Account' })).toBeVisible();
    await snap(page, `${width}-menu`, false);
    await page.keyboard.press('Escape');
    await activityDialog(page);
    await expect(page.getByRole('list', { name: 'Recent' })).toBeVisible();
    await snap(page, `${width}-dialog-both`, true);
    if (width < 768) return;
    // The sidebar collapsed to its rail: the avatar, with its dot, at its foot.
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Hide sidebar' }).click();
    await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeVisible();
    await page.waitForTimeout(400);
    const vp = page.viewportSize() ?? { width: 1280, height: 800 };
    await page.screenshot({ path: `${OUT}/activity-${width}-rail-dot.png`, clip: { x: 0, y: vp.height - 260, width: 360, height: 260 } });
    await accountMenu(page).click();
    await expect(page.getByRole('menu', { name: 'Account' })).toBeVisible();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/activity-${width}-rail-menu.png`, clip: { x: 0, y: vp.height - 260, width: 360, height: 260 } });
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Show sidebar' }).click();
  });
}
