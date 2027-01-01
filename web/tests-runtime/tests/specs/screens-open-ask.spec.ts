// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-open-ask. The question a
// program on the machine raises when it asks to open a web page.

import { expect, test } from '../lib/fixtures.ts';
import { shell } from '../lib/local-link.ts';
import { askOpen, noTabs, offerOpens, openButton, questionWhole, returning } from '../lib/opens.ts';
import { RES, hostPrint } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,1280').split(',').map(Number);
const ASKS = {
  short: 'https://github.com/login/device',
  long: `https://accounts.example.com/o/oauth2/v2/auth?client_id=${'4f'.repeat(24)}&scope=openid%20email&state=${'k9'.repeat(300)}&code_challenge_method=S256`,
  host: `https://github.com.${'login-device-session.'.repeat(5)}evil.test/`,
};

test.beforeEach(() => offerOpens());
test.afterEach(() => offerOpens(false));

for (const w of WIDTHS)
  for (const [name, url] of Object.entries(ASKS))
    test(`a ${name} address at ${w} px`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: w < 600 ? 640 : 800 });
      const f = await shell(page);
      await hostPrint(RES.termA, 'gh auth login\r\n');
      await expect(f.locator('.lem-test-rows')).toContainText('gh auth login');
      await askOpen(RES.termA, url);
      await questionWhole(page);
      if (name !== 'long') await expect(openButton(page)).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
      await page.screenshot({ path: `${OUT}/open-ask-${w}-${name}.png` });
    });

const SITES = {
  '': 'id.example',
  '-long': `bank.example.${'login.'.repeat(15)}accounts.region-1.id-provider.example`,
};

for (const w of WIDTHS)
  for (const [name, site] of Object.entries(SITES)) test(`a sign-in${name} that returns to the machine at ${w} px`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: w < 600 ? 640 : 800 });
    const f = await shell(page);
    await hostPrint(RES.termA, 'claude\r\n');
    await expect(f.locator('.lem-test-rows')).toContainText('claude');
    await noTabs(page);
    await askOpen(RES.termA, `https://${site}/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback`);
    await expect(openButton(page)).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
    await openButton(page).click();
    await expect(returning(page)).toBeVisible();
    await page.screenshot({ path: `${OUT}/open-return-${w}${name}.png` });
    await returning(page).getByRole('textbox').fill('http://localhost:9999/');
    await questionWhole(page, returning(page));
    await page.screenshot({ path: `${OUT}/open-return-${w}${name}-wrong.png` });
  });
