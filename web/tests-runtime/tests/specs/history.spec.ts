// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// The history view on the desktop (term.js; tag 6, ADR-0004 §4.1.3): a
// wheel at a shell prompt in tmux's screen opens it; it scrolls natively,
// loads pages ahead, shows the start; mouse selection and the copy keys
// copy from it across pages; typing, a paste, the wheel past the bottom and
// Live go back to the live screen; output while it is open makes the next
// key only go live (or, at its bottom, closes it); an answer outside the
// rules is refused, and an open left unanswered scrolls the old way; a
// program that tracks the mouse keeps the wheel; and what the history holds
// is shown as text, in cell order, nothing more. The
// fake host plants the history (fakehost/history.go); the phone's side is
// mobile.spec.ts.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, SECURE, activateFrame, hostLog, open, pressChrome, resourceFrame, signIn, type HostLine } from '../lib/rt.ts';

const mine = (l: HostLine[], t0: number) => l.filter((x) => x.at >= t0 && x.terminal === RES.termA.id);
const typedSince = async (t0: number) => mine(await hostLog('stdin'), t0).map((l) => String(l.data)).join('');

/** termA at tmux's shell prompt (the alternate screen, no mouse tracking). */
async function prompt(page: Page): Promise<{ f: Frame; t0: number }> {
  await page.context().addInitScript(() => {
    const w = window as unknown as { __copies: string[] };
    w.__copies = [];
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      w.__copies.push(data);
      set.call(this, type, data);
    };
  });
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('alt\r');
  await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  return { f, t0: Date.now() };
}

/** The middle of the grid, in page coordinates. */
async function middle(f: Frame): Promise<{ x: number; y: number }> {
  const frame = await (await f.frameElement()).boundingBox();
  const s = await f.locator('.xterm-screen').boundingBox();
  if (frame === null || s === null) throw new Error('no box');
  return { x: s.x + s.width / 2, y: s.y + s.height / 2 };
}

const view = (f: Frame) => f.locator('.lem-history');

/** Scrolls the view to its start (in steps, as a wheel would: pages load as it goes). */
async function toStart(f: Frame): Promise<void> {
  await expect
    .poll(
      async () =>
        f.evaluate(() => {
          const hv = document.querySelector('.lem-history') as HTMLElement;
          hv.scrollBy(0, -hv.clientHeight * 4);
          return document.querySelector('.lem-history-edge')?.textContent;
        }),
      { timeout: 15_000 },
    )
    .toBe('Start of history');
}

test('a wheel at a shell prompt opens the history view: no keys to the shell, native scrolling, the start, and back by the wheel', async ({ page }) => {
  const { f, t0 } = await prompt(page);
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -120);
  await expect(view(f)).toBeVisible();
  await expect(f.locator('.lem-live')).toBeVisible();
  // tmux's screen with no tracking: xterm would have sent Up (shell history).
  expect(JSON.stringify(await typedSince(t0)), 'the wheel typed into the shell').toBe('""');
  expect(mine(await hostLog('scroll'), t0), 'tag 5 was sent').toEqual([]);
  const opens = mine(await hostLog('history'), t0).filter((l) => l.op === 1);
  expect(opens.length).toBe(1);

  // Further wheels scroll it, in the page: no request per step.
  const before = mine(await hostLog('history'), t0).length;
  for (let i = 0; i < 10; i++) await page.mouse.wheel(0, -60);
  await expect(view(f).locator('.lem-hl', { hasText: /^history-1500$/ })).toBeVisible();
  expect(mine(await hostLog('history'), t0).length - before, 'requests for 10 wheel steps').toBeLessThanOrEqual(1);

  await toStart(f);
  await expect(view(f).locator('.lem-hl').first()).toHaveText('history-1');
  const reqs = mine(await hostLog('history'), t0);
  expect(reqs.filter((l) => l.op === 2).length, 'pages for 1500 lines').toBeLessThanOrEqual(4);
  if (process.env.RT_SCREENS === '1' && test.info().project.name === 'chromium') {
    await view(f).locator('.lem-hl', { hasText: /^history-100$/ }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: './results/screens/history-desktop.png' });
  }

  // Down past the bottom: live again.
  await f.evaluate(() => {
    const hv = document.querySelector('.lem-history') as HTMLElement;
    hv.scrollTop = 0;
  });
  await page.mouse.move(m.x, m.y);
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 120);
  await expect(view(f)).toBeHidden();
  await expect(f.locator('.lem-live')).toBeHidden();
  await expect.poll(async () => mine(await hostLog('history'), t0).filter((l) => l.op === 3).length).toBe(1);
  expect(JSON.stringify(await typedSince(t0))).toBe('""');
});

