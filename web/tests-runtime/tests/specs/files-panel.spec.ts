// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The Files panel: chosen from a terminal pane's menu, it lists the terminal's folder on a "list"
// stream of the terminal's connection, goes down into folders and up, opens a file in the viewer
// and downloads one. Esc closes it and the keys are the terminal's again. The fake host serves a
// few fixed folders as the engine would; the engine's own rules for listing (the owner only, no
// link followed, the bounds) are tested in internal/engine.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  HOST_API,
  RES,
  activateFrame,
  hostLog,
  hostPrint,
  menusSettled,
  open,
  originOf,
  reconnect,
  resourceFrame,
  signIn,
  paneItem,
} from '../lib/rt.ts';
import { shell } from '../lib/local-link.ts';
import { viewer } from '../lib/file-viewer.ts';
import { ROWS_ON } from '../lib/screen.ts';

const since = async (kind: 'list' | 'read' | 'stdin' | 'resize', t0: number, terminal: string = RES.termA.id) =>
  (await hostLog(kind)).filter((l) => l.at >= t0 && l.terminal === terminal);

const panel = (f: Frame) => f.locator('.lem-files');
const row = (f: Frame, name: string) => f.locator('.lem-files-row').filter({ has: f.locator('.lem-files-entry', { hasText: new RegExp(`^${name.replace(/[.]/g, '\\.')}$`) }) });

const typed = async (t0: number) => (await since('stdin', t0)).map((l) => String(l.data)).join('');
const moveTo = async (to: string) => expect((await fetch(`${HOST_API}/folder?to=${encodeURIComponent(to)}`)).status).toBe(204);

async function act(f: Frame, name: string, action: string) {
  await f.getByRole('button', { name: `More: ${name}`, exact: true }).click();
  await f.getByRole('button', { name: action, exact: true }).click();
}

async function openFiles(page: Page, f: Frame) {
  await paneItem(page, RES.termA, 'Files');
  // A press while the closed menu still shields the frame goes to the Workspace behind, which takes
  // the keys from the panel and covers the pane.
  await menusSettled(page);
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

test('Files opens at the terminal’s folder, goes down and up, opens a file in the viewer, and Esc gives the keys back', { tag: '@security' }, async ({ page }) => {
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

test('a folder that cannot be listed says why; a large one says it is cut', { tag: '@security' }, async ({ page }) => {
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
  await row(f, 'dev/').locator('.lem-files-open').click();
  await row(f, 'api/').locator('.lem-files-open').click();
  await row(f, 'many/').locator('.lem-files-open').click();
  await expect(f.locator('.lem-files-row')).toHaveCount(2000);
  await expect(f.locator('.lem-files-note')).toHaveText('Showing the first 2,000: use the terminal for the rest');
});

test('Download in the panel saves the whole file under its own name', { tag: '@security' }, async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'one browser is enough for the save');
  const f = await shell(page);
  const t0 = Date.now();
  await openFiles(page, f);
  await row(f, 'src/').locator('.lem-files-open').click();
  await expect(f.locator('.lem-files-name')).toHaveText('~/dev/api/src');
  const saved = page.waitForEvent('download');
  await act(f, 'app.ts', 'Download');
  expect((await saved).suggestedFilename()).toBe('app.ts');
  expect((await since('read', t0)).map((l) => [l.path, l.whole])).toEqual([['/home/rt/dev/api/src/app.ts', true]]);
});

test('hidden files are shown once turned on, and that is remembered', async ({ page }) => {
  const f = await shell(page);
  await openFiles(page, f);
  const toggle = (g: Frame) => g.getByRole('button', { name: 'Hidden files' });
  await expect(row(f, 'README.md')).toBeVisible();
  await expect(row(f, '.env')).toHaveCount(0);
  await expect(toggle(f)).toHaveAttribute('aria-pressed', 'false');
  await toggle(f).click();
  await expect(row(f, '.env')).toHaveAttribute('data-dot', '');
  await page.reload();
  const g = await resourceFrame(page, RES.termA);
  await expect(g.locator('.lem-test-rows')).toContainText('$');
  // Its last screen, shown until the live one is there, has no files to list.
  await expect(g.locator('#terminal')).not.toHaveClass(/lem-kept/);
  await openFiles(page, g);
  await expect(toggle(g)).toHaveAttribute('aria-pressed', 'true');
  await expect(row(g, '.env')).toBeVisible();
});

test('Keep open docks the panel beside the terminal: one resize, remembered, and Esc only gives the keys back', { tag: '@security' }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  const f = await shell(page);
  const sizes = async (t: number) => (await since('resize', t)).map((l) => Number(l.cols));
  const t0 = Date.now();
  await openFiles(page, f);
  const keep = f.getByRole('button', { name: 'Keep open' });
  await expect(keep).toHaveAttribute('aria-pressed', 'false');
  await barOneRow(f);
  // Long enough for a second size to have been told.
  const settled = () => page.waitForTimeout(700);
  await settled();
  expect(await sizes(t0), 'lying over the terminal, the panel resized it').toEqual([]);

  await keep.click();
  await expect.poll(async () => (await sizes(t0)).length).toBe(1);
  await settled();
  expect(await sizes(t0), 'docking told the program more than one size').toHaveLength(1);
  const [docked] = await sizes(t0);
  const right = async (sel: string) => f.locator(sel).evaluate((e) => e.getBoundingClientRect().right);
  const left = await panel(f).evaluate((e) => e.getBoundingClientRect().left);
  expect(await right('#terminal')).toBeLessThanOrEqual(left);
  await barOneRow(f);

  await page.keyboard.press('Escape');
  await expect(panel(f)).toBeVisible();
  await page.keyboard.type('z');
  await expect.poll(() => typed(t0)).toBe('z');
  // Find is over the terminal, not under the panel.
  await page.keyboard.press('Control+Shift+F');
  await expect(f.locator('.lem-find')).toBeVisible();
  expect(await right('.lem-find')).toBeLessThanOrEqual(left);

  const t1 = Date.now();
  await f.getByRole('button', { name: 'Close files' }).click();
  await expect.poll(async () => (await sizes(t1)).length).toBe(1);
  expect((await sizes(t1))[0]).toBeGreaterThan(docked ?? 0);
  // Opened again it is docked at once, with one size; a narrower pane was never asked to keep it.
  const t2 = Date.now();
  await openFiles(page, f);
  await expect.poll(() => sizes(t2)).toEqual([docked]);
  await settled();
  expect(await sizes(t2)).toEqual([docked]);
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(keep).toHaveAttribute('aria-pressed', 'false');
  await expect(f.locator('body')).not.toHaveClass(/lem-files-docked/);
});

