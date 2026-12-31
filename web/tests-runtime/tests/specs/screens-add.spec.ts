// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-add

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, signIn } from '../lib/rt.ts';
import { b64, enrollingKeys, linkKeys, machineHello, machineLink, splitToken } from '../lib/machine-link.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';
const WIDTHS = [320, 390, 1280];
const height = (w: number) => (w < 600 ? 720 : 800);

async function plant(rid: Uint8Array, shown: boolean, hello: { keys: string; mac: string; sealed: string }) {
  const r = await fetch(`${D}/__rt/links/hello`, { method: 'POST', body: JSON.stringify({ rid: b64(rid), shown, ...hello }) });
  expect(r.status).toBe(204);
}

async function snap(page: Page, name: string) {
  // Lets the dialog's entrance and the fonts settle.
  await page.waitForTimeout(400); // wait-ok: screenshots only
  await page.screenshot({ path: `${OUT}/${name}.png` });
}

for (const w of WIDTHS) {
  test(`the Add machine dialog at ${w}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: height(w) });
    await signIn(page, 'u1', '/machines');
    await page.getByRole('button', { name: 'Add machine' }).first().click();
    const dialog = page.getByRole('dialog', { name: /^Add (this machine\?|machine)$/ });
    const code = dialog.locator('code', { hasText: 'lem1_' });
    await expect(code).toBeVisible();
    await snap(page, `add-dialog-${w}`);
    const line = (await code.textContent()) ?? '';
    const { rid, secret } = splitToken(line.slice(line.lastIndexOf('lem1_') + 5));
    const k = await linkKeys(rid, secret, false);
    await plant(rid, false, await machineHello(k, rid, enrollingKeys(), 'build-box'));
    const add = dialog.getByRole('button', { name: 'Add', exact: true });
    await expect(add).toBeEnabled();
    await snap(page, `add-dialog-name-${w}`);
    await add.click();
    await expect(dialog.getByText('Added to your machines')).toBeVisible();
    await snap(page, `add-dialog-added-${w}`);
    await fetch(`${D}/__rt/links/online?rid=${b64(rid)}`, { method: 'POST' });
    await expect(dialog.getByTestId('new-up')).toHaveText('Online');
    await snap(page, `add-dialog-online-${w}`);
  });

  test(`a machine that has not answered at ${w}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: height(w) });
    const rid = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const secret = globalThis.crypto.getRandomValues(new Uint8Array(16));
    await plant(rid, true, await machineHello(await linkKeys(rid, secret, true), rid, enrollingKeys(), 'build-box'));
    expect((await fetch(`${D}/__rt/links/mute?rid=${b64(rid)}`, { method: 'POST' })).status).toBe(204);
    await signIn(page, 'u1', '/machines');
    await page.goto(`${D}/add#k=${b64(new Uint8Array([...rid, ...secret]))}`);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText('has not answered')).toBeVisible({ timeout: 40_000 });
    await snap(page, `add-page-silent-${w}`);
  });

  test(`the /add page at ${w}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: height(w) });
    const rid = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const secret = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const k = await linkKeys(rid, secret, true);
    await plant(rid, true, await machineHello(k, rid, enrollingKeys(), 'build-box'));
    await signIn(page, 'u1', '/machines');
    await page.goto(`${D}/add#k=${b64(new Uint8Array([...rid, ...secret]))}`);
    await expect(page.getByRole('heading', { name: 'Add this machine?' })).toBeVisible();
    await snap(page, `add-page-dimmed-${w}`);
    await expect(page.getByRole('button', { name: 'Add', exact: true })).toBeEnabled();
    await snap(page, `add-page-${w}`);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Added build-box' })).toBeVisible();
    await snap(page, `add-page-added-${w}`);
    await fetch(`${D}/__rt/links/online?rid=${b64(rid)}`, { method: 'POST' });
    await expect(page.getByTestId('new-up')).toHaveText('Online');
    await snap(page, `add-page-online-${w}`);
  });
}

for (const w of WIDTHS) {
  test(`the /add page, the sign-in too old, at ${w}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: height(w) });
    await page.goto(`${D}/auth/login?as=u1&stale=1&return_to=%2F`);
    await page.goto(`${D}${await machineLink()}`);
    const add = page.getByRole('button', { name: 'Sign in and add' });
    await expect(add).toBeEnabled();
    await snap(page, `add-page-signin-${w}`);
    await page.route('**/auth/step-up*', (r) => r.fulfill({ status: 204 }));
    await add.click();
    await expect(page.getByRole('button', { name: 'Adding…' })).toBeVisible();
    await snap(page, `add-page-adding-${w}`);
    await page.reload();
    await expect(page.getByText('You did not sign in. Nothing was added.')).toBeVisible();
    await expect(add).toBeEnabled();
    await snap(page, `add-page-gaveup-${w}`);
  });
}

for (const w of WIDTHS) {
  test(`the /add page, Lock not checked, at ${w}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: height(w) });
    const rid = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const secret = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const k = await linkKeys(rid, secret, true);
    await plant(rid, true, await machineHello(k, rid, enrollingKeys(), 'build-box'));
    await signIn(page, 'u1', '/machines');
    await page.route(`${D}/v1/me`, async (r) => {
      const answer = await r.fetch();
      await r.fulfill({ response: answer, json: { ...((await answer.json()) as object), lock: true } });
    });
    await page.route(`${D}/v1/machines?*`, async (r) => {
      const answer = await r.fetch();
      const { machines } = (await answer.json()) as { machines: object[] };
      await r.fulfill({ response: answer, json: { machines: machines.map((m, i) => ({ ...m, online: false, last_seen: Date.now() - (i === 0 ? 12 : 90) * 86_400_000 })) } });
    });
    await page.goto(`${D}/add#k=${b64(new Uint8Array([...rid, ...secret]))}`);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Add without Lock' })).toBeVisible({ timeout: 60_000 });
    await snap(page, `add-page-unchecked-${w}`);
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByText('Still no answer.')).toBeVisible({ timeout: 60_000 });
    await snap(page, `add-page-unchecked-again-${w}`);
    await page.getByRole('button', { name: 'Remove' }).first().click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await snap(page, `add-page-unchecked-remove-${w}`);
  });
}

// A machine named as one the account has.
for (const w of WIDTHS) {
  test(`the /add page, a name the account has, at ${w}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: height(w) });
    const rid = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const secret = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const k = await linkKeys(rid, secret, true);
    await plant(rid, true, await machineHello(k, rid, enrollingKeys(), 'alpha'));
    await signIn(page, 'u1', '/machines');
    await page.goto(`${D}/add#k=${b64(new Uint8Array([...rid, ...secret]))}`);
    await expect(page.getByRole('button', { name: 'Add', exact: true })).toBeEnabled();
    await snap(page, `add-page-samename-${w}`);
    await page.getByLabel('Name').fill('Alpha');
    await expect(page.getByText('You already have a machine named Alpha.')).toBeVisible();
    await snap(page, `add-page-taken-${w}`);
  });
}
