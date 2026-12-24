// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Settings: a list and six pages, side by side where the room beside Lem's own sidebar is 720 px,
// and one screen after the other where it is not. The last test takes the pictures:
// scripts/preview.sh settings-pages

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, U1, U2, drawn, go, screenshotPage, setHooks, signIn } from '../lib/rt.ts';

const PAGES = ['Account', 'Security', 'Lock', 'Sharing', 'Appearance', 'Notifications'];
const address = (name: string) => `${D}/settings/${name.toLowerCase()}`;
const list = (page: Page) => page.getByRole('navigation', { name: 'Settings', exact: true });
const title = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true });

const day = 86_400_000;
const share = (n: string, over: Record<string, unknown>) => ({
  id: `shr_01JDX5Q0Z8K3M4N5P6R7S8T9${n}0`,
  machine_id: RES.termA.machine,
  machine_alias: 'alpha',
  resource: RES.termA.id,
  resource_label: RES.termA.label,
  role: 'terminal.viewer',
  lifetime: 7 * 86_400,
  created_at: Date.now() - day / 12,
  invite_expires_at: Date.now() + 5 * day,
  owner_id: U1,
  owner_name: 'Ada',
  owner_provider: 'Google',
  ...over,
});

/** Signed in with something on every page: the fake control plane has no Lock and no sharing. */
async function everything(page: Page): Promise<void> {
  const json = (path: string, body: unknown) => page.route(`${D}${path}`, (r) => r.fulfill({ json: body }));
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), lock: true, sharing: true } });
  });
  await json('/v1/shared', { shares: [], invitations_total: 0 });
  await json('/v1/shares', {
    shares: [
      share('A', { state: 'accepted', grantee_id: U2, grantee_name: 'Bob Smith', grantee_email: 'bob@example.com', grantee_provider: 'GitHub' }),
      share('B', { state: 'active', grantee_id: 'u_carol', grantee_name: 'Carol Nguyen', grantee_email: 'carol@example.org', grantee_provider: 'Google', not_after: Date.now() + 6 * day }),
      share('C', { state: 'invited', email: 'dave@example.net' }),
      share('D', { state: 'revoked', ended_at: Date.now() - day, grantee_id: 'u_erin', grantee_name: 'Erin' }),
    ],
  });
  await json('/v1/sessions', {
    provider: 'Google',
    connected: ['fake'],
    sessions: [
      { session_id: 'sd_BBBBBBBBBBBBBBBBBBBB', signed_in_at: Date.now() - 2 * day, network: '2001:db8:1::/48', agent: 'Safari on iOS', current: false },
      { session_id: 'sd_AAAAAAAAAAAAAAAAAAAA', signed_in_at: Date.now() - 240_000, network: '203.0.113.0/24', agent: 'Chrome on Linux', current: true },
    ],
    machine_changes: Array.from({ length: 7 }, (_, i) => ({
      seq: 20 - i,
      kind: i % 3 === 1 ? 'rekeyed' : 'added',
      machine_id: `m_${i}`,
      alias: `machine-${i}`,
      at: Date.now() - (i + 1) * day,
      network: '198.51.100.0/24',
    })),
  });
  await json('/v1/relay/usage', {
    own: { used: 3.2e9, allowance: 10e9 },
    shared: { used: 0.4e9, allowance: 10e9 },
    resets_at: Date.now() + 21 * day,
  });
  await signIn(page);
  await setHooks(page, ['agent-view']);
}

test('each page opens at its address, beside the list on a computer and by itself on a phone', async ({ page }) => {
  await everything(page);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const name of PAGES) {
      await page.goto(address(name));
      await expect(title(page, name)).toBeVisible();
      await expect(page).toHaveURL(address(name));
      await expect(list(page)).toHaveCount(width === 1280 ? 1 : 0);
      if (width === 390) await expect(title(page, name)).toBeFocused();
      else await expect(title(page, name)).not.toBeFocused();
    }
  }
});

test('on a phone the list is first, a page opens from it, and Back returns', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await everything(page);
  await page.goto(`${D}/settings`);
  await expect(title(page, 'Settings')).toBeVisible();
  await expect(list(page).getByRole('link')).toHaveText(['Account', 'Security', 'Lock', 'Sharing1 waiting for you', 'Appearance', 'Notifications']);
  const back = page.getByRole('main').getByRole('link', { name: 'Settings', exact: true });
  for (const goBack of [() => back.click(), () => page.goBack()]) {
    await list(page).getByRole('link', { name: 'Security' }).click();
    await expect(title(page, 'Security')).toBeFocused();
    await expect(list(page)).toHaveCount(0);
    const entries = await page.evaluate(() => history.length);
    await goBack();
    await expect(title(page, 'Settings')).toBeFocused();
    await expect(page).toHaveURL(`${D}/settings`);
    expect(await page.evaluate(() => history.length)).toBe(entries);
  }
});

test('the list and the page are side by side from 720 px of room, and not below', async ({ page }) => {
  await everything(page);
  await page.goto(`${D}/settings`);
  // Lem's sidebar and the page's padding take 304 of the window's width.
  for (const [width, beside] of [[1024, true], [1023, false], [1280, true]] as const) {
    await page.setViewportSize({ width, height: 844 });
    await expect(title(page, beside ? 'Account' : 'Settings')).toBeVisible();
    if (!beside) continue;
    const l = await list(page).boundingBox();
    const t = await title(page, 'Account').boundingBox();
    if (l === null || t === null) throw new Error('no list, or no title');
    expect(l.width).toBe(176);
    expect(t.x - (l.x + l.width)).toBe(44);
  }
});

test('the list stays where it is from page to page', async ({ page }) => {
  await everything(page);
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(address('Account'));
  const at = async () => (await list(page).boundingBox())?.y;
  const first = await at();
  for (const name of PAGES) {
    await list(page).getByRole('link', { name }).click();
    await expect(title(page, name)).toBeVisible();
    await expect(page.getByRole('main').getByRole('status', { name: /^Loading/ })).toHaveCount(0);
    expect(await at(), name).toBe(first);
  }
});

test('nothing overflows at 320 px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await everything(page);
  for (const path of ['', ...PAGES.map((p) => `/${p.toLowerCase()}`)]) {
    await page.goto(`${D}/settings${path}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('main').getByRole('status', { name: /^Loading/ })).toHaveCount(0);
    const wider = await page.getByRole('main').evaluate((main) => main.scrollWidth - main.clientWidth);
    expect(wider, `/settings${path}`).toBe(0);
  }
});

test('pictures: the list on a phone, and each page on both', async ({ page }) => {
  test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
  const shot = async (name: string) => {
    await expect(page.getByRole('main').getByRole('status', { name: /^Loading/ })).toHaveCount(0);
    await drawn(page);
    await screenshotPage(page, `./results/screens/preview/settings-${name}.png`);
  };
  await everything(page);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${D}/settings`);
    if (width === 390) await shot('390-list');
    for (const name of PAGES) {
      await go(page, `/settings/${name.toLowerCase()}`);
      await expect(title(page, name)).toBeVisible();
      await shot(`${width}-${name.toLowerCase()}`);
    }
  }
});
