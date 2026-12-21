// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A CSV file opens in the viewer as a table, and its source is a press away. Its cells are text,
// whatever they hold, and a large file shows its start. How the file is parted into cells is tested
// in internal/control/web/test/term-paths.test.mjs.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { shell } from '../lib/local-link.ts';
import { barOneRow, print, viewer } from '../lib/file-viewer.ts';
import { clickText } from '../lib/term-hook.ts';

const table = (f: Frame) => f.locator('.lem-viewer-table');

async function openTable(f: Frame, path: string) {
  await print(f, `\r\n${path}\r\n`, path);
  await clickText(f, path, { mod: 'Control' });
  await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
}

const cells = (f: Frame) =>
  table(f).evaluate((t) => [...(t as HTMLTableElement).rows].map((r) => [...r.cells].map((c) => c.textContent)));

test('a CSV file opens as a table of text, its source is a press away, and a line asked for opens the source', async ({ page }) => {
  const f = await shell(page);
  await openTable(f, './orders.csv');
  await expect(viewer(f)).toHaveAttribute('data-view', 'rendered');
  expect(await cells(f)).toEqual([
    ['id', 'customer', 'note', 'total'],
    ['1', 'Lovelace, A', 'said "now"', '12.50'],
    ['2', 'Hopper', 'two\nlines', '3.00'],
    // Markup is text, and nothing turns the text round.
    ['3', '<img src=x onerror="window.__planted=1">', 'a\ufffdb', '0'],
    ['4', 'short'],
  ]);
  expect(await table(f).evaluate((t) => [t.querySelectorAll('img').length, (window as unknown as { __planted?: number }).__planted])).toEqual([0, undefined]);
  await expect(table(f).locator('th')).toHaveCount(4);
  await expect(f.locator('.lem-viewer-part')).toHaveCount(0);
  await barOneRow(f);
  await f.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(f.locator('.lem-viewer-text')).toContainText('1,"Lovelace, A","said ""now""",12.50');
  await expect(table(f)).toHaveCount(0);
  await f.getByRole('button', { name: 'Rendered', exact: true }).click();
  await expect(table(f)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(viewer(f)).toBeHidden();

  await openTable(f, './orders.csv:2');
  await expect(viewer(f)).toHaveAttribute('data-view', 'source');
  await expect(f.locator('.lem-viewer-mark')).toBeVisible();
  await page.keyboard.press('Escape');
  // A quote never closed makes no table: the file is its source alone.
  await openTable(f, './open.csv');
  await expect(f.locator('.lem-viewer-text')).toContainText('never closed');
  await expect(f.getByRole('button', { name: /^(Source|Rendered)$/ })).toHaveCount(0);
});

async function large(page: Page, f: Frame) {
  await openTable(f, './big.csv');
  await expect(f.locator('.lem-viewer-part')).toHaveText('Showing the first 2,000 rows and 100 columns');
  await expect(table(f).locator('tr')).toHaveCount(2000);
  await expect(table(f).locator('th')).toHaveCount(100);
  // The table scrolls in the viewer, sideways too, and the names of its columns stay in view.
  const seen = await f.locator('.lem-viewer-body').evaluate((body) => {
    body.scrollTo(300, 5000);
    const top = body.getBoundingClientRect().top;
    return {
      scrolled: [body.scrollLeft, body.scrollTop],
      head: Math.round((body.querySelector('th') as Element).getBoundingClientRect().top - top),
      page: document.documentElement.scrollWidth <= window.innerWidth,
    };
  });
  expect(seen).toEqual({ scrolled: [300, 5000], head: 0, page: true });
  await barOneRow(f);
  await page.keyboard.press('Escape');
  await expect(viewer(f)).toBeHidden();
}

test('a large CSV file shows its first rows and columns, and says so', async ({ page }) => {
  await large(page, await shell(page));
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 320, height: 640 }, deviceScaleFactor: 2 });

  test('a table scrolls sideways in the viewer, whose bar is one row', async ({ page }) => {
    await large(page, await shell(page));
  });
});
