// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A path in a terminal's output, pressed with Ctrl (Cmd on a Mac) or tapped, opens the file in a
// viewer at its line, read only, on a "read" stream of the terminal's connection. Esc closes it
// and the keys are the terminal's again, as they were. The fake host serves a few fixed files as
// the engine would; the engine's own rules for reading are tested in internal/engine.

import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, hostLog, hostPrint, open, resourceFrame, signIn } from '../lib/rt.ts';
import { shell } from '../lib/local-link.ts';
import { barOneRow, print, viewer } from '../lib/file-viewer.ts';
import { clickText } from '../lib/term-hook.ts';
import { Finger, cellOf } from '../lib/touch.ts';

const since = async (kind: 'read' | 'stdin', t0: number, terminal: string = RES.termA.id) =>
  (await hostLog(kind)).filter((l) => l.at >= t0 && l.terminal === terminal);

test('a pressed path opens at its line, Esc closes it, and the keys are the terminal’s again', async ({ page }) => {
  const f = await shell(page);
  await print(f, '\r\nsrc/app.ts:42:7 - error TS2322\r\n', 'src/app.ts:42:7');
  const t0 = Date.now();
  // A plain click is the terminal's: nothing opens.
  await clickText(f, 'src/app.ts:42');
  await page.waitForTimeout(300);
  await expect(viewer(f)).toBeHidden();
  await clickText(f, 'src/app.ts:42', { mod: 'Control' });
  await expect(viewer(f)).toBeVisible();
  await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
  await expect(f.locator('.lem-viewer-name')).toHaveText('~/dev/api/src/app.ts');
  await expect(f.locator('.lem-viewer-text')).toContainText('export const line42 = 42;');
  // Nothing in the file reorders what is shown.
  expect(await f.locator('.lem-viewer-text').textContent()).not.toContain('‮');
  // Line 42 is marked and in view.
  const mark = await f.locator('.lem-viewer-mark').boundingBox();
  const body = await f.locator('.lem-viewer-body').boundingBox();
  expect(mark && body && mark.y >= body.y && mark.y < body.y + body.height).toBeTruthy();
  expect((await since('read', t0)).map((l) => [l.path, l.whole])).toEqual([['src/app.ts', false]]);
  await barOneRow(f);

  // A press beside the viewer gives the keys to nothing behind it.
  const box = await (await f.frameElement()).boundingBox();
  await page.mouse.click((box?.x ?? 0) + 4, (box?.y ?? 0) + 4);
  await expect(viewer(f)).toBeVisible();
  // The keys are the viewer's: what is typed reaches no program.
  await page.keyboard.type('q');
  await page.keyboard.press('Escape');
  await expect(viewer(f)).toBeHidden();
  await page.keyboard.type('z');
  await expect.poll(async () => (await since('stdin', t0)).map((l) => String(l.data)).join('')).toBe('z');
});

test('a file of 5 MB of newlines shows a window of its lines, and the pane goes on', async ({ page }) => {
  const f = await shell(page);
  await print(f, '\r\n./blank.txt:4000000\r\n', 'blank.txt');
  await clickText(f, './blank.txt:4000000', { mod: 'Control' });
  await expect(f.locator('.lem-viewer-part')).toHaveText('Showing lines 3,990,000 to 4,009,999 of 5,242,880', { timeout: 15_000 });
  await expect(f.locator('.lem-viewer-nums')).toContainText('4000000');
  await page.keyboard.press('Escape');
  await expect(viewer(f)).toBeHidden();
});

test('a file that cannot be shown says why, and what it is', async ({ page }) => {
  const f = await shell(page);
  await print(f, '\r\nsecret.txt:3 ./dump.bin ./logo.png\r\n', 'logo.png');
  await clickText(f, 'secret.txt:3', { mod: 'Control' });
  await expect(f.locator('.lem-viewer-plain')).toHaveText('No permission to read this file');
  await page.keyboard.press('Escape');
  await clickText(f, './dump.bin', { mod: 'Control' });
  await expect(f.locator('.lem-viewer-plain')).toHaveText('142 MB, too large to show');
  await expect(f.getByRole('button', { name: 'Download' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await clickText(f, './logo.png', { mod: 'Control' });
  await expect(f.locator('.lem-viewer-plain')).toHaveText('10 bytes, picture');
  await f.getByRole('button', { name: 'Close' }).click();
  await expect(viewer(f)).toBeHidden();
});

test('text that names no file, a slash command, opens nothing', async ({ page }) => {
  const f = await shell(page);
  await print(f, '\r\n> /compact ./gone.txt src/app.ts:1\r\n', 'src/app.ts:1');
  const t0 = Date.now();
  // The engine is asked, and says there is no such file: nothing shows.
  for (const [text, asked] of [['/compact', 1], ['./gone.txt', 2]] as const) {
    await clickText(f, text, { mod: 'Control' });
    await expect.poll(async () => (await since('read', t0)).length).toBe(asked);
    await page.waitForTimeout(300);
    await expect(viewer(f), text).toBeHidden();
  }
  // A file is opened as before.
  await clickText(f, 'src/app.ts:1', { mod: 'Control' });
  await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
  await expect(f.locator('.lem-viewer-name')).toHaveText('~/dev/api/src/app.ts');
});

test('Download reads the whole file and saves it under its own name', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'one browser is enough for the save');
  const f = await shell(page);
  await print(f, '\r\nsrc/app.ts:1\r\n', 'src/app.ts:1');
  const t0 = Date.now();
  await clickText(f, 'src/app.ts:1', { mod: 'Control' });
  await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
  const saved = page.waitForEvent('download');
  await f.getByRole('button', { name: 'Download' }).click();
  expect((await saved).suggestedFilename()).toBe('app.ts');
  expect((await since('read', t0)).map((l) => l.whole)).toEqual([false, true]);
});

test('a terminal whose engine reads no files has no path links', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termB);
  const f = await resourceFrame(page, RES.termB);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await hostPrint(RES.termB, '\r\nsrc/app.ts:42\r\n');
  await expect(f.locator('.lem-test-rows')).toContainText('src/app.ts:42');
  const t0 = Date.now();
  await clickText(f, 'src/app.ts:42', { mod: 'Control' });
  await page.waitForTimeout(500);
  await expect(viewer(f)).toBeHidden();
  expect(await since('read', t0, RES.termB.id)).toEqual([]);
});

test.describe('on a phone', () => {
  // Only CDP's touches are trusted, and the frame opens a file only for a trusted press.
  test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium only: trusted touches come from CDP');
  test.use({ viewport: { width: 320, height: 640 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('a tapped path opens the viewer the whole height of the screen, its bar one row', async ({ page, browserName }) => {
    const f = await shell(page, { tap: true });
    await print(f, '\r\nsrc/app.ts:3\r\n', 'src/app.ts:3');
    const finger = await Finger.on(page, f, browserName);
    const at = await cellOf(f, 'src/app.ts:3', 3);
    await finger.fire('start', [at]);
    await finger.fire('end', [at]);
    await expect(viewer(f)).toBeVisible({ timeout: 10_000 });
    // The frame's whole height: the sheet has no margin on a phone.
    const [sheet, whole] = await viewer(f).evaluate((v) => [v.getBoundingClientRect().height, document.body.clientHeight]);
    expect(sheet).toBe(whole);
    await barOneRow(f);
  });
});
