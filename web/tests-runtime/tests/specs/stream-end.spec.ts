// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The words the page writes as a terminal's stream ends, where the person sees them, for an
// owner and for a guest: under what the program last showed, on the row after its cursor, as
// xterm.js writes them. With the rows on (RT_TERM_ROWS=on) they are drawn over the rows, as
// xterm.js's screen is hidden under them; with them off, xterm.js shows them as it always has.

import type { Frame } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, activateFrame, open, resourceFrame, signIn } from '../lib/rt.ts';
import { ROWS_ON, shown } from '../lib/screen.ts';
import { openAsViewer } from '../lib/viewer.ts';

/** The rows the terminal shows, their blanks at the end left out, and who draws them. */
async function screen(f: Frame): Promise<{ by: string; lines: string[] }> {
  const s = await shown(f);
  return { by: s.by, lines: s.lines.map((l) => l.replace(/\s+$/, '')) };
}

/** The row that holds text, the two before it and the one after. */
const around = (lines: string[], text: string) => {
  const i = lines.findIndex((l) => l.includes(text));
  return i < 0 ? null : { above: lines[i - 2] ?? '', before: lines[i - 1] ?? '', at: lines[i], after: lines[i + 1] ?? '' };
};

test("an owner's shell that exits: the session's end is said under its last words", async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('lem-rt shell');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('exit\r');
  await expect(f.locator('.lem-test-rows'), 'the page never said the session ended').toContainText('[session ended]');
  const s = await screen(f);
  expect(s.by, 'who draws the terminal').toBe(ROWS_ON ? 'rows' : 'xterm');
  expect(s.lines.join('\n'), 'what the shell showed before it exited is gone').toContain('lem-rt shell');
  // The shell's last line ended in a line feed, and the page's words begin with one.
  expect(around(s.lines, '[session ended]'), 'the words, under the shell\'s last line, on a row of their own')
    .toEqual({ above: 'logout', before: '', at: '[session ended]', after: '' });
});

test("a guest's view that ends: the end is said under the owner's last words", async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  expect((await fetch(`${HOST_API}/view?do=frames`)).status).toBe(200);
  try {
    await openAsViewer(page);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
    expect((await screen(f)).by, 'who draws the view').toBe(ROWS_ON ? 'rows' : 'xterm');
    expect((await fetch(`${HOST_API}/view?do=end`)).status).toBe(200);
    await expect(f.locator('.lem-test-rows'), 'the page never said the view ended').toContainText('[session ended]');
    const s = await screen(f);
    expect(s.lines.join('\n'), 'what the view showed before it ended is gone').toContain('lem-rt view');
    const a = around(s.lines, '[session ended]');
    expect(a?.above, 'the owner\'s last words, then the page\'s').toContain('viewing ended');
    expect(a?.before).toBe('');
    expect(a?.at).toBe('[session ended]');
  } finally {
    await fetch(`${HOST_API}/view?do=noframes`);
  }
});
