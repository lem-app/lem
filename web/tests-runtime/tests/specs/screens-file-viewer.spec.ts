// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-file-viewer. The viewer a
// path in a terminal opens, with a text file, one it cannot show, a Markdown document, tables,
// SVG pictures and JSON.

import { expect, test } from '../lib/fixtures.ts';
import { clickText } from '../lib/term-hook.ts';
import { shell } from '../lib/local-link.ts';
import { barOneRow, print, viewer } from '../lib/file-viewer.ts';
import { hostFile } from '../lib/rt.ts';
import { HOSTILE, ORDINARY } from '../lib/svg.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,1280').split(',').map(Number);

for (const w of WIDTHS) {
  test(`the viewer at ${w} px`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: w < 600 ? 640 : 800 });
    const f = await shell(page);
    await print(f, '\r\nsrc/app.ts:42:7 - error TS2322\r\n./dump.bin\r\n', './dump.bin');
    await clickText(f, 'src/app.ts:42', { mod: 'Control' });
    await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
    await barOneRow(f);
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${OUT}/file-viewer-${w}-text.png` });
    await page.keyboard.press('Escape');
    await clickText(f, './dump.bin', { mod: 'Control' });
    await expect(viewer(f)).toHaveAttribute('data-kind', 'large');
    await barOneRow(f);
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/file-viewer-${w}-large.png` });
    await page.keyboard.press('Escape');
    for (const [name, path] of [['markdown', './README.md'], ['hostile', './hostile.md']] as const) {
      await print(f, `\r\n${path}\r\n`, path);
      await clickText(f, path, { mod: 'Control' });
      await expect(viewer(f)).toHaveAttribute('data-view', 'rendered');
      await barOneRow(f);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}/file-viewer-${w}-${name}.png` });
      if (name === 'hostile') {
        await f.locator('.lem-md a').first().click();
        await expect(f.locator('.lem-link-offer')).toBeVisible();
        await page.screenshot({ path: `${OUT}/file-viewer-${w}-link.png` });
        await f.locator('.lem-link-offer').getByRole('button', { name: 'Cancel' }).click();
      }
      await page.keyboard.press('Escape');
    }
    await hostFile('chart.svg', ORDINARY['D3 chart'] as string);
    await hostFile('hostile.svg', HOSTILE);
    for (const [name, path] of [['table', './orders.csv'], ['table-big', './big.csv'], ['svg', './chart.svg'], ['svg-source', './hostile.svg']] as const) {
      await print(f, `\r\n${path}\r\n`, path);
      await clickText(f, path, { mod: 'Control' });
      await expect(f.locator('.lem-viewer-table, .lem-viewer-picture, .lem-viewer-part').first()).toBeVisible();
      await barOneRow(f);
      await page.screenshot({ path: `${OUT}/file-viewer-${w}-${name}.png` });
      await page.keyboard.press('Escape');
    }
    await print(f, '\r\n./data.json\r\n', './data.json');
    await clickText(f, './data.json', { mod: 'Control' });
    await f.getByRole('button', { name: 'Rendered', exact: true }).click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/file-viewer-${w}-json.png` });
  });
}