test('rendering: colours and bold as xterm draws them, wide characters in two cells, a long line wrapped, hidden text kept', async ({ page }) => {
  // A grid under 132 columns, so the long line (264 cells) takes three rows.
  await page.setViewportSize({ width: 1000, height: 720 });
  const { f } = await prompt(page);
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -120);
  await toStart(f);
  const at = (text: string | RegExp) => view(f).locator('.lem-hl', { hasText: text });
  await at(/^history-100$/).scrollIntoViewIfNeeded();
  const red = await at(/^history-100$/).locator('span').evaluate((e) => [getComputedStyle(e).color, getComputedStyle(e).fontWeight]);
  expect(red).toEqual(['rgb(239, 41, 41)', '700']);
  await at('wide').scrollIntoViewIfNeeded();
  const wides = await at('wide').locator('.lem-w').evaluateAll((es) => es.map((e) => [e.textContent, e.getBoundingClientRect().width]));
  expect(wides.map((w) => w[0])).toEqual(['中', '文', '字']);
  const cw = await f.evaluate(() => {
    const hv = document.querySelector('.lem-history') as HTMLElement;
    return parseFloat(hv.style.getPropertyValue('--lem-cell'));
  });
  for (const [, w] of wides) expect(Math.abs(Number(w) - 2 * cw)).toBeLessThan(1);
  await expect(at('wide')).toHaveText('wide 中文字 end');
  const long = at(/^long-/);
  await expect(long).toHaveText(`long-${'0123456789'.repeat(25)}-end`);
  const row = await f.evaluate(() => parseFloat((document.querySelector('.lem-history') as HTMLElement).style.getPropertyValue('--lem-row')));
  expect((await long.boundingBox())?.height ?? 0, 'the long line wraps at the grid\'s width').toBeGreaterThan(2.5 * row);
  await expect(at('hidden-text')).toHaveText('seen hidden-text after');
  expect(await at('hidden-text').locator('span').evaluate((e) => getComputedStyle(e).color)).toBe('rgba(0, 0, 0, 0)');
});

test('[secure] what the history holds is text: no clipboard write, title, link, report or screen change from its escapes', async ({ page }) => {
  const { f, t0 } = await prompt(page);
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -120);
  await toStart(f);
  const line = view(f).locator('.lem-hl', { hasText: 'js-link' });
  expect(await line.evaluate((e) => e.textContent), `${SECURE} the hostile line is not its text`).toBe('js-link<img src=x onerror=window.top.pwned=2>hostile-history');
  const styled = view(f).locator('.lem-hl', { hasText: 'styled-hostile' });
  expect(await styled.evaluate((e) => e.textContent), `${SECURE} a styled run is not its text`).toBe('<b>styled-hostile</b><img src=x onerror=window.top.pwned=3>');
  expect(await view(f).locator('*').evaluateAll((es) => [...new Set(es.map((e) => e.tagName))].sort()), `${SECURE} the view holds more than lines`).toEqual(['DIV', 'SPAN']);
  // A bidi override would show "cp invoiceexe.pdf x": the cells in order, as xterm shows them.
  const bidi = view(f).locator('.lem-hl', { hasText: 'invoice' });
  expect(await bidi.evaluate((e) => e.textContent), `${SECURE} a bidi control reached the view`).toBe('cp invoicefdp.exe x');
  expect(await bidi.evaluate((e) => [getComputedStyle(e).unicodeBidi, getComputedStyle(e).direction]), `${SECURE} the browser may reorder a line`).toEqual([
    'isolate-override',
    'ltr',
  ]);
  expect(await f.evaluate(() => document.title), `${SECURE} the history set the title`).toBe('Lem terminal');
  expect(await f.evaluate(() => (window as unknown as { __copies: string[] }).__copies), `${SECURE} the history wrote the clipboard`).toEqual([]);
  await line.click();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned), `${SECURE} a link in the history ran`).toBeUndefined();
  expect(await typedSince(t0), `${SECURE} a report reached the shell`).not.toContain('title');
  // The live screen under it is untouched: still tmux's (alternate) screen.
  expect(await f.evaluate(() => document.querySelector('.lem-test-rows')?.textContent), `${SECURE} the history drew on the live screen`).toContain('alt screen');
});

