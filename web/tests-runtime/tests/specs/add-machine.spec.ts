// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Adding a machine not enrolled yet, end to end through the fake control plane, the spec playing
// the machine: an install line copied from the dialog, or the link the machine shows opened in a
// browser. The secret never reaches the control plane, and the reply the machine reads names the
// enrollment the browser asked for.

import { expect, test } from '../lib/fixtures.ts';
import { D, U1, cpState, signIn } from '../lib/rt.ts';
import { b64, enrollingKeys, linkKeys, machineHello, readReply, splitToken } from '../lib/machine-link.ts';

const T1 = 't_01JDX5Q0Z8K3M4N5P6R7S8T9T1';
const INSTALL = 'curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://app.lem.test';

async function plant(rid: Uint8Array, shown: boolean, hello: { keys: string; mac: string; sealed: string }) {
  const r = await fetch(`${D}/__rt/links/hello`, { method: 'POST', body: JSON.stringify({ rid: b64(rid), shown, ...hello }) });
  expect(r.status).toBe(204);
}

async function reply(rid: Uint8Array): Promise<{ mac: string; sealed: string; machine: { machine_id: string; key_version: number } }> {
  let r = await fetch(`${D}/__rt/links/reply?rid=${b64(rid)}`);
  for (let i = 0; i < 100 && r.status === 204; i++) {
    await new Promise((ok) => setTimeout(ok, 100)); // wait-ok: polls for the reply, bounded
    r = await fetch(`${D}/__rt/links/reply?rid=${b64(rid)}`);
  }
  expect(r.status).toBe(200);
  return (await r.json()) as never;
}

// Every spelling of the secret a leak could take.
function spellings(rid: Uint8Array, secret: Uint8Array): string[] {
  const both = new Uint8Array([...rid, ...secret]);
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  return [b64(both), b64(secret), hex(secret), hex(both), Buffer.from(secret).toString('base64').replace(/=+$/, '')];
}

async function nothingCarries(secrets: string[]): Promise<void> {
  const s = await cpState();
  expect(s.requests.length).toBeGreaterThan(0);
  for (const r of s.requests) {
    for (const x of secrets) {
      expect(r.url, `${r.method} ${r.url}`).not.toContain(x);
      expect(r.referer, `Referer of ${r.method} ${r.url}`).not.toContain(x);
      expect(r.body, `body of ${r.method} ${r.url}`).not.toContain(x);
    }
  }
  const all = JSON.stringify(s);
  for (const x of secrets) expect(all).not.toContain(x);
}

