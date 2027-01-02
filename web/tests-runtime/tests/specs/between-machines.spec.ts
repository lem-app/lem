// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Services, and the access of the owner's other machines to them, in a real browser that seals each operation to
// fakes that open it.

import type { Page } from '@playwright/test';
import { ALPHA, asked, between, BETA, GRANT, POSTGRES, twoMachines } from '../lib/between.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, signIn } from '../lib/rt.ts';

const at = (page: Page, machine: string, query = '') => page.goto(`${D}/machines/${machine}${query}`);
const row = (page: Page) => page.getByRole('list', { name: 'From other machines' }).getByRole('listitem');
const service = (page: Page) => page.getByRole('dialog', { name: 'postgres' });

async function removed(page: Page, listed: 'revoked' | 'active', isBefore = false): Promise<void> {
  await page.route(`${D}/v1/machines/${ALPHA}/revoke`, (r) => r.fulfill({ status: 204 }));
  await page.route(`${D}/v1/machines?*`, async (r) => {
    const res = await r.fetch();
    const { machines } = (await res.json()) as { machines: { machine_id: string; status: string; online: boolean }[] };
    const gone = listed === 'revoked' && isRemoved;
    await r.fulfill({
      response: res,
      json: { machines: machines.map((m) => (gone && m.machine_id === ALPHA ? { ...m, status: 'revoked', online: false } : m)) },
    });
  });
  let isRemoved = isBefore;
  page.on('request', (r) => {
    if (r.url().endsWith(`/v1/machines/${ALPHA}/revoke`)) isRemoved = true;
  });
}
async function remove(page: Page): Promise<void> {
  await at(page, ALPHA);
  await page.getByRole('button', { name: 'Remove machine' }).click();
  await page.getByRole('alertdialog', { name: 'Remove alpha?' }).getByRole('button', { name: 'Remove' }).click();
  await expect(page).toHaveURL(`${D}/machines`);
}

test('a service is added, given to a machine, reached there by its command and a port, and taken away', async ({ page }) => {
  await signIn(page);
  await between(page, { [ALPHA]: {}, [BETA]: {} });
  const since = Date.now();
  await at(page, ALPHA);
  await page.getByRole('button', { name: 'Add service' }).click();
  const add = page.getByRole('dialog', { name: 'Add service' });
  await add.getByLabel('Port').fill('5432');
  await add.getByLabel('Name').fill('postgres');
  await add.getByRole('button', { name: 'Add service' }).click();
  await page.getByRole('button', { name: 'Access: postgres' }).click();
  await service(page).getByRole('switch', { name: 'beta' }).click();
  await service(page).getByRole('button', { name: 'Give access' }).click();
  await expect(page.getByRole('list', { name: 'Services' })).toContainText('1 machine');
  await expect.poll(async () => (await asked(since)).map((o) => `${o.machine === ALPHA ? 'alpha' : 'beta'} ${o.kind}`)).toEqual([
    'alpha service.create',
    'alpha link.grant',
    'beta link.set',
  ]);

  await at(page, BETA);
  await expect(row(page)).toContainText('postgres on alpha');
  await expect(row(page)).toContainText('lem connect postgres alpha');
  const port = row(page).getByRole('switch', { name: 'Local port: postgres on alpha' });
  await port.click();
  const ask = page.getByRole('dialog', { name: 'Local port' });
  await expect(ask).toContainText('Any program on beta can reach postgres on alpha.');
  await expect(ask.getByLabel('Port')).toHaveValue('5432');
  await ask.getByLabel('Port').fill('15432');
  await ask.getByRole('button', { name: 'Turn on' }).click();
  await expect(row(page)).toContainText('127.0.0.1:15432');
  await port.click();
  await expect(row(page)).not.toContainText('127.0.0.1');

  await at(page, ALPHA);
  await page.getByRole('button', { name: 'Access: postgres' }).click();
  await service(page).getByRole('switch', { name: 'beta' }).click();
  await service(page).getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('list', { name: 'Services' })).toContainText('No machine');
  await expect.poll(async () => (await between(page))[BETA]?.links).toEqual([]);
});

