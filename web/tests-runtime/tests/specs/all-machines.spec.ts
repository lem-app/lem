// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A service open to all of the owner's machines, with Lock off, in a real browser that seals each operation to fakes
// that open it.

import type { Page } from '@playwright/test';
import { ALPHA, asked, between, BETA, DAY, GRANT, POSTGRES, twoMachines } from '../lib/between.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, signIn } from '../lib/rt.ts';

const toAll = () => ({ id: GRANT, resource: POSTGRES, grantee: { kind: 'network' }, not_after: Date.now() + 89 * DAY });
const reached = (page: Page) => page.getByRole('list', { name: 'From other machines' }).getByRole('listitem');

/** The control plane lists only these from now on. */
async function listsOnly(page: Page, ids: string[]): Promise<void> {
  await page.route(`${D}/v1/machines?*`, async (r) => {
    const res = await r.fetch();
    const { machines } = (await res.json()) as { machines: { machine_id: string }[] };
    await r.fulfill({ response: res, json: { machines: machines.filter((m) => ids.includes(m.machine_id)) } });
  });
}

test('it is opened by one press, and each machine is told of it by the ID of the one that has it', async ({ page }) => {
  await signIn(page);
  await twoMachines(page);
  const since = Date.now();
  await page.goto(`${D}/machines/${ALPHA}`);
  await page.getByRole('button', { name: 'Access: postgres' }).click();
  const access = page.getByRole('dialog', { name: 'postgres' });
  await access.getByRole('switch', { name: 'All machines' }).click();
  await access.getByRole('button', { name: 'Give access' }).click();
  await expect(page.getByRole('list', { name: 'Services' })).toContainText('All machines');
  await expect.poll(async () => (await asked(since)).filter((o) => o.kind === 'link.set')).toMatchObject([{ machine: BETA, args: { host: { machine: ALPHA } } }]);
  const [set] = (await asked(since)).filter((o) => o.kind === 'link.set');
  expect(set?.args.host).toEqual({ machine: ALPHA });
  await expect(access.getByText('Waiting for a change')).toHaveCount(0);
  await page.goto(`${D}/machines/${BETA}`);
  await expect(reached(page)).toContainText('lem connect postgres alpha');
});

test('one that was added later is told of it, and what is left of one that is gone is taken away', async ({ page }) => {
  await signIn(page);
  await twoMachines(page, { alpha: { grants: [toAll()] } });
  await listsOnly(page, [ALPHA]);
  const since = Date.now();
  await page.goto(`${D}/machines/${ALPHA}`);
  await expect(page.getByRole('list', { name: 'Services' })).toContainText('All machines');
  expect(await asked(since)).toEqual([]);

  await page.unroute(`${D}/v1/machines?*`);
  await page.reload();
  await expect.poll(async () => (await between(page))[BETA]?.links?.map((l) => l.label)).toEqual(['alpha/postgres']);

  await listsOnly(page, [BETA]);
  await page.goto(`${D}/machines/${BETA}`);
  await expect.poll(async () => (await between(page))[BETA]?.links).toEqual([]);
  await expect(reached(page)).toHaveCount(0);
  expect((await asked(since)).map((o) => o.kind)).toEqual(['link.set', 'link.remove']);
});