test('mouse selection across a page boundary, then the copy key: the lines as shown; then a key goes live, to the shell', async ({ page }) => {
  const { f, t0 } = await prompt(page);
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -120);
  await expect(view(f)).toBeVisible();
  // The first page is the newest max(100, 3 rows) lines, the screen's rows among them.
  const open = mine(await hostLog('history'), t0).find((l) => l.op === 1);
  const rows = await f.evaluate(() => document.querySelectorAll('.lem-test-rows > div').length);
  const edge = 1500 - (Number(open?.lines) - rows); // the oldest history line of the first page
  await expect.poll(async () => mine(await hostLog('history'), t0).filter((l) => l.op === 2).length).toBeGreaterThan(0);
  const a = view(f).locator('.lem-hl', { hasText: new RegExp(`^history-${edge - 2}$`) });
  const b = view(f).locator('.lem-hl', { hasText: new RegExp(`^history-${edge + 2}$`) });
  await a.scrollIntoViewIfNeeded();
  const ra = await a.boundingBox();
  const rb = await b.boundingBox();
  if (ra === null || rb === null) throw new Error('lines not shown');
  await page.mouse.move(ra.x + 1, ra.y + ra.height / 2);
  await page.mouse.down();
  await page.mouse.move(rb.x + 200, rb.y + rb.height / 2, { steps: 8 });
  await page.mouse.up();
  const want = [-2, -1, 0, 1, 2].map((d) => `history-${edge + d}`).join('\n');
  expect((await f.evaluate(() => getSelection()?.toString() ?? '')).trim()).toBe(want);
  expect(await f.evaluate(() => (window as unknown as { __copies: string[] }).__copies), 'copied before the key').toEqual([]);
  await page.keyboard.press('Control+c');
  await expect.poll(() => f.evaluate(() => (window as unknown as { __copies: string[] }).__copies.at(-1)?.trim())).toBe(want);
  expect(JSON.stringify(await typedSince(t0)), 'the copy key reached the shell').toBe('""');
  await expect(view(f)).toBeVisible();

  // Typed with the focus in the view: live, and the key is the shell's.
  await page.keyboard.press('z');
  await expect(view(f), `${SECURE} a key typed into the view left it open over the screen`).toBeHidden();
  await expect.poll(() => typedSince(t0)).toBe('z');
  await page.keyboard.press('Enter');
  await expect.poll(() => typedSince(t0)).toBe('z\r');
});

test('Live goes back, and says when output came meanwhile, while the view stays where it was', async ({ page }) => {
  const { f, t0 } = await prompt(page);
  await page.keyboard.type('redraw\r');
  await expect(f.locator('.lem-test-rows')).toContainText('pick alpha-beta gamma');
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -200);
  await expect(view(f)).toBeVisible();
  const live = f.locator('.lem-live');
  await expect(live).not.toHaveClass(/lem-new/);
  const shown = () => f.evaluate(() => {
    const hv = document.querySelector('.lem-history') as HTMLElement;
    const r = hv.getBoundingClientRect();
    return document.elementFromPoint(r.left + 4, r.top + r.height / 2)?.closest('.lem-hl')?.textContent ?? '';
  });
  const before = await shown();
  // The program draws (1.5 s after "redraw"): under the view, into the live screen.
  await expect(live).toHaveClass(/lem-new/, { timeout: 5000 });
  await expect(live).toHaveAttribute('aria-label', 'Live: new output');
  expect(await shown(), 'the view moved with the output').toBe(before);
  await live.click();
  await expect(view(f)).toBeHidden();
  await expect(f.locator('.lem-test-rows')).toContainText('pick SECRET-XY gamma');
  expect(JSON.stringify(await typedSince(t0)).includes('redraw')).toBe(true);
});

