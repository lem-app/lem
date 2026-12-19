// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The Files panel: chosen from a terminal pane's menu, it lists the terminal's folder on a "list"
// stream of the terminal's connection, goes down into folders and up, opens a file in the viewer
// and downloads one. Esc closes it and the keys are the terminal's again. The fake host serves a
// few fixed folders as the engine would; the engine's own rules for listing (the owner only, no
// link followed, the bounds) are tested in internal/engine.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, hostLog, open, originOf, resourceFrame, signIn, workspace } from '../lib/rt.ts';
import { shell } from '../lib/local-link.ts';
import { viewer } from '../lib/file-viewer.ts';

const since = async (kind: 'list' | 'read' | 'stdin', t0: number, terminal: string = RES.termA.id) =>
  (await hostLog(kind)).filter((l) => l.at >= t0 && l.terminal === terminal);

const panel = (f: Frame) => f.locator('.lem-files');
const row = (f: Frame, name: string) => f.locator('.lem-files-row').filter({ has: f.locator('.lem-files-entry', { hasText: new RegExp(`^${name.replace(/[.]/g, '\\.')}$`) }) });

async function openFiles(page: Page, f: Frame) {
  await workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Files' }).click();
  await expect(panel(f)).toBeVisible();
  await expect(panel(f)).not.toHaveAttribute('aria-busy', 'true');
}

// Every shown child of the panel's bar on one line.
async function barOneRow(f: Frame) {
  const rows = await f.locator('.lem-files-bar').evaluate((bar) => {
    const shown = [...bar.children].filter((c) => (c as HTMLElement).offsetParent !== null);
    return new Set(shown.map((c) => Math.round(c.getBoundingClientRect().top + c.getBoundingClientRect().height / 2))).size;
  });
  expect(rows, 'the panel bar wrapped onto a second row').toBe(1);
}

