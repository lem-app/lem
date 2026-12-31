// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-between-machines

import type { Page } from '@playwright/test';
import { ALPHA, BETA, DAY, GRANT, keyOf, POSTGRES, SSH, twoMachines, type Side } from '../lib/between.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '390,1280').split(',').map(Number);
const id = (n: number) => `mgr_01JDX5Q0Z8K3M4N5P6R7S8T9W${n}`;

for (const width of WIDTHS) {
  const shot = async (page: Page, name: string, section?: string) => {
    if (section !== undefined) await page.getByRole('region', { name: section }).evaluate((x) => x.scrollIntoView());
    // wait-ok: a button takes a press, and has its color, only after it was on screen a while.
    await page.waitForTimeout(2_000);
    await page.screenshot({ path: `./results/screens/between-${name}-${width}.png`, animations: 'disabled' });
  };
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height: 844 } });

    test('services and access', async ({ page }) => {
      await signIn(page);
      await twoMachines(page);
      const all = { id: id(5), resource: SSH, grantee: { kind: 'network' }, not_after: Date.now() + 9.5 * DAY };
      await twoMachines(page, { given: true });
      const alpha: Side = { attached: [{ resource: POSTGRES, machine: BETA }] };
      await twoMachines(page, { given: true, alpha });
      await page.goto(`${D}/machines/${ALPHA}`);
      await expect(page.getByRole('list', { name: 'Services' })).toContainText('1 machine');
      await shot(page, 'services', 'Services');
      await page.getByRole('button', { name: 'Access: postgres' }).click();
      await shot(page, 'access');
      await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click();
      await expect(page.getByRole('dialog', { name: 'Rename service' })).toBeVisible();
      await shot(page, 'rename');
      await page.goto(`${D}/machines/${ALPHA}`);
      await page.getByRole('button', { name: 'Access: postgres' }).click();
      await page.getByRole('switch', { name: 'beta' }).click();
      await shot(page, 'take-away');
      await page.goto(`${D}/machines/${ALPHA}`);
      await page.getByRole('button', { name: 'Access: postgres' }).click();
      await page.getByRole('button', { name: 'Delete' }).click();
      await shot(page, 'delete');
      await page.keyboard.press('Escape');
      await page.goto(`${D}/machines/${ALPHA}`);
      await page.getByRole('button', { name: 'Access: ssh' }).click();
      await page.getByRole('switch', { name: 'All machines' }).click();
      await shot(page, 'give-all-ssh');
      await twoMachines(page, { alpha: { grants: [all] } });
      await page.goto(`${D}/machines/${ALPHA}`);
      await expect(page.getByRole('list', { name: 'Services' })).toContainText('Ends in 9 days');
      await shot(page, 'ends-soon', 'Services');
      await page.getByRole('button', { name: 'Add service' }).click();
      const add = page.getByRole('dialog', { name: 'Add service' });
      await shot(page, 'add');
      await add.getByLabel('Port').fill('9999');
      await add.getByLabel('Name').fill('ollama');
      await add.getByRole('button', { name: 'Add service' }).click();
      await expect(add).toContainText('Check who serves port 9999');
      await shot(page, 'add-other-user');
    });

    test('from other machines', async ({ page }) => {
      await signIn(page);
      await twoMachines(page);
      const host = await keyOf(page, ALPHA);
      const not_after = Date.now() + 89 * DAY;
      const link = (n: number, resource: string, label: string, over = {}) => ({ id: n === 1 ? GRANT : id(n), host, resource, not_after, label, ...over });
      const grantee = { kind: 'machine', ...(await keyOf(page, BETA)) };
      const web = 'svc_01JDX5Q0Z8K3M4N5P6R7S8T9V3';
      const old = 'svc_01JDX5Q0Z8K3M4N5P6R7S8T9V4';
      await twoMachines(page, {
        alpha: {
          services: [
            { id: POSTGRES, label: 'postgres', port: 5432 },
            { id: SSH, label: 'ssh', port: 22 },
            { id: web, label: 'web', port: 80 },
            { id: old, label: 'redis', port: 6379 },
          ],
          grants: [GRANT, id(2), id(3), id(4)].map((g, i) => ({
            id: g,
            resource: [POSTGRES, SSH, web, old][i] ?? '',
            grantee,
            not_after,
            ...(i === 3 && { ending: true as const }),
          })),
        },
        beta: {
          links: [
            link(1, POSTGRES, 'alpha/postgres', { state: 'connected', listen: { port: 15432, kind: 'tcp' } }),
            link(2, SSH, 'alpha/ssh'),
            link(3, web, 'alpha/web', { state: 'port_in_use', listen: { port: 8080, kind: 'http' } }),
            link(4, old, 'alpha/redis'),
          ],
        },
      });
      // What is ending stays on the page.
      await page.route(`${D}/v1/operations`, (r) => r.fulfill({ status: 503, json: { type: 'about:blank', title: 'Unavailable', status: 503, code: 'unavailable' } }));
      await page.goto(`${D}/machines/${BETA}`);
      await expect(page.getByRole('list', { name: 'From other machines' })).toContainText('lem connect');
      await shot(page, 'from-others', 'From other machines');
      if (width < 640) {
        await page.getByRole('button', { name: 'postgres on alpha' }).click();
        await page.getByRole('button', { name: 'web on alpha' }).click();
        await shot(page, 'from-others-open', 'From other machines');
        await page.getByRole('button', { name: 'ssh on alpha' }).click();
      }
      await page.getByRole('switch', { name: 'Local port: ssh on alpha' }).click();
      await page.getByRole('dialog', { name: 'Local port' }).getByLabel('Port').fill('2222');
      await shot(page, 'local-port');
    });

    test('an older copy', async ({ page }) => {
      await signIn(page);
      await twoMachines(page, { alpha: { held: true } });
      await page.goto(`${D}/machines`);
      await expect(page.getByRole('region', { name: 'alpha: an older copy' })).toBeVisible();
      await shot(page, 'older-copy');
    });

    test('relay usage', async ({ page }) => {
      await signIn(page);
      await twoMachines(page);
      const pool = (used: number, allowance: number) => ({ used, allowance });
      await page.route(`${D}/v1/relay/usage*`, (r) =>
        r.fulfill({ json: { own: pool(3.2e9, 2e10), shared: pool(1.1e9, 2e10), machines: pool(4.8e9, 2e10), resets_at: Date.UTC(2027, 0, 1) } }),
      );
      await page.goto(`${D}/settings/account`);
      await expect(page.getByText('Between your machines').first()).toBeAttached();
      await page.getByText('Between your machines').last().scrollIntoViewIfNeeded();
      await shot(page, 'relay');
    });
  });
}
