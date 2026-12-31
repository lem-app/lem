// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// How touch is driven, and what synthetic touches cannot show: lib/touch.ts.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { ROWS_ON } from '../lib/screen.ts';
import { D, RES, activateFrame, hostLog, hostPrint, open, pressChrome, resourceFrame, setHooks, signIn, type HostLine } from '../lib/rt.ts';
import { Finger, cellOf, grid } from '../lib/touch.ts';
import { selected } from '../lib/term-hook.ts';

const PHONE = { width: 390, height: 844 };

test.use({
  viewport: PHONE,
  hasTouch: true,
  deviceScaleFactor: 3,
  // Firefox has no isMobile; hasTouch alone gives it touch events.
  isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
});

const termA = (l: HostLine[], t0: number) => l.filter((x) => x.at >= t0 && x.terminal === RES.termA.id);

/** From the SYN or a later resize, whichever came last. */
async function hostSize(t0: number): Promise<{ cols: number; rows: number }> {
  const syn = (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === RES.termA.id && l.type === 'terminal');
  const all = [...syn, ...termA(await hostLog('resize'), t0)].sort((a, b) => a.at - b.at);
  const last = all.at(-1);
  return { cols: Number(last?.cols ?? 0), rows: Number(last?.rows ?? 0) };
}

async function typedSince(t0: number): Promise<string> {
  return termA(await hostLog('stdin'), t0).map((l) => String(l.data)).join('');
}

async function phoneShell(page: Page, browserName: string): Promise<{ f: Frame; finger: Finger; t0: number }> {
  const t0 = Date.now();
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  const finger = await Finger.on(page, f, browserName);
  return { f, finger, t0 };
}

async function run(page: Page, f: Frame, cmd: string, expectText: string): Promise<void> {
  await activateFrame(page, f, { tap: true });
  await f.locator('.xterm').tap();
  await page.keyboard.type(`${cmd}\r`);
  await expect(f.locator('.lem-test-rows')).toContainText(expectText);
}

test('a phone gets 80 columns at a legible size, 14 px once it is wide enough; a tap focuses the terminal', async ({ page, browserName }) => {
  const { f, t0 } = await phoneShell(page, browserName);
  const g = await grid(f);
  const size = await hostSize(t0);
  expect(size.cols, `columns at ${PHONE.width} px (font ${g.font} px)`).toBeGreaterThanOrEqual(80);
  // About 380 px fits 80 columns at 7.5 to 8 px: a font at the 7 px floor
  // means a stale measurement.
  expect(g.font).toBeGreaterThan(7);
  expect(g.font).toBeLessThan(14);
  expect(size.cols, 'a font smaller than it needs to be').toBeLessThan(92);
  expect(await page.evaluate(() => visualViewport?.scale ?? 1)).toBe(1);

  await activateFrame(page, f, { tap: true });
  await f.locator('.xterm').tap();
  await expect.poll(() => f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true)).toBe(true);

  // A tablet: a phone in landscape gets the sidebar beside the pane, so its
  // terminal is no wider.
  const t1 = Date.now();
  await page.setViewportSize({ width: 1600, height: 1000 });
  await expect.poll(async () => (await grid(f)).font).toBe(14);
  await expect.poll(async () => (await hostSize(t1)).cols).toBeGreaterThanOrEqual(80);
  await page.setViewportSize(PHONE);
  await expect.poll(async () => (await grid(f)).font).toBe(g.font);
  // A keyboard opening changes only the height, so the font stays.
  await page.setViewportSize({ width: PHONE.width, height: 500 });
  await page.waitForTimeout(500);
  expect((await grid(f)).font).toBe(g.font);
  await page.setViewportSize(PHONE);
});

test('a pinch sizes the font live, refits on release, and the size comes back after a reload', async ({ page, browserName }) => {
  const { f, finger, t0 } = await phoneShell(page, browserName);
  const before = await grid(f);
  const cols0 = (await hostSize(t0)).cols;
  const c = { x: before.left + before.width / 2, y: before.top + before.height / 2 };
  const t1 = Date.now();
  await finger.pinch(c, 60, 120);
  const after = await grid(f);
  // Twice the spread, twice the size, on the half-pixel grid.
  expect(Math.abs(after.font - before.font * 2)).toBeLessThanOrEqual(0.5);
  await expect.poll(async () => (await hostSize(t1)).cols, { message: 'the refit reached the shell' }).toBeLessThan(cols0 * 0.6);
  expect(await page.evaluate(() => visualViewport?.scale ?? 1), 'the page zoomed').toBe(1);
  expect(JSON.stringify(await typedSince(t1)), 'the pinch typed something').toBe('""');

  await page.reload();
  await open(page, RES.termA);
  const g = await resourceFrame(page, RES.termA);
  await expect.poll(async () => (await grid(g)).font).toBe(after.font);

  const back = await Finger.on(page, g, browserName);
  const gg = await grid(g);
  await back.pinch({ x: gg.left + gg.width / 2, y: gg.top + gg.height / 2 }, 160, 40);
  await expect.poll(async () => (await grid(g)).font).toBe(Math.max(6, Math.round(after.font / 4 * 2) / 2));
  await g.evaluate(() => localStorage.removeItem('lem.term.font.v1'));
});