test('the install line: copied from the dialog, run on the machine, and the machine is added by the name given it there', async ({ page }) => {
  await signIn(page, 'u1', '/machines');
  expect((await page.request.post(`${D}/__rt/requests/reset`)).status()).toBe(204);
  await page.getByRole('button', { name: 'Add machine' }).first().click();
  const dialog = page.getByRole('dialog', { name: /^Add (this machine\?|machine)$/ });
  const code = dialog.locator('code', { hasText: 'lem1_' });
  await expect(code).toBeVisible();
  const line = (await code.textContent()) ?? '';
  expect(line).toMatch(new RegExp(`^${INSTALL.replaceAll('|', '\\|')} lem1_[A-Za-z0-9_-]{43}$`));
  await expect(dialog.getByRole('status').filter({ hasText: 'Waiting for the machine…' })).toBeVisible();

  const { rid, secret } = splitToken(line.slice(line.lastIndexOf('lem1_') + 5));
  const k = await linkKeys(rid, secret, false);
  const keys = enrollingKeys();
  await plant(rid, false, await machineHello(k, rid, keys, 'build-box'));

  const name = dialog.getByLabel('Name');
  await expect(name).toHaveValue('build-box');
  await expect(dialog.getByRole('button', { name: 'Add', exact: true })).toBeEnabled();
  expect((await cpState()).claims.filter((c) => c.rid === b64(rid))).toEqual([]);
  await name.fill('studio');
  await name.press('Enter');
  await expect(dialog.getByText('Added to your machines')).toBeVisible();
  await expect(dialog.getByText('studio')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Open machine' })).toBeVisible();
  const r = await reply(rid);
  const read = await readReply(k, rid, keys, r);
  expect(read?.enrol).toEqual({ machine_id: r.machine.machine_id, key_version: 1, owner: U1, tenant: T1 });
  expect((await cpState()).claims.at(-1)).toMatchObject({ user: 'u1', tenant: T1, alias: 'studio' });
  // The line was shown and copied, never sent: the control plane learns rid alone.
  await nothingCarries(spellings(rid, secret));
});

test('where no machine is online to say whether Lock is on, each is named; Escape out of removing one leaves the question', async ({ page }) => {
  await signIn(page, 'u1', '/machines');
  await page.route(`${D}/v1/me`, async (r) => {
    const answer = await r.fetch();
    await r.fulfill({ response: answer, json: { ...((await answer.json()) as object), lock: true } });
  });
  await page.route(`${D}/v1/machines?*`, async (r) => {
    const answer = await r.fetch();
    const { machines } = (await answer.json()) as { machines: object[] };
    await r.fulfill({ response: answer, json: { machines: machines.map((m) => ({ ...m, online: false, last_seen: Date.now() - 12 * 86_400_000 })) } });
  });
  await page.reload();
  await page.getByRole('button', { name: 'Add machine' }).first().click();
  const line = (await page.locator('dialog code', { hasText: 'lem1_' }).textContent()) ?? '';
  const { rid, secret } = splitToken(line.slice(line.lastIndexOf('lem1_') + 5));
  await plant(rid, false, await machineHello(await linkKeys(rid, secret, false), rid, enrollingKeys(), 'build-box'));
  await page.getByRole('dialog', { name: 'Add this machine?' }).getByRole('button', { name: 'Add', exact: true }).click();

  const question = page.getByRole('dialog', { name: 'Is Lock on?' });
  await expect(question.getByRole('listitem').filter({ hasText: 'alpha' })).toContainText('last seen 12 d ago', { timeout: 30_000 });
  await question.getByRole('button', { name: 'Remove alpha' }).click();
  const remove = page.getByRole('alertdialog', { name: 'Remove alpha?' });
  await expect(remove).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(remove).toHaveCount(0);
  await expect(question).toBeVisible();
  expect((await cpState()).claims.filter((c) => c.rid === b64(rid))).toEqual([]);
});

test('Remove on the question about Lock, without a recent sign-in: back from it on the same question, and the same line adds the machine', async ({ page }) => {
  await signIn(page, 'u1', '/machines');
  const gone: string[] = [];
  let recent = false;
  await page.route(`${D}/v1/me`, async (r) => {
    const answer = await r.fetch();
    await r.fulfill({ response: answer, json: { ...((await answer.json()) as object), lock: true } });
  });
  await page.route(`${D}/v1/machines?*`, async (r) => {
    const answer = await r.fetch();
    const { machines } = (await answer.json()) as { machines: { machine_id: string; alias: string }[] };
    const away = machines
      .filter((m) => !gone.includes(m.machine_id))
      .map((m) => (m.alias === 'studio' ? m : { ...m, online: false, last_seen: Date.now() - 12 * 86_400_000 }));
    await r.fulfill({ response: answer, json: { machines: away } });
  });
  await page.route(`${D}/v1/machines/*/revoke*`, (r) => {
    if (recent) {
      gone.push(new URL(r.request().url()).pathname.split('/')[3] ?? '');
      return r.fulfill({ status: 204 });
    }
    return r.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      body: JSON.stringify({ type: 'about:blank', title: 'Recent sign-in required', status: 401, code: 'reauth_required' }),
    });
  });
  await page.reload();
  expect((await page.request.post(`${D}/__rt/requests/reset`)).status()).toBe(204);
  await page.getByRole('button', { name: 'Add machine' }).first().click();
  const line = (await page.locator('dialog code', { hasText: 'lem1_' }).textContent()) ?? '';
  const { rid, secret } = splitToken(line.slice(line.lastIndexOf('lem1_') + 5));
  await plant(rid, false, await machineHello(await linkKeys(rid, secret, false), rid, enrollingKeys(), 'build-box'));
  const asked = page.getByRole('dialog', { name: 'Add this machine?' });
  await asked.getByLabel('Name').fill('studio');
  await asked.getByRole('button', { name: 'Add', exact: true }).click();

  const question = page.getByRole('dialog', { name: 'Is Lock on?' });
  const remove = page.getByRole('alertdialog', { name: 'Remove alpha?' });
  await question.getByRole('button', { name: 'Remove alpha' }).click({ timeout: 30_000 });
  const back = page.waitForRequest((r) => r.url().startsWith(`${D}/auth/step-up`));
  await remove.getByRole('button', { name: 'Remove' }).click();
  await back;
  recent = true;
  await expect(remove).toBeVisible();
  await expect(question).toBeVisible();
  expect(gone, 'removed by the return alone').toEqual([]);
  expect(page.url()).toBe(`${D}/machines`);
  const kept = await page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]));
  for (const x of spellings(rid, secret)) expect(kept).not.toContain(x);

  await remove.getByRole('button', { name: 'Remove' }).click();
  for (const others = question.getByRole('button', { name: /^Remove / }); (await others.count()) > 0; ) {
    const n = await others.count();
    await others.first().click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
    await expect(others).toHaveCount(n - 1);
  }
  await expect(page.getByText('Added to your machines')).toBeVisible();
  expect((await cpState()).claims.at(-1)).toMatchObject({ rid: b64(rid), alias: 'studio' });
  await nothingCarries(spellings(rid, secret));
});