test('after a cd the list stays and the panel offers the terminal’s folder', async ({ page }) => {
  const f = await shell(page);
  const go = f.getByRole('button', { name: "Go to terminal's folder" });
  try {
    await openFiles(page, f);
    await expect(f.locator('.lem-files-name')).toHaveText('~/dev/api');
    // Going elsewhere in the panel is not the terminal's doing.
    await row(f, 'src/').locator('.lem-files-open').click();
    await expect(f.locator('.lem-files-name')).toHaveText('~/dev/api/src');
    await expect(go).toBeHidden();
    const t0 = Date.now();
    await moveTo('/home/rt/dev');
    await hostPrint(RES.termA, 'moved\r\n$ ');
    await expect(go).toBeVisible();
    await expect(f.locator('.lem-files-name')).toHaveText('~/dev/api/src');
    expect(await since('list', t0)).toEqual([]);
    await go.click();
    await expect(f.locator('.lem-files-name')).toHaveText('~/dev');
    await expect(go).toBeHidden();
  } finally {
    await moveTo('/home/rt/dev/api');
  }
});

test('Insert path types the path, relative and quoted, with no Enter; a planted name is one word or is not shown', { tag: '@security' }, async ({ page }) => {
  const f = await shell(page);
  try {
    const t0 = Date.now();
    await openFiles(page, f);
    await act(f, 'README.md', 'Insert path');
    await expect.poll(() => typed(t0)).toBe('README.md ');
    await expect(panel(f)).toBeVisible();
    // The terminal has the keys again.
    await page.keyboard.type('z');
    await expect.poll(() => typed(t0)).toBe('README.md z');

    await moveTo('/home/rt/planted');
    await hostPrint(RES.termA, 'moved\r\n$ ');
    await f.getByRole('button', { name: "Go to terminal's folder" }).click();
    await expect(f.locator('.lem-files-name')).toHaveText('~/planted');
    await expect(f.locator('.lem-files-note')).toHaveText('1 name cannot be shown');
    for (const [name, want] of [
      ['-rf', './-rf '],
      ["x'; touch pwned; '", "'x'\\''; touch pwned; '\\''' "],
      ['$(touch pwned)', "'./$(touch pwned)' "],
    ] as const) {
      const t = Date.now();
      await act(f, name, 'Insert path');
      await expect.poll(() => typed(t)).toBe(want);
    }
    const t1 = Date.now();
    // From elsewhere the whole path, by the keyboard.
    await moveTo('/home/rt/dev/api');
    await f.locator('.lem-files-filter').fill('-rf');
    await page.keyboard.press('Control+Enter');
    await expect.poll(() => typed(t1)).toBe('/home/rt/planted/-rf ');
  } finally {
    await moveTo('/home/rt/dev/api');
  }
});

test('Insert path while the last screen is kept through a reconnect: refused and said, not lost', async ({ page, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  test.skip(ROWS_ON, 'a stream of frames is not held back here');
  const f = await shell(page);
  await openFiles(page, f);
  const t0 = Date.now();
  const hold = async (how: 'hold' | 'off') => expect((await fetch(`${HOST_API}/snapshot?do=${how}`)).status).toBe(200);
  await hold('hold');
  try {
    await reconnect(page, RES.termA);
    await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === RES.termA.id && l.type === 'terminal').length, { timeout: 30_000 }).toBe(1);
    await expect(f.locator('#terminal')).toHaveClass(/lem-kept/);
    await activateFrame(page, f);
    await act(f, 'README.md', 'Insert path');
    await expect(f.locator('.lem-note')).toHaveText('The connection dropped');
    await hostPrint(RES.termA, '$ ');
    await expect(f.locator('#terminal')).not.toHaveClass(/lem-kept/);
    await f.getByRole('button', { name: 'Insert path', exact: true }).click();
    await expect.poll(() => typed(t0)).toBe('README.md ');
  } finally {
    await hold('off');
  }
});