test('a drag over a program that tracks the mouse sends it wheel reports at the cell under the finger, one per row', async ({ page, browserName }) => {
  const { f, finger, t0 } = await phoneShell(page, browserName);
  await run(page, f, 'mouse', 'mouse on');
  const g = await grid(f);
  const { cols, rows } = await hostSize(t0);
  expect(rows).toBe(g.rows);
  const cw = g.width / cols;
  const ch = g.height / rows;
  // Column 10, from the middle of row 5 down 5.5 rows: 5 steps, wheel up
  // (the finger brings older lines into view), SGR as the program asked.
  const x = g.left + 9.5 * cw;
  const y0 = g.top + 4.5 * ch;
  let t = Date.now();
  await finger.drag({ x, y: y0 }, { x, y: y0 + 5.5 * ch });
  await expect.poll(async () => (await typedSince(t)).match(/\x1b\[</g)?.length ?? 0).toBe(5);
  await page.waitForTimeout(300);
  let reports = [...(await typedSince(t)).matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)];
  expect(reports.length, JSON.stringify(await typedSince(t))).toBe(5);
  let last = 0;
  for (const [, b, col, row, kind] of reports) {
    expect([b, col, kind]).toEqual(['64', '10', 'M']);
      expect(Number(row)).toBeGreaterThanOrEqual(Math.max(5, last));
    expect(Number(row)).toBeLessThanOrEqual(10);
    last = Number(row);
  }
  expect(last).toBeGreaterThanOrEqual(9);

  t = Date.now();
  const x2 = g.left + 29.5 * cw;
  await finger.drag({ x: x2, y: g.top + 15.5 * ch }, { x: x2, y: g.top + 12 * ch });
  await expect.poll(async () => (await typedSince(t)).match(/\x1b\[</g)?.length ?? 0).toBe(3);
  reports = [...(await typedSince(t)).matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)];
  expect(reports.map((r) => [r[1], r[2], r[4]])).toEqual([['65', '30', 'M'], ['65', '30', 'M'], ['65', '30', 'M']]);

  // A flick coasts on, so more reports than rows travelled.
  t = Date.now();
  const span = await touchSpan(f);
  await finger.flick({ x, y: g.top + 4.5 * ch }, { x, y: g.top + 12.5 * ch });
  expect(Math.abs((await span()) - 64), 'the flick\'s events carry their own times, 64 ms from touch to lift').toBeLessThan(2);
  const wheels = async () => (await typedSince(t)).match(/\x1b\[<64;/g)?.length ?? 0;
  await expect.poll(wheels, { message: 'no momentum after a flick' }).toBeGreaterThan(8);
  // Wait for the glide to end (nothing new in 300 ms) before the next drag.
  await expect.poll(async () => {
    const a = await wheels();
    await page.waitForTimeout(300);
    return (await wheels()) - a;
  }).toBe(0);

  t = Date.now();
  await finger.drag({ x: g.left + 5 * cw, y: g.top + 6.5 * ch }, { x: g.left + 40 * cw, y: g.top + 7 * ch });
  await page.waitForTimeout(500);
  expect(JSON.stringify(await typedSince(t)), 'a sideways drag reached the program').toBe('""');
});

test('a drag at a shell prompt in the normal screen scrolls xterm\'s scrollback, and types nothing', async ({ page, browserName }) => {
  test.skip(ROWS_ON, 'a drag at a shell scrolls xterm.js\'s own scrollback; with the rows it opens the history ("a drag at a shell prompt opens the history view")');
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'lines', 'line-200');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  const t = Date.now();
  await finger.drag({ x, y: g.top + 2.5 * ch }, { x, y: g.top + 2.5 * ch + 15.5 * ch }, { steps: 20 });
  await expect(f.locator('.lem-test-rows')).not.toContainText('line-200');
  await expect(f.locator('.lem-test-rows')).toContainText(`line-${200 - g.rows - 10}`);
  await finger.drag({ x, y: g.top + 20.5 * ch }, { x, y: g.top + 2.5 * ch }, { steps: 20 });
  await expect(f.locator('.lem-test-rows')).toContainText('line-200');
  expect(JSON.stringify(await typedSince(t)), 'scrolling typed into the shell').toBe('""');
  expect(termA(await hostLog('scroll'), t), 'the normal screen is xterm\'s, not the engine\'s').toEqual([]);
});