test('Files opens at the terminal’s folder, goes down and up, opens a file in the viewer, and Esc gives the keys back', async ({ page }) => {
  const f = await shell(page);
  const t0 = Date.now();
  await openFiles(page, f);
  await expect(f.locator('.lem-files-name')).toHaveText('~/dev/api');
  // Folders first, then names; the panel has the keys, in its filter.
  await expect(f.locator('.lem-files-entry').first()).toHaveText('many/');
  await expect(f.locator('.lem-files-entry').nth(1)).toHaveText('src/');
  await expect(f.locator('.lem-files-filter')).toBeFocused();
  await expect(row(f, 'README.md').locator('.lem-files-meta')).toContainText('2 KB');
  // A link and what is not a file are shown, and open nothing.
  await expect(row(f, 'out').locator('.lem-files-open')).toBeDisabled();
  await expect(row(f, 'sock').locator('.lem-files-open')).toBeDisabled();
  await expect(f.locator('.lem-files-note')).toHaveText('2 names cannot be shown');
  await barOneRow(f);
  // The terminal keeps its size: the panel lies over it.
  const grid = await f.locator('#terminal').boundingBox();
  expect(grid?.width).toBeGreaterThan(((await panel(f).boundingBox())?.width ?? 0) + 100);

  await row(f, 'src/').locator('.lem-files-open').click();
  await expect(f.locator('.lem-files-name')).toHaveText('~/dev/api/src');
  await row(f, 'app.ts').locator('.lem-files-open').click();
  await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
  await expect(f.locator('.lem-viewer-name')).toHaveText('~/dev/api/src/app.ts');
  // Esc closes the viewer and leaves the panel, which has the keys again.
  await page.keyboard.press('Escape');
  await expect(viewer(f)).toBeHidden();
  await expect(panel(f)).toBeVisible();
  await f.getByRole('button', { name: 'Up' }).click();
  await expect(f.locator('.lem-files-name')).toHaveText('~/dev/api');
  expect((await since('list', t0)).map((l) => l.path)).toEqual(['', '/home/rt/dev/api/src', '/home/rt/dev/api']);
  expect((await since('read', t0)).map((l) => [l.path, l.whole])).toEqual([['/home/rt/dev/api/src/app.ts', false]]);

  // Typing filters; what is typed reaches no program.
  await f.locator('.lem-files-filter').focus();
  await page.keyboard.type('read');
  await expect(f.locator('.lem-files-row')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(panel(f)).toBeHidden();
  await page.keyboard.type('z');
  await expect.poll(async () => (await since('stdin', t0)).map((l) => String(l.data)).join('')).toBe('z');
});

test('the panel is in the terminal’s colours and font, and changes with them while open', async ({ page }) => {
  const f = await shell(page);
  await openFiles(page, f);
  const look = () =>
    panel(f).evaluate((p) => {
      const open = getComputedStyle(p.querySelector('.lem-files-open') as Element);
      return { bg: getComputedStyle(p).backgroundColor, text: open.color, font: open.fontFamily.replaceAll('"', '') };
    });
  expect(await look()).toEqual({ bg: 'rgb(0, 0, 0)', text: 'rgb(255, 255, 255)', font: 'Menlo, Monaco, DejaVu Sans Mono, monospace' });
  const el = await f.frameElement();
  const origin = await originOf(RES.termA);
  await el.evaluate(
    (iframe, { origin, look }) => (iframe as HTMLIFrameElement).contentWindow?.postMessage({ v: 1, t: 'look', look }, origin),
    {
      origin,
      look: {
        bg: '#fbfbfa', fg: '#1d1f21', cursor: '#1d1f21', sel: '#1f5fbf33', font: 'Fira Code', lh: 100, weight: 400, pad: 4, shape: 'block',
        ansi: Array.from({ length: 16 }, () => '#1f5fbf'),
      },
    },
  );
  await expect.poll(look).toEqual({ bg: 'rgb(251, 251, 250)', text: 'rgb(29, 31, 33)', font: 'Fira Code, Menlo, Monaco, DejaVu Sans Mono, monospace' });
});

test('a folder that cannot be listed says why; a large one says it is cut', async ({ page }) => {
  const f = await shell(page);
  await openFiles(page, f);
  for (let i = 0; i < 4; i++) await f.getByRole('button', { name: 'Up' }).click();
  await expect(f.locator('.lem-files-name')).toHaveText('/');
  await expect(f.getByRole('button', { name: 'Up' })).toBeDisabled();
  await row(f, 'root/').locator('.lem-files-open').click();
  await expect(f.locator('.lem-note')).toHaveText('No permission to read this folder');
  // What was shown stays.
  await expect(f.locator('.lem-files-name')).toHaveText('/');
  await row(f, 'home/').locator('.lem-files-open').click();
  await row(f, 'rt/').locator('.lem-files-open').click();
  await expect(f.locator('.lem-files-name')).toHaveText('~');
  // Hidden files are shown, dimmed.
  await expect(row(f, '.bashrc')).toHaveAttribute('data-dot', '');
  await row(f, 'dev/').locator('.lem-files-open').click();
  await row(f, 'api/').locator('.lem-files-open').click();
  await row(f, 'many/').locator('.lem-files-open').click();
  await expect(f.locator('.lem-files-row')).toHaveCount(2000);
  await expect(f.locator('.lem-files-note')).toHaveText('Showing the first 2,000: use the terminal for the rest');
});

test('Download in the panel saves the whole file under its own name', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'one browser is enough for the save');
  const f = await shell(page);
  const t0 = Date.now();
  await openFiles(page, f);
  await row(f, 'src/').locator('.lem-files-open').click();
  await expect(f.locator('.lem-files-name')).toHaveText('~/dev/api/src');
  const saved = page.waitForEvent('download');
  await f.getByRole('button', { name: 'Download app.ts' }).click();
  expect((await saved).suggestedFilename()).toBe('app.ts');
  expect((await since('read', t0)).map((l) => [l.path, l.whole])).toEqual([['/home/rt/dev/api/src/app.ts', true]]);
});

test('a terminal whose engine lists no folders says so, and asks for nothing', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termB);
  const f = await resourceFrame(page, RES.termB);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  const t0 = Date.now();
  await workspace(page).getByRole('button', { name: `More: ${RES.termB.label}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Files' }).click();
  await expect(f.locator('.lem-note')).toHaveText('Update Lem Engine on this machine to browse its files');
  await expect(panel(f)).toBeHidden();
  expect(await since('list', t0, RES.termB.id)).toEqual([]);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 320, height: 640 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('the panel is the whole frame, its bar one row, its rows 44 px', async ({ page }) => {
    const f = await shell(page, { tap: true });
    await openFiles(page, f);
    const [w, h, ww, wh] = await panel(f).evaluate((p) => [p.getBoundingClientRect().width, p.getBoundingClientRect().height, window.innerWidth, window.innerHeight]);
    expect([w, h]).toEqual([ww, wh]);
    await barOneRow(f);
    expect((await row(f, 'README.md').locator('.lem-files-open').boundingBox())?.height).toBe(44);
  });
});