test('a browser of the owner whose sign-in is not recent gives no access before a new one, and then by a press', async ({ page }) => {
  await signIn(page);
  await twoMachines(page);
  await page.goto(`${D}/auth/login?as=u1&stale=1&return_to=${encodeURIComponent(`/machines/${ALPHA}`)}`);
  const since = Date.now();
  await page.getByRole('button', { name: 'Access: postgres' }).click();
  await service(page).getByRole('switch', { name: 'beta' }).click();
  const away = page.waitForRequest((r) => r.url().startsWith(`${D}/auth/step-up`));
  await service(page).getByRole('button', { name: 'Give access' }).click();
  await away;
  await expect(service(page).getByRole('switch', { name: 'beta' })).toBeChecked();
  await expect(page).toHaveURL(`${D}/machines/${ALPHA}`);
  expect(await asked(since), 'given by the return alone').toEqual([]);
  await service(page).getByRole('button', { name: 'Give access' }).click();
  await expect(page.getByRole('list', { name: 'Services' })).toContainText('1 machine');
});

test('a machine that came back as an older copy is told of with Lock off, and It was me takes a recent sign-in', async ({ page }) => {
  await signIn(page);
  await twoMachines(page, { beta: { held: true } });
  await page.goto(`${D}/auth/login?as=u1&stale=1&return_to=%2Fmachines`);
  const copied = page.getByRole('region', { name: 'beta: an older copy' });
  await expect(copied).toContainText('This machine connected from an older copy.');
  const away = page.waitForRequest((r) => r.url().startsWith(`${D}/auth/step-up`));
  await copied.getByRole('button', { name: 'It was me' }).click();
  await away;
  await expect(page).toHaveURL(`${D}/machines`);
  await expect(copied, 'said by the return alone').toBeVisible();
  await copied.getByRole('button', { name: 'It was me' }).click();
  await expect(copied).toHaveCount(0);
});

test('an account with one machine is shown nothing of it', async ({ page }) => {
  await signIn(page);
  await between(page, { [ALPHA]: { held: true } });
  await page.route(`${D}/v1/machines?*`, async (r) => {
    const res = await r.fetch();
    const { machines } = (await res.json()) as { machines: { machine_id: string }[] };
    await r.fulfill({ response: res, json: { machines: machines.filter((m) => m.machine_id === ALPHA) } });
  });
  for (const path of [`/machines/${ALPHA}`, '/machines', '/settings']) {
    await page.goto(`${D}${path}`);
    await expect(page.getByRole('main')).toBeVisible();
    if (path.endsWith(ALPHA)) await expect(page.getByRole('list', { name: 'Terminals' })).toBeVisible();
    await expect(page.getByText(/Services|Add service|From other machines|In your network|Between your machines|older copy/)).toHaveCount(0);
  }
});

test('a machine that is removed is trusted by none of the others, though the control plane goes on listing it', async ({ page }) => {
  await signIn(page);
  await twoMachines(page, { given: true });
  await removed(page, 'active');
  const since = Date.now();
  await remove(page);
  await expect.poll(() => asked(since)).toEqual([{ machine: BETA, kind: 'link.remove', args: { link_id: GRANT } }]);
  await expect.poll(async () => (await between(page))[BETA]?.links).toEqual([]);
  await page.reload();
  await expect(page.getByRole('link', { name: /beta/ }).first()).toBeVisible();
  // wait-ok: nothing says that the page is done with a machine it is to leave alone.
  await page.waitForTimeout(1_000);
  expect((await asked(since)).filter((o) => o.kind === 'link.set'), 'trusted again').toEqual([]);
});