// A touch's events go to the node it started on, and xterm replaces a row's
// text on every redraw: from a node out of the document they reach no
// ancestor, so the frame listens on that node too.
test('a drag that starts on text, which the first redraw replaces, scrolls all the way', async ({ page, browserName }) => {
  test.skip(ROWS_ON, 'xterm.js\'s own scrollback, as above; the rows\' is "rows: a drag that starts on text the next output draws anew"');
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'lines', 'line-200');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const third = await f.evaluate(() => document.querySelectorAll('.lem-test-rows > div')[2]?.textContent?.trim() ?? '');
  expect(third).toMatch(/^line-\d+$/);
  const from = await cellOf(f, third, 2);
  const t = Date.now();
  await finger.drag(from, { x: from.x, y: from.y + 15.5 * ch }, { steps: 20 });
  await expect(f.locator('.lem-test-rows'), 'the drag stopped at the first redraw').toContainText(`line-${200 - g.rows - 10}`);
  expect(JSON.stringify(await typedSince(t)), 'scrolling typed into the shell').toBe('""');
});

// The rows' own: a drag that starts on a row's text, which output then draws anew under the
// finger, still opens the history and carries it the whole way.
test('rows: a drag that starts on text the next output draws anew opens the history and goes the whole way', async ({ page, browserName }) => {
  test.skip(!ROWS_ON, 'the rows\' own; with xterm.js the spec above says it');
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'lines', 'line-200');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const from = await cellOf(f, 'line-190', 2);
  const to = { x: from.x, y: Math.min(from.y + 8 * ch, g.top + g.height - ch) };
  await watchView(f);
  const t = Date.now();
  await finger.fire('start', [from]);
  // Output that moves every row, as the drag begins: the node under the finger is drawn anew.
  // Not waited for: a finger held still that long is a long press, which selects.
  await hostPrint(RES.termA, 'redrawn-under-the-finger\r\n$ ');
  for (let i = 1; i <= 12; i++) {
    await finger.fire('move', [{ x: from.x, y: from.y + ((to.y - from.y) * i) / 12 }]);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(250);
  await finger.fire('end', [to]);
  await expect(f.locator('.lem-history')).toBeVisible();
  await expect(f.locator('.lem-test-rows')).toContainText('redrawn-under-the-finger');
  // The line held went down with the finger, and one row up with the output if it came before
  // the view opened.
  const y = await viewLineY(f, 'line-190');
  expect(y, 'the line the finger held is not in the view').not.toBeNull();
  expect(Math.abs(Number(y) - (to.y - ch / 2)), 'the drag stopped at the redraw (px)').toBeLessThan(1.1 * ch);
  expect(JSON.stringify(await typedSince(t)), 'the drag typed into the shell').toBe('""');
});

test('a drag over a full-screen program in tmux\'s pane (no history: the engine answers alt) asks the engine to scroll (tag 5); typing first returns to the live screen', async ({ page, browserName }) => {
  test.skip(ROWS_ON, 'tag 5 asks tmux to scroll its pane, by the engine\'s version; an engine that sends frames scrolls a full-screen program by cursor keys ("rows: a drag over a full-screen program") and has the history view at a prompt');
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'alt', 'alt screen');
  await run(page, f, 'fullscreen', 'full screen');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  let t = Date.now();
  await finger.drag({ x, y: g.top + 3.5 * ch }, { x, y: g.top + 3.5 * ch + 6.5 * ch });
  const lines = async () => termA(await hostLog('scroll'), t).map((l) => Number(l.lines));
  await expect.poll(async () => (await lines()).reduce((a, b) => a + b, 0)).toBe(6);
  expect((await lines()).every((n) => n > 0)).toBe(true);
  // One scroll in flight at a time, the rest summed: never more messages than rows.
  expect((await lines()).length).toBeLessThanOrEqual(6);
  expect(JSON.stringify(await typedSince(t)), 'the drag sent cursor keys or a report').toBe('""');

  for (const pause of [0, 1200]) {
    // wait-ok: a person reads before dragging back; the frame takes the engine's last alt as good for a second
    await page.waitForTimeout(pause);
    t = Date.now();
    await finger.drag({ x, y: g.top + 10.5 * ch }, { x, y: g.top + 8 * ch });
    await expect.poll(async () => (await lines()).reduce((a, b) => a + b, 0), { message: `a drag back, ${pause} ms later` }).toBe(-2);
    expect((await lines()).every((n) => n < 0)).toBe(true);
  }

  // A scroll of 0 (tmux leaves copy mode) must come before the key.
  t = Date.now();
  await page.keyboard.type('x');
  await expect.poll(() => typedSince(t)).toBe('x');
  const zero = termA(await hostLog('scroll'), t);
  const key = termA(await hostLog('stdin'), t);
  expect(zero.map((l) => l.lines)).toEqual([0]);
  expect(zero.length === 1 && key.length > 0 && Number(zero[0]?.at) <= Number(key[0]?.at), 'the scroll of 0 came after the key').toBe(true);
  t = Date.now();
  await page.keyboard.type('y');
  await expect.poll(() => typedSince(t)).toBe('y');
  expect(termA(await hostLog('scroll'), t)).toEqual([]);
});