test('[secure] output while the view was open: at its bottom, the first key only goes live and is not sent', async ({ page }) => {
  const { f, t0 } = await prompt(page);
  await page.keyboard.type('redraw\r');
  await expect(f.locator('.lem-test-rows')).toContainText('pick alpha-beta gamma');
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -200);
  await expect(view(f)).toBeVisible();
  await expect(f.locator('.lem-live')).toHaveClass(/lem-new/, { timeout: 5000 });
  // At its bottom the view looks just like a screen that is no longer there.
  await f.evaluate(() => {
    (document.querySelector('.lem-history') as HTMLElement).scrollTop = 0;
  });
  await page.waitForTimeout(100);
  await expect(view(f)).toBeVisible();
  // Up: what the shell would take as its history (a key that sends ESC,
  // which only the keydown guard stops; the input sink lets ESC by).
  await page.keyboard.press('ArrowUp');
  await expect(view(f)).toBeHidden();
  await expect(f.locator('.lem-test-rows')).toContainText('pick SECRET-XY gamma');
  await page.waitForTimeout(300);
  expect(await typedSince(t0), `${SECURE} a key typed on a stale view reached the shell`).toBe('redraw\r');
  await page.keyboard.press('y');
  await expect.poll(() => typedSince(t0)).toBe('redraw\ry');
});

test('[secure] while the view is stale, a paste at the terminal, an IME commit and a phone keyboard\'s text reach nothing', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'IME and text insertion are driven through CDP');
  const { f, t0 } = await prompt(page);
  const m = await middle(f);
  const cdp = await page.context().newCDPSession(page);
  let sent = '';
  const staleAgain = async () => {
    await page.keyboard.type('redraw\r');
    sent += 'redraw\r';
    await expect.poll(() => typedSince(t0)).toBe(sent);
    await page.waitForTimeout(200);
    await page.mouse.move(m.x, m.y);
    await page.mouse.wheel(0, -200);
    await expect(view(f)).toBeVisible();
    await expect(f.locator('.lem-live')).toHaveClass(/lem-new/, { timeout: 5000 });
  };

  // A paste aimed at xterm's textarea (a menu's, a phone's): no keydown.
  await staleAgain();
  await f.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'pasted-while-stale');
    document.querySelector('.xterm-helper-textarea')?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(view(f)).toBeHidden();
  await page.waitForTimeout(300);
  expect(await typedSince(t0), `${SECURE} a paste on a stale view reached the shell`).toBe(sent);

  // A desktop IME: its key (229) only goes live; the commit that follows is dropped.
  await staleAgain();
  const ime = { windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229, key: 'Process', code: 'KeyK' };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ime });
  await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
  await cdp.send('Input.insertText', { text: 'か' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ime });
  await expect(view(f)).toBeHidden();
  await page.waitForTimeout(300);
  expect(await typedSince(t0), `${SECURE} an IME commit on a stale view reached the shell`).toBe(sent);

  // A phone keyboard's text, with no keydown at all.
  await staleAgain();
  await cdp.send('Input.insertText', { text: 'yes' });
  await expect(view(f)).toBeHidden();
  await page.waitForTimeout(300);
  expect(await typedSince(t0), `${SECURE} a keyboard's text on a stale view reached the shell`).toBe(sent);

  // Live now: the next key is the shell's.
  await page.waitForTimeout(1100);
  await page.keyboard.press('y');
  await expect.poll(() => typedSince(t0)).toBe(`${sent}y`);
});

test('an open answered out of order (unavailable first, the one queued before it after): the last answer opens the view, and pages follow', async ({ page }) => {
  const { f, t0 } = await prompt(page);
  await page.keyboard.type('histlate\r');
  await expect.poll(() => typedSince(t0)).toBe('histlate\r');
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -120);
  await expect.poll(async () => mine(await hostLog('history'), t0).filter((l) => l.op === 1).length).toBe(1);
  // Closed while that open is in flight (its answer is held), then opened again.
  await page.keyboard.press('x');
  await expect.poll(() => typedSince(t0)).toBe('histlate\rx');
  await page.mouse.wheel(0, -120);
  await expect(view(f)).toBeVisible();
  await toStart(f);
  expect(mine(await hostLog('scroll'), t0), 'the open fell back to tag 5').toEqual([]);
});