test('one press on Add adds the machine across a sign-in; given up there, it says so and adds nothing', async ({ page }) => {
  const rid = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const secret = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const k = await linkKeys(rid, secret, true);
  await plant(rid, true, await machineHello(k, rid, enrollingKeys(), 'build-box'));
  const claims = async () => (await cpState()).claims.filter((c) => c.rid === b64(rid)).length;
  await page.goto(`${D}/auth/login?as=u1&stale=1&return_to=%2F`);
  await page.goto(`${D}/add#k=${b64(new Uint8Array([...rid, ...secret]))}`);
  const add = page.getByRole('button', { name: 'Sign in and add' });
  await expect(add).toBeVisible();

  await page.route('**/auth/step-up*', (r) => r.fulfill({ contentType: 'text/html', body: '<h1>Provider</h1>' }));
  await add.click();
  await expect(page.getByRole('heading', { name: 'Provider' })).toBeVisible();
  await page.goBack();
  await expect(page.getByText('You did not sign in. Nothing was added.')).toBeVisible();
  await expect(add).toBeEnabled();
  expect(await claims()).toBe(0);

  await page.unroute('**/auth/step-up*');
  await add.click();
  await expect(page.getByRole('heading', { name: 'Added build-box' })).toBeVisible();
  expect(await claims()).toBe(1);
  expect(page.url()).toBe(`${D}/add`);
});

test('a machine named as one the account has: a free name is offered, and it is added by the one typed', async ({ page }) => {
  const rid = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const secret = globalThis.crypto.getRandomValues(new Uint8Array(16));
  await plant(rid, true, await machineHello(await linkKeys(rid, secret, true), rid, enrollingKeys(), 'alpha'));
  await signIn(page, 'u1', '/machines');
  await page.goto(`${D}/add#k=${b64(new Uint8Array([...rid, ...secret]))}`);
  const name = page.getByLabel('Name');
  await expect(name).toHaveValue('alpha 2');
  await name.fill('Alpha');
  await expect(page.getByText('You already have a machine named Alpha.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
  await name.fill('studio');
  await expect(page.getByRole('button', { name: 'Add', exact: true })).toBeEnabled();
  await name.press('Enter');
  await expect(page.getByRole('heading', { name: 'Added studio' })).toBeVisible();
  expect((await cpState()).claims.at(-1)).toMatchObject({ rid: b64(rid), alias: 'studio' });
});

test("the machine's own link: opened signed out, signed in, added with one click; its secret never leaves the browser", async ({ page }) => {
  const rid = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const secret = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const k = await linkKeys(rid, secret, true);
  const keys = enrollingKeys();
  await plant(rid, true, await machineHello(k, rid, keys, 'build-box'));
  expect((await page.request.post(`${D}/__rt/requests/reset`)).status()).toBe(204);

  const value = b64(new Uint8Array([...rid, ...secret]));
  await page.goto(`${D}/add#k=${value}`);
  const signInLink = page.getByRole('link', { name: /Sign in with/ }).first();
  await expect(signInLink).toBeVisible();
  expect(page.url()).toBe(`${D}/add`);
  expect(await signInLink.getAttribute('href')).toContain('return_to=%2Fadd');
  await signInLink.click();

  const add = page.getByRole('button', { name: 'Add', exact: true });
  await expect(page.getByLabel('Name')).toHaveValue('build-box');
  await expect(page.getByText('ada@lem.test', { exact: true }).first()).toBeVisible();
  await expect(add).toBeEnabled();
  // Shown, not acted on: nothing is claimed until the click.
  expect((await cpState()).claims.filter((c) => c.rid === b64(rid))).toEqual([]);
  await add.click();
  await expect(page.getByRole('heading', { name: 'Added build-box' })).toBeVisible();
  await expect(page.getByTestId('new-up')).toHaveText('Connecting…');
  expect((await page.request.post(`${D}/__rt/links/online?rid=${b64(rid)}`)).status()).toBe(204);
  await expect(page.getByTestId('new-up')).toHaveText('Online');
  const r = await reply(rid);
  const read = await readReply(k, rid, keys, r);
  expect(read?.enrol).toEqual({ machine_id: r.machine.machine_id, key_version: 1, owner: U1, tenant: T1 });
  // Read under the shown keys only: the keys of a token open nothing.
  expect(await readReply(await linkKeys(rid, secret, false), rid, keys, r)).toBeNull();
  expect(page.url()).toBe(`${D}/add`);
  await nothingCarries(spellings(rid, secret));

  // Done with: the tab keeps no secret.
  await page.reload();
  await expect(page.getByText('Open the link from your terminal again.')).toBeVisible();
});