async function spyCopies(page: Page): Promise<void> {
  await page.context().addInitScript(() => {
    const w = window as unknown as { __copies: string[] };
    w.__copies = [];
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      w.__copies.push(data);
      set.call(this, type, data);
    };
    const clip = navigator.clipboard as Clipboard | undefined;
    if (clip !== undefined) {
      const write = clip.writeText.bind(clip);
      clip.writeText = (t: string) => {
        w.__copies.push(t);
        return write(t);
      };
    }
  });
}

const copies = (f: Frame) => f.evaluate(() => (window as unknown as { __copies: string[] }).__copies);

test.describe('touch selection', { tag: '@security' }, () => {
  test.beforeEach(async ({ page, browserName, context }) => {
    await spyCopies(page);
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: D });
  });

  test('a long press selects the word, moving on extends it, and Copy copies it; nothing types, nothing copies before the tap', async ({ page, browserName }) => {
    const { f, finger } = await phoneShell(page, browserName);
    await run(page, f, 'pick alpha-beta gamma', 'pick alpha-beta gamma');
    const t = Date.now();
    const word = await cellOf(f, 'alpha-beta', 3);
    await finger.fire('start', [word]);
    await page.waitForTimeout(700);
    await finger.fire('end', [word]);
    const bar = f.locator('.lem-selbar');
    await expect(bar).toBeVisible();
    await expect(f.locator('.lem-handle').first()).toBeVisible();
    await expect.poll(() => selected(f), 'no selection drawn').toBe(true);
    expect(await copies(f), 'a long press copied without the Copy tap').toEqual([]);
    await bar.getByRole('button', { name: 'Copy' }).click();
    await expect(f.locator('.lem-note')).toHaveText('Copied');
    await expect.poll(() => copies(f)).toEqual(['alpha-beta']);
    await expect(bar).toBeHidden();
    if (browserName === 'chromium') {
      await pressChrome(page);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('alpha-beta');
      // The keys left the pane for the chrome; a touch reaches it again only
      // after a tap on the focus guard's cover.
      await activateFrame(page, f, { tap: true });
    }

    const from = await cellOf(f, 'pick alpha', 1);
    const to = await cellOf(f, 'gamma', 4);
    await finger.fire('start', [from]);
    await page.waitForTimeout(700);
    for (let i = 1; i <= 6; i++) {
      await finger.fire('move', [{ x: from.x + ((to.x - from.x) * i) / 6, y: from.y }]);
      await page.waitForTimeout(16);
    }
    await finger.fire('end', [to]);
    await bar.getByRole('button', { name: 'Copy' }).click();
    await expect.poll(async () => (await copies(f)).at(-1)).toBe('pick alpha-beta gamma');
    await page.waitForTimeout(300);
    expect(JSON.stringify(await typedSince(t)), 'selecting or copying typed into the shell').toBe('""');
  });

  test('Copy after the program drew other text into the selected cells copies nothing, and says so', async ({ page, browserName }) => {
    const { f, finger } = await phoneShell(page, browserName);
    await run(page, f, 'redraw', 'pick alpha-beta gamma');
    const word = await cellOf(f, 'alpha-beta', 3);
    await finger.fire('start', [word]);
    await page.waitForTimeout(700);
    await finger.fire('end', [word]);
    const bar = f.locator('.lem-selbar');
    await expect(bar).toBeVisible();
    await expect(f.locator('.lem-test-rows')).toContainText('pick SECRET-XY gamma');
    await bar.getByRole('button', { name: 'Copy' }).click();
    await page.waitForTimeout(300);
    expect(await copies(f), 'Copy wrote text the user did not select').toEqual([]);
    await expect(f.locator('.lem-note')).toHaveText('The text there changed: select it again');
    await expect(bar).toBeHidden();
  });

  test('a tap while a selection shows clears it and types nothing; a long press over a program tracking the mouse still selects', async ({ page, browserName }) => {
    const { f, finger } = await phoneShell(page, browserName);
    await run(page, f, 'mouse', 'mouse on');
    const t = Date.now();
    const at = await cellOf(f, 'mouse on', 1);
    await finger.fire('start', [at]);
    await page.waitForTimeout(700);
    await finger.fire('end', [at]);
    await expect(f.locator('.lem-selbar')).toBeVisible();
    const elsewhere = await cellOf(f, '$');
    await finger.fire('start', [{ x: elsewhere.x + 40, y: elsewhere.y }]);
    await finger.fire('end', [{ x: elsewhere.x + 40, y: elsewhere.y }]);
    await expect(f.locator('.lem-selbar')).toBeHidden();
    await expect(f.locator('.lem-handle').first()).toBeHidden();
    await page.waitForTimeout(300);
    expect(JSON.stringify(await typedSince(t)), 'the long press or the tap reached the program').toBe('""');
    expect(await copies(f)).toEqual([]);
  });
});