test('a removal that the control plane drops goes on showing, and is sent again', async ({ page }) => {
  await signIn(page);
  await twoMachines(page, { given: true });
  await removed(page, 'revoked');
  let dropped = 0;
  await page.route(`${D}/v1/operations`, (r) => {
    dropped++;
    return r.fulfill({ status: 503, json: { type: 'about:blank', title: 'Unavailable', status: 503, code: 'unavailable' } });
  });
  const since = Date.now();
  await remove(page);
  await expect.poll(() => dropped).toBeGreaterThan(0);
  await at(page, BETA);
  await expect(row(page)).toContainText('ending');
  await expect(row(page)).not.toContainText('lem connect');
  expect(await asked(since)).toEqual([]);
  await page.unroute(`${D}/v1/operations`);
  await page.reload();
  await expect.poll(async () => (await asked(since)).map((o) => o.kind)).toEqual(['link.remove']);
  await expect(row(page)).toHaveCount(0);
});

test('a browser that did not remove the machine has the others give it up', async ({ page }) => {
  await signIn(page);
  await twoMachines(page, { given: true });
  await removed(page, 'revoked', true);
  const since = Date.now();
  await page.goto(`${D}/machines`);
  await expect.poll(() => asked(since)).toEqual([{ machine: BETA, kind: 'link.remove', args: { link_id: GRANT } }]);
  await at(page, BETA);
  await expect(row(page)).toHaveCount(0);
});

test('on a phone each service of another machine is one line, and its command and port are a press away', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await twoMachines(page, { given: true });
  await at(page, BETA);
  await expect(row(page)).toContainText('postgres on alpha');
  await expect(row(page).getByText('lem connect postgres alpha')).toBeHidden();
  expect((await row(page).boundingBox())?.height).toBeLessThan(56);
  await row(page).getByRole('button', { name: 'postgres on alpha' }).click();
  await expect(row(page).getByText('lem connect postgres alpha')).toBeVisible();
  await expect(row(page).getByRole('switch', { name: 'Local port: postgres on alpha' })).toBeVisible();
});

test('a removal sent twice takes away nothing that was given since', async ({ page }) => {
  await signIn(page);
  await twoMachines(page, { given: true });
  const sent: string[] = [];
  page.on('request', (r) => {
    if (r.url() === `${D}/v1/operations`) sent.push(r.postData() ?? '');
  });
  await at(page, ALPHA);
  await page.getByRole('button', { name: 'Access: postgres' }).click();
  await service(page).getByRole('switch', { name: 'beta' }).click();
  await service(page).getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await between(page))[BETA]?.links).toEqual([]);
  await twoMachines(page, { given: true });
  for (const data of sent) await page.request.post(`${D}/v1/operations`, { data, headers: { 'Content-Type': 'application/json', Origin: D } });
  await at(page, BETA);
  await expect(row(page)).toContainText('lem connect postgres alpha');
  expect((await between(page))[BETA]?.links).toHaveLength(1);
});

test('nobody else sees any of it, or gives a machine access', async ({ page, browser }) => {
  await signIn(page);
  await twoMachines(page, { given: true });
  const other = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
  const since = Date.now();
  await other.goto(`${D}/auth/login?as=u2&return_to=${encodeURIComponent(`/machines/${ALPHA}?service=${POSTGRES}&to=all`)}`);
  await expect(other.getByRole('main')).toBeVisible();
  await expect(other.getByText(/postgres|lem connect|Give access/)).toHaveCount(0);
  await expect(other.getByRole('dialog')).toHaveCount(0);
  expect(await asked(since)).toEqual([]);
  await other.context().close();
});

test('machines below the version that has it show nothing of it, and are sent nothing', async ({ page }) => {
  await signIn(page);
  const since = Date.now();
  for (const machine of [ALPHA, BETA]) {
    await at(page, machine, `?service=${POSTGRES}&to=all`);
    await expect(page.getByRole('list', { name: 'Terminals' })).toBeVisible();
    await expect(page.getByText(/Services|Add service|From other machines|Local port|lem connect|Between your machines|older copy/)).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
  await page.goto(`${D}/settings`);
  await expect(page.getByRole('main')).toBeVisible();
  await expect(page.getByText('Between your machines')).toHaveCount(0);
  expect(await asked(since)).toEqual([]);
});