for (const how of ['Insert path', 'Ctrl+Enter', 'Close files'] as const) {
  test(`Enter held down on ${how} never reaches the shell; pressed again it does`, { tag: '@security' }, async ({ page }) => {
    const f = await shell(page);
    await openFiles(page, f);
    const t0 = Date.now();
    if (how === 'Ctrl+Enter') {
      await f.locator('.lem-files-filter').fill('README');
      await page.keyboard.down('Control');
    } else {
      await f.getByRole('button', { name: 'More: README.md', exact: true }).click();
      await f.getByRole('button', { name: how, exact: true }).focus();
    }
    const want = how === 'Close files' ? '' : 'README.md ';
    await page.keyboard.down('Enter');
    for (let i = 0; i < 12; i++) {
      await page.waitForTimeout(50);
      await page.keyboard.down('Enter');
    }
    // The grid had the keys for the later ones.
    await expect(f.locator('.xterm-helper-textarea')).toBeFocused();
    await page.keyboard.up('Enter');
    if (how === 'Ctrl+Enter') await page.keyboard.up('Control');
    await page.keyboard.press('Enter');
    await expect.poll(() => typed(t0)).toBe(`${want}\r`);
  });
}

test('Copy path puts the whole path on the clipboard and types nothing', { tag: '@security' }, async ({ page }) => {
  await page.context().addInitScript(() => {
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      (window as unknown as { __copied: string }).__copied = data;
      set.call(this, type, data);
    };
  });
  const f = await shell(page);
  const t0 = Date.now();
  await openFiles(page, f);
  await act(f, 'README.md', 'Copy path');
  await expect(f.locator('.lem-note')).toHaveText('Path copied');
  expect(await f.evaluate(() => (window as unknown as { __copied: string }).__copied)).toBe('/home/rt/dev/api/README.md');
  expect(await typed(t0)).toBe('');
});

test('a terminal whose engine lists no folders says so, and asks for nothing', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termB);
  const f = await resourceFrame(page, RES.termB);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  const t0 = Date.now();
  await paneItem(page, RES.termB, 'Files');
  await expect(f.locator('.lem-note')).toHaveText('Update Lem Engine on this machine to browse its files');
  await expect(panel(f)).toBeHidden();
  expect(await since('list', t0, RES.termB.id)).toEqual([]);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 320, height: 640 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('the panel is the whole frame, its bar one row, its rows 44 px', async ({ page }) => {
    const f = await shell(page, { tap: true });
    await openFiles(page, f);
    const [w, h, ww, wh] = await panel(f).evaluate((p) => [p.getBoundingClientRect().width, p.getBoundingClientRect().height, window.innerWidth, document.body.clientHeight]);
    expect([w, h]).toEqual([ww, wh]);
    await barOneRow(f);
    expect((await row(f, 'README.md').locator('.lem-files-open').boundingBox())?.height).toBe(44);
    // Nothing to keep open over the whole frame, and no keyboard over the list.
    await expect(f.getByRole('button', { name: 'Keep open' })).toBeHidden();
    await expect(panel(f)).toBeFocused();
  });

  test('after a cd the sheet offers the terminal’s folder, as high as a finger needs, and stays the whole frame', async ({ page }) => {
    const f = await shell(page, { tap: true });
    const go = f.getByRole('button', { name: "Go to terminal's folder" });
    try {
      await openFiles(page, f);
      await expect(go).toBeHidden();
      await moveTo('/home/rt/dev');
      await hostPrint(RES.termA, 'moved\r\n$ ');
      await expect(go).toBeVisible();
      const box = await go.evaluate((b) => {
        const r = b.getBoundingClientRect();
        return { height: r.height, inView: r.left >= 0 && r.right <= window.innerWidth && r.bottom <= document.body.clientHeight };
      });
      expect(box).toEqual({ height: 44, inView: true });
      expect(await panel(f).evaluate((p) => p.getBoundingClientRect().height === document.body.clientHeight)).toBe(true);
      await go.tap();
      await expect(f.locator('.lem-files-name')).toHaveText('~/dev');
      await expect(go).toBeHidden();
    } finally {
      await moveTo('/home/rt/dev/api');
    }
  });

  test('Insert path closes the sheet', { tag: '@security' }, async ({ page }) => {
    const f = await shell(page, { tap: true });
    const t0 = Date.now();
    await openFiles(page, f);
    await f.getByRole('button', { name: 'More: README.md', exact: true }).tap();
    const insert = f.getByRole('button', { name: 'Insert path' });
    expect((await insert.boundingBox())?.height).toBe(44);
    await insert.tap();
    await expect(panel(f)).toBeHidden();
    await expect.poll(() => typed(t0)).toBe('README.md ');
  });
});
