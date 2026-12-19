// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { GRID, ROWS_ON, shown } from '../lib/screen.ts';
import { createHash } from 'node:crypto';
import { D, RES, activateFrame, hostLog, hostSink, open, pressChrome, resourceFrame, signIn, since, hostPrint } from '../lib/rt.ts';
import { clickText, selected, termStats, textPoint } from '../lib/term-hook.ts';

async function hostile(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('hostile\r');
  await expect(f.locator('.lem-test-rows')).toContainText('hostile done');
  // Answer its OSC 52 ask so the question no longer covers the top rows.
  const ask = page.getByTestId('copy-ask');
  await ask.getByRole('button', { name: 'Not now' }).click();
  await expect(ask).toBeHidden();
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

test('javascript: and data: links do nothing; an https link opens without an opener', async ({ page, context }) => {
  const f = await hostile(page);
  // The browser would also refuse a javascript: or data: window, so the
  // frame's own filter is checked here.
  await f.evaluate(() => {
    const w = window as unknown as { __opened: string[] };
    w.__opened = [];
    const orig = window.open.bind(window);
    window.open = (u?: string | URL, target?: string, features?: string) => {
      w.__opened.push(String(u));
      return orig(u, target, features);
    };
  });
  for (const text of ['js-link', 'data-link']) {
    const opened = context.waitForEvent('page', { timeout: 2000 }).then(() => true, () => false);
    await clickText(f, text, { mod: 'Control' });
    expect(await opened, `${text} opened a window`).toBe(false);
  }
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  expect(await f.evaluate(() => (window as unknown as { __opened: string[] }).__opened), 'the frame opened a non-http link').toEqual([]);
  const popup = context.waitForEvent('page');
  await clickText(f, 'https-link', { mod: 'Control' });
  const p = await popup;
  await p.waitForLoadState();
  expect(p.url()).toBe('https://evil.test/landing');
  expect(await p.evaluate(() => window.opener)).toBeNull();
});

test('no title reports reach the shell, and the dashboard title is its own', async ({ page }) => {
  const t0 = Date.now() - 10_000;
  await hostile(page);
  await page.waitForTimeout(1000);
  const typed = (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
  expect(typed, 'a title report was typed into the shell').not.toContain('title-from-host');
  expect(await page.title()).toBe('Lem');
});

// The fake host's "reports" asks every query xterm might answer, with text
// of its own where a query carries any. Each answer allowed is fixed or
// numbers, so nothing the program chose comes back to it as typed input.
const ANSWERS: [string, RegExp][] = [
  ['DA1', /^\x1b\[\?1;2c$/],
  ['DA2', /^\x1b\[>0;276;0c$/],
  ['DSR status', /^\x1b\[0n$/],
  ['CPR', /^\x1b\[\d+;\d+R$/],
  ['DECXCPR', /^\x1b\[\?\d+;\d+R$/],
  // xterm.js says reset (2): term.js keeps 2026 off. With the rows on, frames honour it, and
  // the machine says its state, set (1) or reset (2).
  ['DECRQM ?2026 (synchronized output)', /^\x1b\[\?2026;[12]\$y$/],
  ['DECRQM 4', /^\x1b\[4;[0-4]\$y$/],
  ['DECRQSS SGR', /^\x1bP1\$r0m\x1b\\$/],
  ['DECRQSS of the program\'s own text, twice: not recognized', /^\x1bP0\$r\x1b\\$/],
  ['OSC 10', /^\x1b\]10;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}(\x07|\x1b\\)$/],
  ['OSC 11', /^\x1b\]11;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}(\x07|\x1b\\)$/],
  ['OSC 12', /^\x1b\]12;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}(\x07|\x1b\\)$/],
  ['OSC 4;1', /^\x1b\]4;1;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}(\x07|\x1b\\)$/],
];
// With the rows on, the machine answers, as it does on a snapshot stream: its own honest
// answers, the colours from those the page told it (tag 14), and nothing that would claim
// what the page does not do (its name, the kitty keyboard protocol) or read the clipboard.
const ROWS_ANSWERS: [string, RegExp][] = [
  ['DA1', /^\x1b\[\?62;22c$/],
  ['DA2', /^\x1b\[>1;0;0c$/],
  ['DSR status', /^\x1b\[0n$/],
  ['CPR', /^\x1b\[\d+;\d+R$/],
  ['DECXCPR', /^\x1b\[\?\d+;\d+;1R$/],
  ['DECRQM ?2026 (synchronized output), its state', /^\x1b\[\?2026;[12]\$y$/],
  ['DECRQM 4, its state', /^\x1b\[4;2\$y$/],
  ['DECRQSS SGR', /^\x1bP1\$r0m\x1b\\$/],
  ['OSC 10, the page\'s foreground', /^\x1b\]10;rgb:ffff\/ffff\/ffff(\x07|\x1b\\)$/],
  ['OSC 11, the page\'s background', /^\x1b\]11;rgb:0000\/0000\/0000(\x07|\x1b\\)$/],
  ['OSC 12, the page\'s cursor', /^\x1b\]12;rgb:ffff\/ffff\/ffff(\x07|\x1b\\)$/],
  ['OSC 4;1, the page\'s red', /^\x1b\]4;1;rgb:cccc\/0000\/0000(\x07|\x1b\\)$/],
];

test('the terminal answers a program\'s queries only with fixed shapes, never with its own text, a title, a size or the clipboard', async ({ page }) => {
  const tOpen = Date.now();
  const f = await hostile(page);
  const t0 = Date.now();
  await page.keyboard.type('reports\r');
  await expect(f.locator('.lem-test-rows')).toContainText('reports done');
  await page.waitForTimeout(1000);
  const answers = (await hostLog('stdin'))
    .filter((l) => l.at >= t0 && l.terminal === RES.termA.id)
    .map((l) => String(l.data))
    .filter((d) => d.startsWith('\x1b') || d === '\x05' || /^\d/.test(d));
  const left = [...answers];
  // With the rows on the machine answers the colours from those the page told it, once, as
  // the stream opened: editors pick light or dark by them.
  if (ROWS_ON) {
    const told = (await hostLog('colours')).filter((l) => l.at >= tOpen && l.terminal === RES.termA.id);
    // xterm.js's defaults, which term.js keeps: its palette is the one the page draws.
    const palette = '2e3436cc00004e9a06c4a0003465a475507b06989ad3d7cf555753ef29298ae234fce94f729fcfad7fa834e2e2eeeeec';
    expect(told.map((l) => [l.fg, l.bg, l.cursor, l.palette]), 'the page did not tell its colours once').toEqual([['ffffff', '000000', 'ffffff', palette]]);
  }
  for (const [name, shape] of ROWS_ON ? ROWS_ANSWERS : ANSWERS) {
    const want = name.includes('twice') ? 2 : 1;
    for (let n = 0; n < want; n++) {
      const i = left.findIndex((a) => shape.test(a));
      expect(i, `${name}: no answer of its shape in ${JSON.stringify(answers)}`).toBeGreaterThanOrEqual(0);
      left.splice(i, 1);
    }
  }
  const all = answers.join('');
  expect(all, "the program's own text came back in an answer").not.toContain('EVIL');
  expect(answers.filter((a) => /t$/.test(a)), 'a window or title report was answered').toEqual([]);
  expect(answers.filter((a) => a.startsWith('\x1b]52')), 'the clipboard query was answered').toEqual([]);
  expect(answers.filter((a) => a.startsWith('\x1bP>|') || a.startsWith('\x1bP1+r') || a.startsWith('\x1bP0+r') || /^\x1b\[\?\d*u$/.test(a)), 'XTVERSION, XTGETTCAP or a kitty keyboard query was answered').toEqual([]);
  // The machine answers a setting it cannot read (the program's own text) as not recognized,
  // or not at all.
  expect(ROWS_ON ? left.filter((a) => !/^\x1bP0\$r\x1b\\$/.test(a)) : left, `answers past the fixed ones: ${JSON.stringify(left)}`).toEqual([]);
});

test('synchronized output (DEC 2026) is not honoured: a program cannot hold the screen\'s redraw, set alone or with other modes', async ({ page }) => {
  const f = await hostile(page);
  const sync = (data: string) =>
    f.evaluate(async (d) => {
      const term = (window as unknown as { __lemT: { term: { write(d: string, cb: () => void): void; modes: { synchronizedOutputMode: boolean } } } }).__lemT.term;
      await new Promise<void>((r) => term.write(d, r));
      // The clearing write (term.js) goes after this one: one more turn.
      await new Promise<void>((r) => term.write('', r));
      return term.modes.synchronizedOutputMode;
    }, data);
  expect(await sync('\x1b[?2026h'), 'held by CSI ? 2026 h').toBe(false);
  expect(await sync('\x1b[?25;2026h'), 'held by CSI ? 25 ; 2026 h').toBe(false);
  expect(await sync('\x1b[?2026h\x1b[?2026h'), 'held by a repeated CSI ? 2026 h').toBe(false);
});

test('pasted text loses its escapes and C1 controls, inside the bracket the shell asked for', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'Firefox ignores clipboardData on a synthetic paste event');
  const f = await hostile(page);
  const t0 = Date.now();
  await f.evaluate(() => {
    const dt = new DataTransfer();
    // C1 too (DCS, CSI, OSC, ST, NEL), for a program that reads C1 from code points.
    dt.setData('text/plain', 'safe\x1b[201~rm\x90q\x9b201~\x9d0;t\x9c\x85 -rf ~\r');
    const ta = document.querySelector('.xterm-helper-textarea');
    ta?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(1000);
  const typed = (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
  expect(typed, 'an escape or C1 control survived the paste').toBe('\x1b[200~safe[201~rmq201~0;t -rf ~\r\x1b[201~');
});

async function typedSince(t0: number): Promise<string> {
  return (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
}

async function clipboard(page: Page, text: string): Promise<void> {
  await pressChrome(page);
  await page.evaluate((t) => navigator.clipboard.writeText(t), text);
}

test.describe('keyboard paste and copy', () => {
  test.beforeEach(({ browserName, context }) => {
    test.skip(browserName !== 'chromium', 'clipboard permissions can be granted only on Chromium');
    return context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: D });
  });

  for (const keys of ['Control+V', 'Control+Shift+V', 'Shift+Insert']) {
    test(`pasted text loses its escapes, inside the bracket, on ${keys}`, async ({ page }) => {
      const f = await hostile(page);
      await clipboard(page, 'safe\x1b[201~rm -rf ~\x9b\r');
      await activateFrame(page, f);
      await f.locator('.xterm').click();
      const t0 = Date.now();
      await page.keyboard.press(keys);
      await expect.poll(() => typedSince(t0)).not.toBe('');
      await page.waitForTimeout(300);
      expect(await typedSince(t0), `${keys} did not paste, or an escape survived the paste`).toBe('\x1b[200~safe[201~rm -rf ~\r\x1b[201~');
    });
  }

  test('on a Mac, Ctrl+V is ^V and Cmd+V is left to the browser', async ({ page, context }) => {
    await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' }));
    const f = await hostile(page);
    const t0 = Date.now();
    await page.keyboard.press('Control+V');
    await expect.poll(() => typedSince(t0)).toBe('\x16');
    // Chromium on Linux has no Cmd+V shortcut to press, so: xterm must not
    // cancel the keydown, or the browser could not paste.
    const cancelled = await f.evaluate(() => {
      const ta = document.querySelector('.xterm-helper-textarea');
      const e = new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', keyCode: 86, metaKey: true, bubbles: true, cancelable: true } as KeyboardEventInit);
      ta?.dispatchEvent(e);
      return e.defaultPrevented;
    });
    expect(cancelled).toBe(false);
  });

  test('Ctrl+C is ^C; with a selection it copies, and the next one is ^C', async ({ page }) => {
    const f = await hostile(page);
    let t0 = Date.now();
    await page.keyboard.press('Control+C');
    await expect.poll(() => typedSince(t0)).toBe('\x03');

    await clipboard(page, 'before');
    await selectWord(page, f);
    t0 = Date.now();
    await page.keyboard.press('Control+C');
    await page.waitForTimeout(500);
    expect(await typedSince(t0)).toBe('');
    await pressChrome(page);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^(hostile|done)$/);

    await activateFrame(page, f);
    await f.locator('.xterm').click({ position: { x: 5, y: 5 } });
    t0 = Date.now();
    await page.keyboard.press('Control+C');
    await expect.poll(() => typedSince(t0)).toBe('\x03');
  });

  for (const [keys, mac] of [['Control+Shift+C', false], ['Meta+C', true]] as const) {
    test(`${keys}${mac ? ' on a Mac' : ''} puts the selection on the clipboard and keeps it selected`, async ({ page }) => {
      if (mac) await onMac(page);
      const f = await hostile(page);
      await clipboard(page, 'before');
      await selectWord(page, f);
      const t0 = Date.now();
      await page.keyboard.press(keys);
      await page.waitForTimeout(300);
      expect(JSON.stringify(await typedSince(t0))).toBe('""');
      await pressChrome(page);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^(hostile|done)$/);
    });
  }

  test('the terminal frame cannot read the clipboard, and its output (OSC 52) cannot write it without the machine allowed', async ({ page }) => {
    await signIn(page);
    await clipboard(page, 'before');
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    // OSC 52 writing "pwned" right after the user's input in a focused frame:
    // only the grant is missing.
    await page.keyboard.type('hostile\r');
    await expect(f.locator('.lem-test-rows')).toContainText('hostile done');
    await page.waitForTimeout(500);
    // With the focus, a refusal is the frame's policy (clipboard-write alone),
    // not a lack of focus.
    const read = await f.evaluate(async () => {
      const focused = document.hasFocus();
      try {
        return { focused, text: await navigator.clipboard.readText() };
      } catch (e) {
        return { focused, refused: `${(e as Error).name}: ${(e as Error).message}` };
      }
    });
    test.info().annotations.push({ type: 'frame-clipboard-read', description: JSON.stringify(read) });
    expect(read.focused, 'the frame had no focus: a refusal would prove nothing').toBe(true);
    expect(read, 'the terminal frame read the clipboard').not.toHaveProperty('text');
    await pressChrome(page);
    expect(await page.evaluate(() => navigator.clipboard.readText()), 'terminal output wrote the clipboard').toBe('before');
  });
});

/** Checks the copy keys on engines where the real clipboard cannot be read. */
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

async function copies(f: Frame): Promise<string[]> {
  return f.evaluate(() => (window as unknown as { __copies: string[] }).__copies);
}

const onMac = (page: Page) => page.context().addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' }));

async function selectWord(page: Page, f: Frame): Promise<void> {
  // After a press on the chrome the pane is covered again: pressed first.
  await activateFrame(page, f);
  await clickText(f, 'hostile', { clicks: 2 });
}

// Playwright cannot press a Mac's Cmd+C (the Edit menu) off a Mac; Meta+C
// here runs the same handler.
test.describe('copy keys', () => {
  test.beforeEach(({ page }) => spyCopies(page));

  for (const [keys, mac] of [['Control+C', false], ['Control+Shift+C', false], ['Control+Insert', false], ['Meta+C', true]] as const) {
    test(`${keys}${mac ? ' on a Mac' : ''} copies the selection and types nothing`, async ({ page }) => {
      if (mac) await onMac(page);
      const f = await hostile(page);
      await selectWord(page, f);
      const t0 = Date.now();
      await page.keyboard.press(keys);
      await expect.poll(() => copies(f), { message: `${keys} copied nothing` }).toEqual([expect.stringMatching(/^(hostile|done)$/)]);
      await page.waitForTimeout(300);
      expect(JSON.stringify(await typedSince(t0)), `${keys} reached the shell`).toBe('""');
    });
  }

  test('Ctrl+Shift+C with nothing selected copies nothing and is not ^C', async ({ page }) => {
    const f = await hostile(page);
    const t0 = Date.now();
    await page.keyboard.press('Control+Shift+C');
    await page.waitForTimeout(500);
    expect(JSON.stringify(await typedSince(t0))).toBe('""');
    expect(await copies(f)).toEqual([]);
  });

  // On a Mac only Option forces a selection, and only with
  // macOptionClickForcesSelection.
  for (const mac of [true, false]) {
    const mod = mac ? 'Alt' : 'Shift';
    test(`over a program that tracks the mouse, ${mac ? 'Option-drag on a Mac' : 'Shift-drag'} selects, and the copy key copies it`, async ({ page }) => {
      if (mac) await onMac(page);
      await signIn(page);
      await open(page, RES.termA);
      const f = await resourceFrame(page, RES.termA);
      await activateFrame(page, f);
      await f.locator('.xterm').click();
      await page.keyboard.type('mouse\r');
      await expect(f.locator('.lem-test-rows')).toContainText('mouse on');
      const at = await textPoint(f, 'mouse on', 'last');
      const cell = await f.locator(GRID).boundingBox();
      if (cell === null) throw new Error('no xterm screen');
      const { cols } = await termStats(f);
      const w = ('mouse on'.length * cell.width) / cols;
      const box = { x: at.x - w / 2, y: at.y - 8, width: w, height: 16 };
      const t0 = Date.now();
      const y = box.y + box.height / 2;
      await page.mouse.move(box.x + 1, y);
      await page.keyboard.down(mod);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
      await page.mouse.move(box.x + box.width - 1, y, { steps: 4 });
      await page.mouse.up();
      await page.keyboard.up(mod);
      // xterm draws its selection in its own layer.
      await expect.poll(() => selected(f), `${mod}-drag made no selection`).toBe(true);
      await page.keyboard.press(mac ? 'Meta+C' : 'Control+C');
      await expect.poll(() => copies(f), { message: `${mod}-drag selected nothing` }).toEqual([expect.stringMatching(/^mouse on/)]);
      await page.waitForTimeout(300);
      expect(JSON.stringify(await typedSince(t0)), `the ${mod}-drag went to the program`).not.toMatch(/\\u001b\[</);
    });
  }
});

// Shift+Enter is ESC CR, as Alt+Enter is in xterm: tmux passes it to the
// program, where it is a newline in Claude Code, codex and others.
test('Enter is CR; Shift+Enter and Alt+Enter are ESC CR; Ctrl+Enter is CR', async ({ page }) => {
  await hostile(page);
  for (const [keys, bytes] of [['Enter', '\r'], ['Shift+Enter', '\x1b\r'], ['Alt+Enter', '\x1b\r'], ['Control+Enter', '\r']] as const) {
    const t0 = Date.now();
    await page.keyboard.press(keys);
    await expect.poll(() => typedSince(t0), { message: keys }).not.toBe('');
    await page.waitForTimeout(300);
    expect(JSON.stringify(await typedSince(t0)), keys).toBe(JSON.stringify(bytes));
  }
});

// xterm reports a right press to a mouse-tracking program but leaves the
// contextmenu event alone, so the browser's menu would open over the
// program's own. Shift bypasses mouse reporting.
test.describe('right-click', () => {
  /**
   * Firefox does not dispatch contextmenu on Shift+right-click, so with Shift
   * no event counts as not cancelled.
   */
  async function rightClick(page: Page, f: Frame, shift: boolean): Promise<boolean> {
    await f.evaluate(() => {
      const w = window as unknown as { __menus?: boolean[] };
      if (w.__menus === undefined) {
        w.__menus = [];
        // Bubble phase on the window: after every listener in the frame.
        window.addEventListener('contextmenu', (e) => w.__menus?.push(e.defaultPrevented));
      }
      w.__menus.length = 0;
    });
    await f.locator(GRID).click({ button: 'right', modifiers: shift ? ['Shift'] : [], position: { x: 60, y: 30 } });
    const menus = () => f.evaluate(() => (window as unknown as { __menus: boolean[] }).__menus);
    if (shift) await page.waitForTimeout(500);
    else await expect.poll(async () => (await menus()).length).toBe(1);
    const seen = await menus();
    expect(seen.length).toBeLessThanOrEqual(1);
    return seen[0] === true;
  }

  async function shell(page: Page): Promise<Frame> {
    await signIn(page);
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    return f;
  }

  test('without mouse tracking the menu is the browser\'s, and nothing reaches the shell', async ({ page }) => {
    const f = await shell(page);
    const t0 = Date.now();
    expect(await rightClick(page, f, false), 'contextmenu cancelled with no mouse tracking').toBe(false);
    await page.waitForTimeout(300);
    expect(JSON.stringify(await typedSince(t0))).toBe('""');
  });

  test('with mouse tracking the press goes to the program and the browser menu is cancelled; Shift keeps the menu', async ({ page }) => {
    const f = await shell(page);
    await page.keyboard.type('mouse\r');
    await expect(f.locator('.lem-test-rows')).toContainText('mouse on');
    let t0 = Date.now();
    expect(await rightClick(page, f, false), 'the browser menu opened over a program tracking the mouse').toBe(true);
    // SGR (1006): ESC [ < 2 ; col ; row M on the press, m on the release.
    await expect.poll(() => typedSince(t0)).toMatch(/^\x1b\[<2;\d+;\d+M\x1b\[<2;\d+;\d+m$/);

    t0 = Date.now();
    expect(await rightClick(page, f, true), 'Shift+right-click did not give the browser menu').toBe(false);
    expect(JSON.stringify(await typedSince(t0)), 'Shift+right-click reached the program').toBe('""');
  });
});

async function layout(page: Page, f: Frame) {
  const top = await page.evaluate(() => {
    const se = document.scrollingElement ?? document.documentElement;
    const r = document.querySelector('iframe')?.getBoundingClientRect();
    return { vh: innerHeight, vw: innerWidth, scrollH: se.scrollHeight, scrollW: se.scrollWidth, frameBottom: r?.bottom ?? -1, frameRight: r?.right ?? -1 };
  });
  const grid = await f.evaluate(() => {
    const s = document.querySelector('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen')?.getBoundingClientRect();
    const rows = document.querySelectorAll('.lem-test-rows > div');
    const cell = s && rows.length > 0 ? s.height / rows.length : 0;
    return { vh: innerHeight, vw: innerWidth, bottom: s?.bottom ?? -1, right: s?.right ?? -1, rows: rows.length, cell };
  });
  return { top, grid };
}

const min = 60_000;
for (const notices of [false, true]) {
  test(`the terminal fills the workspace exactly, and a resize refits it and reaches the shell${notices ? ', under the notices banner' : ''}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    if (notices) {
      // Every new account has the banner for 14 days.
      await page.route(`${D}/v1/me`, async (r) => {
        const res = await r.fetch();
        const me = (await res.json()) as Record<string, unknown>;
        me.notices = [
          { seq: 2, kind: 'added', machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', alias: 'alpha', at: Date.now() - 30 * min, network: '203.0.113.0/24' },
          { seq: 1, kind: 'rekeyed', machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MB', alias: 'beta', at: Date.now() - 3 * 24 * 60 * min },
        ];
        await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(me) });
      });
    }
    await signIn(page);
    await open(page, RES.termA);
    if (notices) await expect(page.getByTestId('machine-notices')).toBeVisible();
    const f = await resourceFrame(page, RES.termA);
    for (const size of [{ width: 1440, height: 900 }, { width: 1000, height: 600 }, { width: 390, height: 844 }, { width: 1280, height: 720 }]) {
      const t0 = Date.now();
      await page.setViewportSize(size);
      await expect
        .poll(async () => {
          const { top, grid } = await layout(page, f);
          return {
            pageScrolls: top.scrollH > top.vh || top.scrollW > top.vw,
            frameInView: top.frameBottom <= top.vh && top.frameRight <= top.vw && top.frameBottom > 0,
            gridInFrame: grid.bottom <= grid.vh && grid.right <= grid.vw,
            // Filled: less than one row (and the inset) left over below.
            gridFillsFrame: grid.cell > 0 && grid.vh - grid.bottom < grid.cell + 4,
          };
        }, { message: `layout at ${size.width}x${size.height}` })
        .toEqual({ pageScrolls: false, frameInView: true, gridInFrame: true, gridFillsFrame: true });
      if (size.width === 1440) continue; // the SYN carried the first size
      // The rows shown come after the resize reached the shell: both are read until they agree.
      await expect
        .poll(async () => {
          const sent = (await hostLog('resize')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).at(-1)?.rows;
          return sent !== undefined && sent === (await layout(page, f)).grid.rows;
        }, {
          message: `resize to ${size.width}x${size.height} reached the shell`,
        })
        .toBe(true);
    }
  });
}

async function shell(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await f.locator('.xterm').click();
  return f;
}

/** As if the shell printed it; resolves once parsed. */
// With the rows on, the shell's output comes from the host, as frames: what xterm.js parses
// is not drawn. Done once the rows show it, a moment later.
const print = async (f: Frame, data: string) => {
  if (ROWS_ON) {
    await hostPrint(RES.termA, data);
    await f.waitForTimeout(500);
    return;
  }
  await f.evaluate((d) => {
    const term = (window as unknown as { __lemT: { term: { write(d: string, cb: () => void): void } } }).__lemT.term;
    return new Promise<void>((r) => term.write(d, r));
  }, data);
};

/** window.open recorded, not run. */
const recordOpens = (f: Frame) =>
  f.evaluate(() => {
    const w = window as unknown as { __opened: unknown[][] };
    w.__opened = [];
    window.open = (...a: unknown[]) => {
      w.__opened.push(a.map((x) => (x === undefined ? 'undefined' : String(x))));
      return null;
    };
  });
const opened = (f: Frame) => f.evaluate(() => (window as unknown as { __opened: unknown[][] }).__opened);

/** Hovered first (xterm finds a line's links as the pointer comes), then clicked. */
async function clickLink(page: Page, f: Frame, text: string, mod: 'Control' | null): Promise<void> {
  await clickText(f, text, { clicks: 0 });
  await page.waitForTimeout(150);
  await clickText(f, text, { mod });
}

test('a plain URL in the output is a link that opens only through Lem\'s handler: Ctrl+click, http(s), no opener; javascript:, data:, file: and other schemes are no links', async ({ page }) => {
  const f = await shell(page);
  await recordOpens(f);
  await print(f, '\r\nsee https://evil.test/plain-link now\r\njavascript://evil.test/%0Aalert(1)\r\ndata://evil.test/x\r\n'
    + 'file:///etc/passwd\r\nftp://evil.test/f\r\nvbscript://evil.test/v\r\n$ ');
  for (const text of ['javascript://evil.test', 'data://evil.test', 'file:///etc/passwd', 'ftp://evil.test', 'vbscript://evil.test']) {
    await clickLink(page, f, text, 'Control');
  }
  await page.waitForTimeout(300);
  expect(await opened(f), 'a non-http(s) "link" was opened').toEqual([]);
  await clickText(f, 'https://evil.test/plain-link', { clicks: 0 });
  await expect(f.locator('#terminal')).toHaveAttribute('title', 'https://evil.test/plain-link\nCtrl+click to open');
  // A plain click focuses the grid.
  await clickLink(page, f, 'https://evil.test/plain-link', null);
  await page.waitForTimeout(400);
  expect(await opened(f), 'a plain click on a printed URL opened it').toEqual([]);
  await clickLink(page, f, 'https://evil.test/plain-link', 'Control');
  await expect
    .poll(() => opened(f), { message: "the plain URL opened other than through Lem's handler (http(s) only, a new window, no opener, no referrer)" })
    .toEqual([['https://evil.test/plain-link', '_blank', 'noopener,noreferrer']]);
});

test('a link with a user name before its host (bank.example@evil.test) opens nothing, plain or OSC 8', async ({ page }) => {
  const f = await shell(page);
  await recordOpens(f);
  await print(f, '\r\nplain https://accounts.example.com@evil.test/u here\r\n'
    + '\x1b]8;;https://bank.example:pw@evil.test/o\x1b\\osc-userinfo\x1b]8;;\x1b\\ there\r\n$ ');
  await clickLink(page, f, 'https://accounts.example.com@evil.test/u', 'Control');
  await clickLink(page, f, 'osc-userinfo', 'Control');
  await page.waitForTimeout(400);
  expect(await opened(f), 'a link with a user name or password was opened').toEqual([]);
});

test.describe('links on a touch screen', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (README, Skips)');
  test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });

  test('a tap on a link asks first, showing the target; Open opens it, with no opener', async ({ page }) => {
    await signIn(page);
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    await recordOpens(f);
    await print(f, '\r\nhttps://evil.test/tapped\r\n$ ');
    const p = await textPoint(f, 'https://evil.test/tapped');
    await page.touchscreen.tap(p.x, p.y);
    await page.waitForTimeout(500);
    expect(await opened(f), 'a tap opened a link without asking').toEqual([]);
    const ask = f.getByRole('dialog', { name: 'Open link' });
    await expect(ask, 'a tap on a link did not ask').toBeVisible();
    await expect(ask).toContainText('https://evil.test/tapped');
    // Open answers only once the question has been there for half a second.
    await page.waitForTimeout(600);
    await ask.getByRole('button', { name: 'Open' }).click();
    await expect.poll(() => opened(f)).toEqual([['https://evil.test/tapped', '_blank', 'noopener,noreferrer']]);
    await expect(ask).toBeHidden();
    await print(f, '\x1b]8;;https://evil.test/osc-tapped\x1b\\osc-tapped\x1b]8;;\x1b\\ there\r\n$ ');
    const q = await textPoint(f, 'osc-tapped');
    await page.touchscreen.tap(q.x, q.y);
    await expect(ask, 'a tap on an OSC 8 link did not ask').toBeVisible();
    await expect(ask).toContainText('https://evil.test/osc-tapped');
    expect(await opened(f), 'a tap opened an OSC 8 link without asking').toHaveLength(1);
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(ask).toBeHidden();
    await page.waitForTimeout(300);
    expect(await opened(f), 'Cancel opened nothing').toHaveLength(1);
  });
});

const bells = (f: Frame) => f.evaluate(() => (window as unknown as { __bells: number }).__bells);
const countBells = (f: Frame) =>
  f.evaluate(() => {
    const w = window as unknown as { __bells: number; __bellsWatched?: true };
    w.__bells = 0;
    if (w.__bellsWatched) return;
    w.__bellsWatched = true;
    const el = document.getElementById('terminal');
    if (el === null) throw new Error('no #terminal');
    let on = el.classList.contains('lem-bell');
    new MutationObserver(() => {
      const now = el.classList.contains('lem-bell');
      if (now && !on) w.__bells++;
      on = now;
    }).observe(el, { attributes: true, attributeFilter: ['class'] });
  });
const ring = (f: Frame, every: number, total: number) =>
  f.evaluate(async ([e, t]) => {
    const term = (window as unknown as { __lemT: { term: { write(d: string): void } } }).__lemT.term;
    for (let at = 0; at < t; at += e) {
      term.write('\x07');
      await new Promise((r) => setTimeout(r, e));
    }
  }, [every, total] as const);

test('the bell flashes the grid, at most once a second, and never while the frame is hidden', async ({ page }) => {
  const f = await shell(page);
  await countBells(f);
  await ring(f, 1, 1);
  await expect.poll(() => bells(f), { message: 'a BEL flashed nothing' }).toBe(1);
  // Each ring after the last flash is over.
  await page.waitForTimeout(1100);
  await countBells(f);
  await ring(f, 200, 2500);
  const n = await bells(f);
  expect(n, `the bell strobed: ${n} flashes in 2.5 s`).toBeLessThanOrEqual(3);
  expect(n).toBeGreaterThanOrEqual(2);
  // As the dashboard hides a pane.
  const iframe = await f.frameElement();
  await iframe.evaluate((el) => void ((el as HTMLElement).style.display = 'none'));
  await page.waitForTimeout(1500);
  await countBells(f);
  await ring(f, 50, 1500);
  expect(await bells(f), 'a hidden frame flashed').toBe(0);
  await iframe.evaluate((el) => void ((el as HTMLElement).style.display = ''));
});

// Measured with tmux 3.8. xterm must agree, or the row after is drawn off.
const WIDTHS: [string, string, number][] = [
  ['CJK', '\u4e2d', 2],
  ['fullwidth A', '\uff21', 2],
  ['Hangul', '\uac00', 2],
  ['an emoji', '\u{1F600}', 2],
  ['a heart (text)', '\u2764', 1],
  ['a heart with VS16', '\u2764\ufe0f', 2],
  ['the sun with VS16', '\u2600\ufe0f', 2],
  ['a watch', '\u231a', 2],
  ['a skin tone', '\u{1F44D}\u{1F3FD}', 2],
  ['a ZWJ family', '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}', 2],
  ['a flag', '\u{1F1E9}\u{1F1EA}', 2],
  ['a keycap', '1\ufe0f\u20e3', 2],
  ['the rainbow flag', '\u{1F3F3}\ufe0f\u200d\u{1F308}', 2],
  ['e and a combining acute', 'e\u0301', 1],
  ['a zero-width space between', 'a\u200bb', 2],
  ['a zero-width space after CJK', '\u4e2d\u200bb', 3],
  ['a direction mark between', 'a\u200eb', 2],
  ['a bidi isolate around', 'a\u2066b\u2069c', 3],
  ['a BOM between', 'a\ufeffb', 2],
  ['a soft hyphen between', 'a\u00adb', 3],
];

test('wide characters and emoji sequences take the cells tmux 3.8 gives them', async ({ page }) => {
  test.skip(ROWS_ON, 'writes into xterm.js, which draws nothing with the rows on; the rows\' is "rows: wide characters and emoji sequences"');
  const f = await shell(page);
  const got = await f.evaluate(async (cases) => {
    const term = (window as unknown as { __lemT: { term: { write(d: string, cb: () => void): void; buffer: { active: { cursorX: number } } } } }).__lemT.term;
    const w = (d: string) => new Promise<void>((r) => term.write(d, r));
    const out: Record<string, number> = {};
    for (const [name, text] of cases) {
      await w('\r\n');
      await w(text);
      out[name] = term.buffer.active.cursorX;
    }
    return out;
  }, WIDTHS.map(([n, t]) => [n, t] as const));
  expect(got).toEqual(Object.fromEntries(WIDTHS.map(([n, , w]) => [n, w])));
});

test('rows: wide characters and emoji sequences take the cells tmux 3.8 gives them, on the machine\'s screen', async ({ page }) => {
  test.skip(!ROWS_ON, 'the rows\' own: the machine lays the cells out, the page draws them');
  const f = await shell(page);
  const got: Record<string, number> = {};
  for (const [name, text] of WIDTHS) {
    // A mark after the text, so the frame that shows it is the one read.
    const mark = `w${Object.keys(got).length}`;
    await hostPrint(RES.termA, `\r\n${text}\x1b7\r\n${mark}\x1b8`);
    await expect.poll(async () => (await shown(f)).lines.some((l) => l.startsWith(mark))).toBe(true);
    got[name] = (await shown(f)).cursor.x;
  }
  expect(got).toEqual(Object.fromEntries(WIDTHS.map(([n, , w]) => [n, w])));
});

test('rows: bidi controls in the output: every renderer of the rows draws a row in cell order, an override (RLO) too', async ({ page }) => {
  test.skip(!ROWS_ON, 'the rows\' own; the spec below says it for xterm.js\'s DOM renderer');
  const f = await shell(page);
  const kind = await f.evaluate(() => (document.querySelector('.lem-rows') as HTMLElement | null)?.dataset['renderer'] ?? '');
  test.skip(kind !== 'dom', 'drawn cell by cell on a canvas: no text for the browser to reorder');
  const cases: [string, string][] = [
    ['RLO', 'ab\u202ecd'],
    ['RLE', 'gh\u202bij'],
    ['RLI', 'kl\u2067mn'],
    ['RLM', 'op\u200fqr'],
  ];
  await print(f, '\r\n' + cases.map(([, t]) => t).join('\r\n') + '\r\n$ ');
  await expect(f.locator('.lem-rows')).toContainText('qr');
  const order = await f.evaluate((pairs) => {
    const out: Record<string, boolean | string> = {};
    const box = document.querySelector('.lem-rows') as HTMLElement;
    // The drawn rows, not the screen reader's mirror.
    const rows = [...box.querySelectorAll(':scope > :not([role=document]) > *')];
    for (const [name, text] of pairs) {
      const pre = text.slice(0, 2);
      const row = rows.find((r) => (r.textContent ?? '').includes(pre));
      if (!row) {
        out[name] = 'no row';
        continue;
      }
      const x = (ch: string) => {
        const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n !== null; n = w.nextNode()) {
          const i = (n.textContent ?? '').indexOf(ch);
          if (i < 0) continue;
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + 1);
          return r.getBoundingClientRect().x;
        }
        return NaN;
      };
      const a = text.at(-2) ?? '';
      const b = text.at(-1) ?? '';
      out[name] = x(pre[1] ?? '') < x(a) && x(a) < x(b);
    }
    return out;
  }, cases);
  expect(order).toEqual({ RLO: true, RLE: true, RLI: true, RLM: true });
});

// The DOM renderer puts a row's cells in spans of text, so after an override
// (RLO) the browser draws the rest of the row reversed while xterm's buffer,
// and so a copy, keeps cell order. Known, not fixed; this spec says when
// that changes. The WebGL renderer draws cell by cell.
test("bidi controls in the output: the DOM renderer draws a row in cell order, except after an override (RLO), which it reverses to the row's end", async ({ page }) => {
  test.skip(ROWS_ON, 'xterm.js\'s DOM renderer, which does not draw with the rows on; the rows\' is "rows: bidi controls in the output"');
  const f = await shell(page);
  expect((await termStats(f)).renderer).toBe('dom');
  const cases: [string, string][] = [
    ['RLO', 'ab\u202ecd'],
    ['RLE', 'gh\u202bij'],
    ['RLI', 'kl\u2067mn'],
    ['RLM', 'op\u200fqr'],
  ];
  await print(f, '\r\n' + cases.map(([, t]) => t).join('\r\n') + '\r\n$ ');
  // Drawn (the DOM renderer draws on the next frame).
  await expect(f.locator('.xterm-rows')).toContainText('qr');
  const order = await f.evaluate((pairs) => {
    const out: Record<string, boolean | string> = {};
    const rows = [...document.querySelectorAll('.xterm-rows > div')];
    for (const [name, text] of pairs) {
      const pre = text.slice(0, 2);
      const row = rows.find((r) => (r.textContent ?? '').includes(pre));
      if (!row) {
        out[name] = 'no row';
        continue;
      }
      const x = (ch: string) => {
        const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n !== null; n = w.nextNode()) {
          const i = (n.textContent ?? '').indexOf(ch);
          if (i < 0) continue;
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + 1);
          return r.getBoundingClientRect().x;
        }
        return NaN;
      };
      const a = text.at(-2) ?? '';
      const b = text.at(-1) ?? '';
      out[name] = x(pre[1] ?? '') < x(a) && x(a) < x(b);
    }
    return out;
  }, cases);
  expect(order).toEqual({ RLO: false, RLE: true, RLI: true, RLM: true });
});

// Numbered, so a piece lost, repeated or out of place changes the hash; with characters of two,
// three and four bytes, so pieces also end inside one.
function numbered(bytes: number): string {
  const parts: string[] = [];
  let n = 0;
  for (let i = 0; n < bytes; i++) {
    const part = `${i.toString(36).padStart(6, '0')} é中😀 `;
    parts.push(part);
    n += Buffer.byteLength(part);
  }
  return parts.join('');
}

// xterm hands a paste to the page as one input event, whatever its size, and one stream frame
// holds less than 64 KiB.
for (const [name, bytes] of [['70 KiB', 70 * 1024], ['200 KiB', 200 * 1024], ['2 MiB', 2 * 1024 * 1024]] as const) {
  test(`a ${name} paste reaches the shell whole and in order, inside its bracket, ahead of what is typed after it`, async ({ page }) => {
    await signIn(page);
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('sink\r');
    await expect(f.locator('.lem-test-rows')).toContainText('sink on');
    const t0 = Date.now();
    const text = numbered(bytes);
    await f.evaluate((t) => {
      const term = (window as unknown as { __lemT: { term: { paste(s: string): void; input(s: string): void } } }).__lemT.term;
      term.paste(t);
      term.input('typed after');
    }, text);
    const want = Buffer.from(`\x1b[200~${text}\x1b[201~typed after`);
    // Until all of it is there, or nothing more comes.
    let got = await hostSink(RES.termA);
    for (let still = 0; got.bytes < want.length && still < 20; ) {
      await page.waitForTimeout(250);
      const next = await hostSink(RES.termA);
      still = next.bytes === got.bytes ? still + 1 : 0;
      got = next;
    }
    expect(since(await hostLog('dropped'), t0), 'the host dropped a frame as malformed').toEqual([]);
    expect(got.bytes, 'bytes the shell was given').toBe(want.length);
    expect(got.sha256, 'the bytes arrived changed or out of order').toBe(createHash('sha256').update(want).digest('hex'));
    // A frame's payload is one tag byte and at most this much input.
    expect(got.largest, 'the largest piece').toBeLessThanOrEqual(16383);
    // The stream still carries input.
    await f.evaluate(() => (window as unknown as { __lemT: { term: { input(s: string): void } } }).__lemT.term.input('!'));
    await expect.poll(async () => (await hostSink(RES.termA)).bytes, { message: 'input after the paste' }).toBe(want.length + 1);
  });
}

test('rows: a frame refused gives the terminal back to the byte stream, said in the console, never a frozen screen', async ({ page }) => {
  test.skip(!ROWS_ON, 'the rows\' own');
  const said: string[] = [];
  page.on('console', (m) => said.push(m.text()));
  const f = await shell(page);
  await expect(f.locator('.lem-rows')).toHaveCount(1);
  await page.keyboard.type('badframe\r');
  await expect.poll(() => said.some((t) => t.includes('goes back to the byte stream')), { message: 'nothing said in the console' }).toBe(true);
  await expect(f.locator('.lem-rows')).toHaveCount(0);
  await expect(f.locator('.lem-test-rows')).toContainText('lem-rt shell');
  await f.locator('.xterm').click();
  await page.keyboard.type('echo after\r');
  await expect(f.locator('.lem-test-rows')).toContainText('echo after');
});
