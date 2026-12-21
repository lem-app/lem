// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-local-links. The question
// a localhost link in a terminal raises: one row on a phone for a bare port, more for a page.

import { expect, test } from '../lib/fixtures.ts';
import { RES, hostPrint } from '../lib/rt.ts';
import { clickText } from '../lib/term-hook.ts';
import { addressWhole, ask, oneRow, shell } from '../lib/local-link.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,1280').split(',').map(Number);

for (const w of WIDTHS) {
  test(`the question at ${w} px`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: w < 600 ? 640 : 800 });
    const f = await shell(page);
    await hostPrint(RES.termA, '\r\n  Local:   localhost:5173/\r\n');
    await expect(f.locator('.lem-test-rows')).toContainText('localhost:5173');
    await clickText(f, 'localhost:5173', { mod: 'Control' });
    await expect(ask(page)).toBeVisible();
    await page.waitForTimeout(2000);
    await oneRow(page);
    await page.screenshot({ path: `${OUT}/local-link-${w}-ask.png` });
  });
}

// A page of an app that exists: the whole address on rows of its own, start and end in view.
const LONG = `localhost:8080/setup/workspaces/acme-production-cluster/dashboards/latency-by-region?token=${'k9'.repeat(40)}&from=now-6h&to=now&refresh=30s#panel-${'z'.repeat(60)}`;
const SHORT = 'localhost:8080/setup?token=abc';
for (const [name, address] of [
  ['long', LONG],
  ['short', SHORT],
] as const) {
  for (const w of WIDTHS) {
    test(`the question for a ${name} address at ${w} px`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: w < 600 ? 640 : 800 });
      const f = await shell(page);
      await hostPrint(RES.termA, `\r\n  http://${address}\r\n`);
      await expect(f.locator('.lem-test-rows')).toContainText('localhost:8080/setup');
      await clickText(f, 'localhost:8080/setup', { mod: 'Control' });
      await expect(page.getByTestId('link-address')).toHaveText(address);
      await page.waitForTimeout(2000); // wait-ok: the armed button's look, for the picture
      await addressWhole(page);
      await page.screenshot({ path: `${OUT}/local-link-${w}-${name}-address.png` });
    });
  }
}
