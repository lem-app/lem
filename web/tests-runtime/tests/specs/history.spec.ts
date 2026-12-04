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
// copy from it across pages; typing, the wheel past the bottom and Live go
// back to the live screen; a program that tracks the mouse keeps the
// wheel; and what the history holds is shown as text, nothing more. The
// fake host plants the history (fakehost/history.go); the phone's side is
// mobile.spec.ts.

import { expect, test, type Frame, type Page } from '@playwright/test';
import { RES, SECURE, hostLog, open, resourceFrame, signIn, type HostLine } from '../lib/rt.ts';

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
  await expect(f.locator('.xterm-rows')).toContainText('$');
  await f.locator('.xterm').click();
  await page.keyboard.type('alt\r');
  await expect(f.locator('.xterm-rows')).toContainText('alt screen');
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
  const line = view(f).locator('.lem-hl', { hasText: 'hostile-history' });
  await expect(line, `${SECURE} the hostile line is not its text`).toHaveText('js-link<img src=x onerror=window.top.pwned=2>hostile-history');
  expect(await view(f).locator('*').evaluateAll((es) => [...new Set(es.map((e) => e.tagName))].sort()), `${SECURE} the view holds more than lines`).toEqual(['DIV', 'SPAN']);
  expect(await f.evaluate(() => document.title), `${SECURE} the history set the title`).toBe('Lem terminal');
  expect(await f.evaluate(() => (window as unknown as { __copies: string[] }).__copies), `${SECURE} the history wrote the clipboard`).toEqual([]);
  await line.click();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned), `${SECURE} a link in the history ran`).toBeUndefined();
  expect(await typedSince(t0), `${SECURE} a report reached the shell`).not.toContain('title');
  // The live screen under it is untouched: still tmux's (alternate) screen.
  expect(await f.evaluate(() => document.querySelector('.xterm-rows')?.textContent), `${SECURE} the history drew on the live screen`).toContain('alt screen');
});

test('mouse selection across a page boundary, then the copy key: the lines as shown; then a key goes live, to the shell', async ({ page }) => {
  const { f, t0 } = await prompt(page);
  const m = await middle(f);
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -120);
  await expect(view(f)).toBeVisible();
  // The first page is the newest max(100, 3 rows) lines, the screen's rows among them.
  const open = mine(await hostLog('history'), t0).find((l) => l.op === 1);
  const rows = await f.evaluate(() => document.querySelectorAll('.xterm-rows > div').length);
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
  await expect(view(f)).toBeHidden();
  await expect.poll(() => typedSince(t0)).toBe('z');
  await page.keyboard.press('Enter');
  await expect.poll(() => typedSince(t0)).toBe('z\r');
});

test('Live goes back, and says when output came meanwhile, while the view stays where it was', async ({ page }) => {
  const { f, t0 } = await prompt(page);
  await page.keyboard.type('redraw\r');
  await expect(f.locator('.xterm-rows')).toContainText('pick alpha-beta gamma');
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
  await expect(f.locator('.xterm-rows')).toContainText('pick SECRET-XY gamma');
  expect(JSON.stringify(await typedSince(t0)).includes('redraw')).toBe(true);
});

test('a program that tracks the mouse keeps the wheel: its reports, no view', async ({ page }) => {
  const { f } = await prompt(page);
  await page.keyboard.type('mouse\r');
  await expect(f.locator('.xterm-rows')).toContainText('mouse on');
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