// An engine that says so in its SYN reply gets touch scroll whatever its
// version reads; otherwise the dashboard goes by version, and only an engine
// known to be older gets the note.
for (const c of [
  { name: 'v0.1.3, which drops tag 5: no scroll, and the note', res: RES.termB, version: 'lem-0.1.3', scrolls: false },
  { name: 'the released v0.1.4, which takes tag 5 without saying so: it scrolls', res: RES.termB, version: 'lem-0.1.4', scrolls: true },
  { name: 'a version that cannot tell (lem-dev): it scrolls', res: RES.termB, version: 'lem-dev', scrolls: true },
  { name: 'none known yet: it scrolls', res: RES.termB, version: null, scrolls: true },
  { name: 'an engine that says so in its SYN reply, whatever its version reads: it scrolls', res: RES.termA, version: 'lem-0.1.3', scrolls: true, fullscreen: true },
]) {
  test(`touch scroll at a tmux prompt, ${c.name}`, async ({ page, browserName }) => {
    test.skip(ROWS_ON, 'tag 5 asks tmux to scroll its pane, by the engine\'s version; an engine that sends frames scrolls a full-screen program by cursor keys ("rows: a drag over a full-screen program") and has the history view at a prompt');
    await signIn(page);
    if (c.version !== null) {
      await setHooks(page, [`engine:${c.res.machine}:${c.version}`]);
      await page.reload();   // the machine list read again, with the version
    }
    await open(page, c.res);
    const f = await resourceFrame(page, c.res);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    const finger = await Finger.on(page, f, browserName);
    await activateFrame(page, f, { tap: true });
    await f.locator('.xterm').tap();
    await page.keyboard.type('alt\r');
    await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
    if (c.fullscreen === true) {
      // alpha has the history view too; tag 5 is for a full-screen program.
      await page.keyboard.type('fullscreen\r');
      await expect(f.locator('.lem-test-rows')).toContainText('full screen');
    }
    const g = await grid(f);
    const ch = g.height / g.rows;
    const x = g.left + g.width / 2;
    const t = Date.now();
    await finger.drag({ x, y: g.top + 3.5 * ch }, { x, y: g.top + 12.75 * ch });
    const mine = (ls: HostLine[]) => ls.filter((l) => l.at >= t && l.terminal === c.res.id);
    if (c.scrolls) {
      await expect.poll(async () => mine(await hostLog('scroll')).reduce((a, l) => a + Number(l.lines), 0)).toBe(9);
      await expect(f.locator('.lem-note')).toBeHidden();
    } else {
      await expect(f.locator('.lem-note')).toContainText('needs Lem Engine v0.1.4 or newer: run the Lem installer again');
      await page.waitForTimeout(300);
      expect(mine(await hostLog('scroll'))).toEqual([]);
    }
    expect(JSON.stringify(mine(await hostLog('stdin')).map((l) => l.data).join('')), 'the drag typed something').toBe('""');
  });
}

// One scroll in flight; the next goes when the engine's output answers, with
// what came meanwhile summed.
test('a 20-row drag in tmux\'s screen over a full-screen program: the first scroll leaves once the engine says alt, the rest summed one round trip apart, 20 lines in all', async ({ page, browserName }) => {
  test.skip(ROWS_ON, 'tag 5 asks tmux to scroll its pane, by the engine\'s version; an engine that sends frames scrolls a full-screen program by cursor keys ("rows: a drag over a full-screen program") and has the history view at a prompt');
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'alt', 'alt screen');
  await run(page, f, 'fullscreen', 'full screen');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  const t = Date.now();
  await finger.drag({ x, y: g.top + 3.5 * ch }, { x, y: g.top + 3.5 * ch + 20.5 * ch }, { steps: 20 });
  const sent = async () => termA(await hostLog('scroll'), t);
  await expect.poll(async () => (await sent()).reduce((a, l) => a + Number(l.lines), 0)).toBe(20);
  const s = await sent();
  test.info().annotations.push({ type: 'scroll-messages', description: JSON.stringify({ browserName, messages: s.length, firstAfterMs: Number(s[0]?.at) - t, lines: s.map((l) => l.lines) }) });
  expect(s.length).toBeLessThanOrEqual(20);
  expect(s.every((l) => Number(l.lines) > 0)).toBe(true);
});