test('[secure] at the view\'s bottom, new output goes live', async ({ page }) => {
  const { f } = await prompt(page);
  await page.keyboard.type('redraw\r');
  await expect(f.locator('.lem-test-rows')).toContainText('pick alpha-beta gamma');
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -120);
  await expect(view(f)).toBeVisible();
  await f.evaluate(() => {
    (document.querySelector('.lem-history') as HTMLElement).scrollTop = 0;
  });
  await expect(f.locator('.lem-test-rows')).toContainText('pick SECRET-XY gamma', { timeout: 5000 });
  await expect(view(f), `${SECURE} the view at its bottom stayed over new output`).toBeHidden();
});

test('[secure] an answer outside the rules is refused; an open left unanswered scrolls the old way after 3 s', async ({ page }) => {
  const { f } = await prompt(page);
  await page.keyboard.type('histbad\r');
  await expect.poll(async () => (await typedSince(0)).includes('histbad\r')).toBe(true);
  const t1 = Date.now();
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -120);
  await expect.poll(async () => mine(await hostLog('history'), t1).filter((l) => l.op === 1).length).toBe(1);
  await page.waitForTimeout(1000);
  await expect(view(f), `${SECURE} the frame took an answer outside the rules`).toBeHidden();
  expect(await f.evaluate(() => document.body.textContent), `${SECURE} the frame showed an answer outside the rules`).not.toContain('malformed-answer');
  // Unanswered: after HISTORY.openWait, the wheel's travel goes as tag 5.
  await expect.poll(async () => mine(await hostLog('scroll'), t1).length, { timeout: 5000 }).toBeGreaterThan(0);
  const first = mine(await hostLog('scroll'), t1).at(0);
  expect((first?.at ?? 0) - t1, 'the fallback came before HISTORY.openWait').toBeGreaterThan(2500);
  await expect(view(f)).toBeHidden();
});

test('a paste in the view goes to the shell, cleaned, and goes live', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'clipboard permissions can be granted only on Chromium');
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: D });
  const { f, t0 } = await prompt(page);
  await pressChrome(page);
  await page.evaluate(() => navigator.clipboard.writeText('pasted\x1b[201~x'));
  // The keys left the pane for the chrome: a wheel reaches it again once it
  // is pressed (the focus guard's cover).
  await activateFrame(page, f);
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -200);
  await expect(view(f)).toBeVisible();
  await page.mouse.click(m.x, m.y);
  await expect(view(f)).toBeVisible();
  await page.keyboard.press('Control+V');
  await expect(view(f)).toBeHidden();
  await expect.poll(() => typedSince(t0)).toContain('pasted');
  const typed = await typedSince(t0);
  expect(typed, 'Ctrl+V went as ^V').not.toContain('\x16');
  expect(typed, `${SECURE} an escape survived a paste in the view`).toContain('pasted[201~x');
});

test('a program that tracks the mouse keeps the wheel: its reports, no view', async ({ page }) => {
  const { f } = await prompt(page);
  await page.keyboard.type('mouse\r');
  await expect(f.locator('.lem-test-rows')).toContainText('mouse on');
  const m = await middle(f);
  const t1 = Date.now();
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(500);
  await expect(view(f)).toBeHidden();
  expect(mine(await hostLog('history'), t1)).toEqual([]);
  expect(await typedSince(t1)).toMatch(/\x1b\[<64;/);
});

test('a resize while the view is open lays it out again over the grid', async ({ page }) => {
  const { f } = await prompt(page);
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -120);
  await expect(view(f)).toBeVisible();
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.setViewportSize({ width: size.width - 300, height: size.height - 100 });
  await expect
    .poll(async () => {
      const [g, v] = await Promise.all([f.locator('.xterm-screen').boundingBox(), view(f).boundingBox()]);
      return g !== null && v !== null && Math.abs(g.width - v.width) < 1 && Math.abs(g.height - v.height) < 1;
    })
    .toBe(true);
  await expect(view(f)).toBeVisible();
});