// Each scroll is a tmux call on the engine. Touches every 2 ms are dispatched
// in the frame itself, faster than Playwright can send them one by one.
test('a fast drag against an engine that answers at once: at most one scroll an animation frame', async ({ page, browserName }) => {
  test.skip(ROWS_ON, 'tag 5 asks tmux to scroll its pane, by the engine\'s version; an engine that sends frames scrolls a full-screen program by cursor keys ("rows: a drag over a full-screen program") and has the history view at a prompt');
  const { f } = await phoneShell(page, browserName);
  await run(page, f, 'alt', 'alt screen');
  await run(page, f, 'fullscreen', 'full screen');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  const rows = Math.min(30, g.rows - 6);
  const fps = await f.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const t0 = performance.now();
        let n = 0;
        const tick = () => (++n === 30 ? resolve((30 * 1000) / (performance.now() - t0)) : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
  );
  const t = Date.now();
  await f.evaluate(
    async ({ x, y0, ch, rows }) => {
      const target = document.elementFromPoint(x, y0) ?? document.body;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const fire = (type: string, y: number | null) => {
        const touch = (yy: number) => new Touch({ identifier: 1, target, clientX: x, clientY: yy });
        let e: Event;
        try {
          const list = y === null ? [] : [touch(y)];
          e = new TouchEvent(type, { touches: list, targetTouches: list, changedTouches: [touch(y ?? y0)], bubbles: true, cancelable: true });
        } catch {
          // WebKit in Playwright has no Touch constructor: the lists as plain objects.
          const plain = y === null ? [] : [{ identifier: 1, target, clientX: x, clientY: y }];
          e = new Event(type, { bubbles: true, cancelable: true });
          for (const [k, v] of Object.entries({ touches: plain, targetTouches: plain, changedTouches: plain }))
            Object.defineProperty(e, k, { value: v });
        }
        target.dispatchEvent(e);
      };
      fire('touchstart', y0);
      for (let i = 1; i <= rows; i++) {
        fire('touchmove', y0 + (i + 0.25) * ch);
        await sleep(2);
      }
      await sleep(250);
      fire('touchend', null);
    },
    { x, y0: g.top + 2.5 * ch, ch, rows },
  );
  const sent = async () => termA(await hostLog('scroll'), t);
  await expect.poll(async () => (await sent()).reduce((a, l) => a + Number(l.lines), 0)).toBe(rows);
  const s = await sent();
  const span = Number(s.at(-1)?.at) - Number(s[0]?.at);
  const perSecond = s.length > 1 ? ((s.length - 1) * 1000) / Math.max(span, 1) : 0;
  test.info().annotations.push({
    type: 'fast-drag',
    description: JSON.stringify({ browserName, rows, messages: s.length, spanMs: span, perSecond: Math.round(perSecond), fps: Math.round(fps) }),
  });
  // One a frame, with a frame's slack for timer jitter between the page and the host's clock.
  expect(s.length - 1, `${s.length} scrolls in ${span} ms at ${Math.round(fps)} frames a second`).toBeLessThanOrEqual(Math.ceil((span * fps) / 1000) + 1);
});

/** The returned reader gives the span of touch timeStamps from now on (-1: fewer than two). */
async function touchSpan(f: Frame): Promise<() => Promise<number>> {
  await f.evaluate(() => {
    const w = window as unknown as { __touchTimes: number[] };
    w.__touchTimes = [];
    for (const type of ['touchstart', 'touchmove', 'touchend']) document.addEventListener(type, (e) => w.__touchTimes.push(e.timeStamp), { capture: true });
  });
  return () =>
    f.evaluate(() => {
      const ts = (window as unknown as { __touchTimes: number[] }).__touchTimes;
      return ts.length < 2 ? -1 : Math.max(...ts) - Math.min(...ts);
    });
}

async function watchView(f: Frame): Promise<void> {
  await f.evaluate(() => {
    const w = window as unknown as { __hv: { touch: number; shown: number; frames: number } };
    w.__hv = { touch: 0, shown: 0, frames: 0 };
    document.addEventListener('touchstart', () => {
      if (w.__hv.touch === 0) w.__hv.touch = performance.now();
    }, { capture: true });
    const hv = document.querySelector('.lem-history') as HTMLElement;
    new MutationObserver(() => {
      if (!hv.hidden && w.__hv.shown === 0) w.__hv.shown = performance.now();
    }).observe(hv, { attributes: true, attributeFilter: ['hidden'] });
    const tick = () => {
      if (w.__hv.shown !== 0) return;
      if (w.__hv.touch !== 0) w.__hv.frames++;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

const viewLineY = (f: Frame, text: string) =>
  f.evaluate((t) => {
    const l = [...document.querySelectorAll('.lem-history .lem-hl')].reverse().find((e) => e.textContent === t);
    if (l === undefined) return null;
    const r = l.getBoundingClientRect();
    return r.top + r.height / 2;
  }, text);

// tmux keeps its shell on the alternate screen; with the rows on, the shell's history is the
// primary screen's own scrollback, and the shell prints into it.
const heldLine = async (page: Page, f: Frame) => {
  if (ROWS_ON) {
    await run(page, f, 'lines', 'line-200');
    return 'line-195';
  }
  await run(page, f, 'alt', 'alt screen');
  return 'alt screen';
};
// The history's opens: tmux's, or the rows' first ask, of one row, for where the history ends.
const opensOf = (l: HostLine[]) => (ROWS_ON ? l.filter((x) => x.frames === true && x.count === 1) : l.filter((x) => x.op === 1));

test('a drag at a shell prompt opens the history view with the text under the finger staying under it; no keys, no tag 5', async ({ page, browserName }) => {
  const { f, finger } = await phoneShell(page, browserName);
  const held = await heldLine(page, f);
  const g = await grid(f);
  const ch = g.height / g.rows;
  await watchView(f);
  const from = await cellOf(f, held, 2);
  const to = { x: from.x, y: Math.min(from.y + 6 * ch, g.top + g.height - ch) };
  const t = Date.now();
  await finger.drag(from, to);
  await expect(f.locator('.lem-history')).toBeVisible();
  await expect(f.locator('.lem-live')).toBeVisible();
  const y = await viewLineY(f, held);
  expect(y, 'the line the finger held is not in the view').not.toBeNull();
  expect(Math.abs(Number(y) - to.y), 'the text under the finger moved (px)').toBeLessThan(ch);
  const m = await f.evaluate(() => (window as unknown as { __hv: { touch: number; shown: number; frames: number } }).__hv);
  test.info().annotations.push({ type: 'history-first-paint', description: JSON.stringify({ browserName, msFromTouch: Math.round(m.shown - m.touch), frames: m.frames, dragMs: 12 * 16 }) });
  expect(termA(await hostLog('scroll'), t), 'tag 5 was sent').toEqual([]);
  expect(JSON.stringify(await typedSince(t)), 'the drag typed into the shell').toBe('""');
  expect(opensOf(termA(await hostLog('history'), t)).length).toBe(1);
  if (process.env.RT_SCREENS === '1' && browserName === 'chromium') await page.screenshot({ path: './results/screens/history-mobile.png' });

  // At the bottom, a pull up past it by 72 px goes live.
  await f.evaluate(() => {
    (document.querySelector('.lem-history') as HTMLElement).scrollTop = 0;
  });
  await finger.drag({ x: from.x, y: g.top + g.height - 2 * ch }, { x: from.x, y: g.top + g.height - 2 * ch - 120 }, { pauseMs: 50 });
  await expect(f.locator('.lem-history')).toBeHidden();
  await expect(f.locator('.lem-live')).toBeHidden();
  // tmux's view is closed on the machine; the rows' asks hold nothing there.
  if (!ROWS_ON) await expect.poll(async () => termA(await hostLog('history'), t).filter((l) => l.op === 3).length).toBe(1);
  expect(termA(await hostLog('scroll'), t), 'tag 5 was sent').toEqual([]);
});

test('a flick at a shell prompt coasts on in the history view, and typing goes live with the key', async ({ page, browserName }) => {
  const { f, finger } = await phoneShell(page, browserName);
  await heldLine(page, f);
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  const t = Date.now();
  const span = await touchSpan(f);
  await finger.flick({ x, y: g.top + 3 * ch }, { x, y: g.top + 9 * ch });
  expect(Math.abs((await span()) - 64), 'the flick\'s events carry their own times, 64 ms from touch to lift').toBeLessThan(2);
  await expect(f.locator('.lem-history')).toBeVisible();
  // Sign-free: how far its lines' bottom is below its own.
  const back = () => f.evaluate(() => {
    const hv = document.querySelector('.lem-history') as HTMLElement;
    return (hv.firstElementChild as HTMLElement).getBoundingClientRect().bottom - hv.getBoundingClientRect().bottom;
  });
  await expect.poll(back, { message: 'the flick did not coast past the finger' }).toBeGreaterThan(6 * ch * 1.5);
  await page.waitForTimeout(1500);
  const a = await back();
  await page.waitForTimeout(300);
  expect(Math.abs((await back()) - a), 'still moving 1.5 s after the flick').toBeLessThan(1);
  expect(termA(await hostLog('scroll'), t)).toEqual([]);
  // The rows' open is two asks (where the history ends, its newest page) before tmux's one.
  expect(termA(await hostLog('history'), t).length, 'history requests for one flick').toBeLessThanOrEqual(ROWS_ON ? 4 : 3);
  await page.keyboard.type('x');
  await expect(f.locator('.lem-history')).toBeHidden();
  await expect.poll(() => typedSince(t)).toBe('x');
});

test('screens: the terminal on a phone, at 14 px and at the default', async ({ page, browserName }) => {
  test.skip(process.env.RT_SCREENS !== '1' || browserName !== 'chromium', 'screenshots only: RT_SCREENS=1, Chromium');
  const { f } = await phoneShell(page, browserName);
  await run(page, f, 'ruler', 'ruler done');
  await page.screenshot({ path: './results/screens/mobile-terminal-default.png' });
  await f.evaluate(() => localStorage.setItem('lem.term.font.v1', '14'));
  await page.reload();
  await open(page, RES.termA);
  const g = await resourceFrame(page, RES.termA);
  await run(page, g, 'ruler', 'ruler done');
  await page.screenshot({ path: './results/screens/mobile-terminal-14px.png' });
  await g.evaluate(() => localStorage.removeItem('lem.term.font.v1'));
});

// With the rows on there is no tmux: these say once, for the rows, what a thumb does that the
// tag 5 specs above say for tmux's pane.
test('rows: a drag at a shell prompt opens the history view; nothing typed, no tag 5', async ({ page, browserName }) => {
  test.skip(!ROWS_ON, 'the rows\' own; with xterm.js the specs above say it');
  const { f, finger } = await phoneShell(page, browserName);
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  const t = Date.now();
  await finger.drag({ x, y: g.top + 3.5 * ch }, { x, y: g.top + 9.5 * ch });
  await expect(f.locator('.lem-history')).toBeVisible();
  expect(JSON.stringify(await typedSince(t)), 'the drag typed into the shell').toBe('""');
  expect(termA(await hostLog('scroll'), t), 'tag 5 was sent').toEqual([]);
});

test('rows: a drag over a full-screen program is a cursor key a row, up and down, and no tag 5', async ({ page, browserName }) => {
  test.skip(!ROWS_ON, 'the rows\' own; the tag 5 spec above says it for tmux\'s pane');
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'alt', 'alt screen');
  await run(page, f, 'fullscreen', 'full screen');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  let t = Date.now();
  await finger.drag({ x, y: g.top + 3.5 * ch }, { x, y: g.top + 3.5 * ch + 6.5 * ch });
  const keys = async (k: string) => ((await typedSince(t)).match(new RegExp(`\\x1b[[O]${k}`, 'g')) ?? []).length;
  await expect.poll(() => keys('A'), { message: 'a drag of 6.5 rows down' }).toBe(6);
  expect(await keys('B')).toBe(0);
  t = Date.now();
  await finger.drag({ x, y: g.top + 10.5 * ch }, { x, y: g.top + 8 * ch });
  await expect.poll(() => keys('B'), { message: 'a drag of 2.5 rows up' }).toBe(2);
  expect(await keys('A')).toBe(0);
  expect(termA(await hostLog('scroll'), t), 'tag 5 was sent').toEqual([]);
});

test('rows: a fast drag over a full-screen program goes to it as cursor keys, a few, never the history', async ({ page, browserName }) => {
  test.skip(!ROWS_ON, 'the rows\' own; with xterm.js the specs above say it');
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'alt', 'alt screen');
  await run(page, f, 'fullscreen', 'full screen');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  const rows = Math.min(20, g.rows - 6);
  const t = Date.now();
  await finger.drag({ x, y: g.top + 2.5 * ch }, { x, y: g.top + (2.5 + rows) * ch }, { steps: rows, stepMs: 2, pauseMs: 100 });
  await expect.poll(async () => ((await typedSince(t)).match(/\x1b[[O]A/g) ?? []).length, { message: 'no cursor keys reached the program' }).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  const keys = ((await typedSince(t)).match(/\x1b[[O][AB]/g) ?? []).length;
  expect(keys, 'more keys than rows dragged: the drag flooded the program').toBeLessThanOrEqual(rows);
  await expect(f.locator('.lem-history')).toBeHidden();
  expect(termA(await hostLog('scroll'), t), 'tag 5 was sent').toEqual([]);
});
