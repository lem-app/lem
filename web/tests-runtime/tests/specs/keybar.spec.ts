// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The keyboard is emulated as Android's Chrome shows one
// (interactive-widget=resizes-content): the viewport loses its height while
// the terminal has the focus. iOS shrinks only the visual viewport, which in
// the frame looks the same. No harness browser draws an on-screen keyboard,
// so what only a real device shows is checked by hand.

import { mkdirSync, writeFileSync } from 'node:fs';
import type { Frame, Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, fullScreen, go, hostLog, open, openButton, reconnect, resourceFrame, signIn, tab, workspace, type HostLine } from '../lib/rt.ts';
import { openAsViewer, type Viewer } from '../lib/viewer.ts';

const termA = (l: HostLine[], t0: number) => l.filter((x) => x.at >= t0 && x.terminal === RES.termA.id);
// A SYN line names its resource; the stream lines its terminal.
const synsOf = (l: HostLine[], t0: number) => l.filter((x) => x.at >= t0 && x.resource === RES.termA.id);
const typedSince = async (t0: number) => termA(await hostLog('stdin'), t0).map((l) => String(l.data)).join('');

interface Size {
  viewport: { width: number; height: number };
  kb: number;
}
// Safari's visible page on an 844-point iPhone and on an iPad Air, each less
// Safari's bars, with that device's keyboard.
const PHONE: Size = { viewport: { width: 390, height: 664 }, kb: 336 };
const TABLET: Size = { viewport: { width: 820, height: 1106 }, kb: 400 };

const toolbar = (f: Frame) => f.getByRole('toolbar', { name: 'Terminal keys' });
const key = (f: Frame, name: string) => toolbar(f).getByRole('button', { name, exact: true });

const focusIs = (f: Frame) =>
  f.evaluate(() => {
    const a = document.activeElement;
    return a?.classList.contains('xterm-helper-textarea') ? 'xterm' : a === document.body || a === null ? 'none' : a.tagName;
  });

/**
 * The open button is pressed by its click event, not a pointer: in the first
 * test of a fresh WebKit with isMobile, Playwright's actionability wait on
 * the machine page never settled.
 */
async function shell(page: Page): Promise<Frame> {
  await signIn(page);
  await go(page, `/machines/${RES.termA.machine}`);
  await openButton(page, RES.termA).dispatchEvent('click');
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f, { tap: true });
  await f.locator('.xterm').tap();
  expect(await focusIs(f)).toBe('xterm');
  return f;
}

/**
 * On a phone, out of full screen, with a frame focused, the dashboard's
 * chrome steps aside and the frame grows; callers measure after that layout.
 */
async function keyboardUp(page: Page, s: Size): Promise<void> {
  await page.setViewportSize({ width: s.viewport.width, height: s.viewport.height - s.kb });
  const ws = workspace(page);
  const typing = s.viewport.width < 768
    && (await ws.getAttribute('data-full')) === null
    && (await page.evaluate(() => document.activeElement?.tagName === 'IFRAME'));
  if (typing) {
    await expect(ws).toHaveAttribute('data-typing', 'true');
    // A loaded WebKit measures the grown panes' box late: still frames are not
    // yet the final ones until the focused frame reaches the box's foot.
    await expect
      .poll(() => page.evaluate(() => {
        const f = document.activeElement?.getBoundingClientRect();
        const p = document.querySelector('[data-testid="panes"]')?.getBoundingClientRect();
        return f !== undefined && p !== undefined && Math.abs(p.bottom - f.bottom) <= 2;
      }))
      .toBe(true);
  }
  // The tiling relays out as the phone bar steps aside: wait for still frames.
  const rects = () => page.evaluate(() => [...document.querySelectorAll('iframe')].map((f) => JSON.stringify(f.getBoundingClientRect())).join());
  await expect
    .poll(async () => {
      const seen: string[] = [];
      for (let i = 0; i < 3; i++) {
        if (i > 0) await page.waitForTimeout(150);
        seen.push(await rects());
      }
      return seen.every((x) => x === seen[0]);
    })
    .toBe(true);
  // While the tiling settles no frame takes the pointer: a press would land on
  // the dashboard and take the focus away.
  await expect(ws.getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
}
const keyboardDown = (page: Page, s: Size) => page.setViewportSize(s.viewport);

/** Typed on a fresh line: the shell's line holds whatever keys came before. */
async function command(page: Page, f: Frame, cmd: string, said: string): Promise<void> {
  await page.keyboard.press('Enter');
  await page.keyboard.type(`${cmd}\r`);
  await expect(f.locator('.lem-test-rows')).toContainText(said);
}

/** Exactly want reaches the host from t0 on, and nothing more after a while. */
async function sent(t0: number, want: string, what: string): Promise<void> {
  await expect.poll(() => typedSince(t0), { message: what }).toBe(want);
  await new Promise((r) => setTimeout(r, 400));
  expect(JSON.stringify(await typedSince(t0)), what).toBe(JSON.stringify(want));
}

const modState = (f: Frame, name: string) => key(f, name).getAttribute('data-state');

/** Real touches on Chromium (CDP), the mouse elsewhere; pointer events either way. */
async function hold(page: Page, browserName: string, loc: Locator, ms: number, move?: { dx: number }): Promise<void> {
  const b = await loc.boundingBox();
  if (b === null) throw new Error('the key has no box');
  const x = b.x + b.width / 2;
  const y = b.y + b.height / 2;
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
    if (move !== undefined) {
      for (let i = 1; i <= 8; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + (move.dx * i) / 8, y, id: 1 }] });
        await page.waitForTimeout(16);
      }
    }
    await page.waitForTimeout(ms);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
    return;
  }
  await page.mouse.move(x, y);
  await page.mouse.down();
  if (move !== undefined) await page.mouse.move(x + move.dx, y, { steps: 8 });
  await page.waitForTimeout(ms);
  await page.mouse.up();
}

const countOf = (s: string, part: string) => s.split(part).length - 1;

test.describe('key bar, touch', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (README, Skips)');
  test.use({
    viewport: PHONE.viewport,
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });

  test('shows only with the keyboard up: above it, the terminal refitted above the bar, the first screenful esc to →; gone with the keyboard', async ({ page }) => {
    const f = await shell(page);
    await expect(toolbar(f)).toBeHidden();   // focused, no keyboard yet
    const rowsBefore = await f.evaluate(() => document.querySelectorAll('.lem-test-rows > div').length);
    await keyboardUp(page, PHONE);
    await expect(toolbar(f)).toBeVisible();
    // The chrome steps aside in the same pass: the frame is shorter by less
    // than the keyboard took, and the bar shows all the same.
    await expect(workspace(page)).toHaveAttribute('data-typing', 'true');
    await expect(page.getByTestId('phone-bar')).toHaveCount(0);
    await expect(toolbar(f)).toBeVisible();
    await expect.poll(() => f.evaluate(() => {
      const s = document.querySelector('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen')?.getBoundingClientRect();
      const b = document.querySelector('.lem-keybar')?.getBoundingClientRect();
      return s !== undefined && b !== undefined && s.bottom <= b.top + 0.5;
    })).toBe(true);
    const g = await f.evaluate(() => {
      const r = (q: Element | null) => {
        const b = q?.getBoundingClientRect();
        return { left: b?.left ?? NaN, right: b?.right ?? NaN, top: b?.top ?? NaN, bottom: b?.bottom ?? NaN, height: b?.height ?? NaN };
      };
      const vv = window.visualViewport;
      return {
        bar: r(document.querySelector('.lem-keybar')),
        row: r(document.querySelector('.lem-keys')),
        screen: r(document.querySelector('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen')),
        term: r(document.getElementById('terminal')),
        vvBottom: vv ? vv.offsetTop + vv.height : innerHeight,
        width: innerWidth,
        keys: [...document.querySelectorAll('.lem-keybar .lem-key')].map((k) => ({ label: k.getAttribute('aria-label'), ...r(k) })),
      };
    });
    expect(Math.abs(g.bar.bottom - g.vvBottom), JSON.stringify(g.bar)).toBeLessThanOrEqual(1);
    expect(g.screen.bottom).toBeLessThanOrEqual(g.bar.top + 0.5);
    expect(g.term.bottom).toBeLessThanOrEqual(g.bar.top + 0.5);
    for (const k of g.keys) expect(k.height, k.label ?? '').toBeGreaterThanOrEqual(44);
    expect(g.width).toBeLessThanOrEqual(390);
    for (const label of ['Escape', 'Tab', 'Control', 'Alt', 'Left', 'Down', 'Up', 'Right']) {
      const k = g.keys.find((x) => x.label === label);
      if (k === undefined) throw new Error(`no ${label} key`);
      expect(k.left, label).toBeGreaterThanOrEqual(g.row.left);
      expect(k.right, label).toBeLessThanOrEqual(g.row.right);
    }
    const hideKey = g.keys.find((x) => x.label === 'Hide keyboard');
    expect(hideKey?.left ?? 0).toBeGreaterThanOrEqual(g.row.right - 0.5);
    expect(hideKey?.right ?? Infinity).toBeLessThanOrEqual(g.width + 0.5);
    // Wait for the grid to settle: the chrome stepping aside refits it once more.
    const rowsNow = () => f.evaluate(() => document.querySelectorAll('.lem-test-rows > div').length);
    await expect.poll(async () => (termA(await hostLog('resize'), 0).at(-1)?.rows ?? -1) === (await rowsNow())).toBe(true);
    const rowsUp = await rowsNow();
    expect(rowsUp).toBeLessThan(rowsBefore);
    const frameBox = await (await f.frameElement()).boundingBox();
    const vh = PHONE.viewport.height - PHONE.kb;
    expect((frameBox?.y ?? 0) + g.bar.bottom).toBeLessThanOrEqual(vh + 0.5);

    await keyboardDown(page, PHONE);
    await expect(toolbar(f)).toBeHidden();
    await expect(workspace(page)).not.toHaveAttribute('data-typing', /./);
    await expect(page.getByTestId('phone-bar')).toBeVisible();
    await expect.poll(() => f.evaluate(() => document.querySelectorAll('.lem-test-rows > div').length)).toBe(rowsBefore);
    // Without the focus a shorter frame alone is no keyboard.
    await f.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await keyboardUp(page, PHONE);
    await page.waitForTimeout(500);
    await expect(toolbar(f)).toBeHidden();
  });

  test('panes on a phone: typing, the phone bar steps aside (the pane header stays); a terminal chosen while the keyboard is up has the bar', async ({ page, browserName }) => {
    // CDP's capture: Playwright's screenshot took the frame's focus.
    const screens = process.env.RT_SCREENS === '1' && browserName === 'chromium';
    const shot = async (name: string) => {
      if (!screens) return;
      await page.waitForTimeout(600);
      const cdp = await page.context().newCDPSession(page);
      mkdirSync('./results/screens', { recursive: true });
      const { data } = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
      writeFileSync(`./results/screens/keybar-panes-${name}.png`, Buffer.from(data, 'base64'));
      await cdp.detach();
    };
    await page.setViewportSize({ width: 1280, height: 800 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await workspace(page).getByRole('button', { name: 'Split right' }).click();
    await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
    await open(page, RES.termB);
    await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
    await page.setViewportSize(PHONE.viewport);
    const bar = page.getByTestId('phone-bar');
    const chips = page.getByTestId('pane-chip');
    await expect(chips).toHaveCount(2);
    const panes = workspace(page).getByTestId('panes');
    const choose = async (i: number) => {
      // A chip takes no tap within the layout's settle.
      await expect(panes).not.toHaveAttribute('data-settling', 'true');
      await chips.nth(i).click();
      await expect(chips.nth(i)).toHaveAttribute('aria-pressed', 'true');
    };
    const fA = await resourceFrame(page, RES.termA);
    const fB = await resourceFrame(page, RES.termB);
    await choose(1);
    await expect(fB.locator('.lem-test-rows')).toContainText('$');
    await choose(0);
    await activateFrame(page, fA, { tap: true });
    await fA.locator('.xterm').tap();
    expect(await focusIs(fA)).toBe('xterm');
    await shot('1-keyboard-down');

    await keyboardUp(page, PHONE);
    await expect(toolbar(fA)).toBeVisible();
    await expect(bar).toHaveCount(0);
    await expect(workspace(page).getByTestId('pane-head')).toBeVisible();
    await expect.poll(() => fA.evaluate(() => {
      const s = document.querySelector('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen')?.getBoundingClientRect();
      const b = document.querySelector('.lem-keybar')?.getBoundingClientRect();
      return s !== undefined && b !== undefined && s.bottom <= b.top + 0.5 && b.bottom <= innerHeight + 0.5;
    })).toBe(true);
    await shot('2-typing');

    // Focusing the Workspace stands in for a field: the keyboard stays up as
    // the focus leaves the frame. Whether termB's frame sees its new size
    // before or after the focus is a race; the next step fixes the order.
    await workspace(page).focus();
    await expect(bar).toBeVisible();
    await expect(toolbar(fA)).toBeHidden();
    // Not choose(): with the keyboard up the chosen chip leaves with the bar
    // as its terminal takes the keys.
    await expect(panes).not.toHaveAttribute('data-settling', 'true');
    await chips.nth(1).click();
    await expect.poll(() => focusIs(fB)).toBe('xterm');
    await shot('3-chosen-keyboard-up');
    await expect(toolbar(fB)).toBeVisible();
    await expect(workspace(page)).toHaveAttribute('data-typing', 'true');
    await expect(bar).toHaveCount(0);
    // Size first, then focus: termB loses the keys with the keyboard still
    // up, then is tapped.
    await workspace(page).focus();
    await expect(bar).toBeVisible();
    await expect(toolbar(fB)).toBeHidden();
    await activateFrame(page, fB, { tap: true });
    await fB.locator('.xterm').tap();
    expect(await focusIs(fB)).toBe('xterm');
    await expect(toolbar(fB)).toBeVisible();
    await expect(bar).toHaveCount(0);

    await keyboardDown(page, PHONE);
    await expect(toolbar(fB)).toBeHidden();
    await expect(bar).toBeVisible();
    await expect(workspace(page)).not.toHaveAttribute('data-typing', /./);
  });

  test("panes on a phone, typing: the pane's More opens and stays open, and its items work", async ({ page }) => {
    await page.setViewportSize(PHONE.viewport);
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    const fA = await resourceFrame(page, RES.termA);
    await activateFrame(page, fA, { tap: true });
    await fA.locator('.xterm').tap();
    expect(await focusIs(fA)).toBe('xterm');
    await keyboardUp(page, PHONE);
    await expect(workspace(page)).toHaveAttribute('data-typing', 'true');
    await expect(page.getByTestId('phone-bar')).toHaveCount(0);
    // The menu takes the focus from the terminal: it stays open all the same.
    await workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true }).tap();
    const menu = page.getByRole('menu', { name: `More: ${RES.termA.label}` });
    await expect(menu).toBeVisible();
    await page.waitForTimeout(1000);
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Full screen', exact: true }).tap();
    await expect(workspace(page)).toHaveAttribute('data-full', /^(page|browser)$/);
  });

  test('esc, tab, the arrows and the page keys send xterm\'s keys, in normal and in application cursor mode; the focus stays in the terminal', async ({ page }) => {
    const f = await shell(page);
    await keyboardUp(page, PHONE);
    await expect(toolbar(f)).toBeVisible();
    let t = Date.now();
    for (const name of ['Escape', 'Tab', 'Left', 'Down', 'Up', 'Right']) await key(f, name).tap();
    await sent(t, '\x1b\t\x1b[D\x1b[B\x1b[A\x1b[C', 'esc, tab and the arrows, normal cursor mode');
    expect(await focusIs(f), 'a key took the focus from the terminal').toBe('xterm');
    t = Date.now();
    await key(f, 'Home').scrollIntoViewIfNeeded();
    for (const name of ['Home', 'End', 'Page up', 'Page down']) await key(f, name).tap();
    await sent(t, '\x1b[H\x1b[F\x1b[5~\x1b[6~', 'home, end, pgup, pgdn');
    for (const [name, ch] of [['Slash', '/'], ['Vertical bar', '|'], ['Backslash', '\\'], ['Tilde', '~'], ['Hyphen', '-'], ['Underscore', '_']] as const) {
      t = Date.now();
      await key(f, name).tap();
      await sent(t, ch, name);
    }
    expect(await focusIs(f)).toBe('xterm');
    await expect(toolbar(f)).toBeVisible();

    // Application cursor mode (DECCKM): xterm's own encoding, as for a hardware key.
    await command(page, f, 'appcursor', 'app cursor');
    t = Date.now();
    await key(f, 'Home').scrollIntoViewIfNeeded();
    for (const name of ['Left', 'Down', 'Up', 'Right', 'Home', 'End']) await key(f, name).tap();
    await sent(t, '\x1bOD\x1bOB\x1bOA\x1bOC\x1bOH\x1bOF', 'the arrows, home and end in application cursor mode');
    await command(page, f, 'normcursor', 'normal cursor');
    t = Date.now();
    await key(f, 'Left').tap();
    await sent(t, '\x1b[D', 'back in normal cursor mode');
    expect(await focusIs(f)).toBe('xterm');
  });

  test('ctrl and alt: armed for the next character typed, locked by a double tap, on the bar\'s keys too; a word or a paste goes as it is', async ({ page }) => {
    const f = await shell(page);
    await keyboardUp(page, PHONE);
    await expect(toolbar(f)).toBeVisible();
    const ctrl = key(f, 'Control');
    await expect(ctrl).toHaveAttribute('aria-pressed', 'false');

    // Through the textarea's input path, as a phone's keyboard types: an
    // input event, no key.
    await ctrl.tap();
    await expect(ctrl).toHaveAttribute('aria-pressed', 'true');
    expect(await modState(f, 'Control')).toBe('armed');
    let t = Date.now();
    await page.keyboard.insertText('c');
    await sent(t, '\x03', 'ctrl armed, then c typed');
    await expect(ctrl).toHaveAttribute('aria-pressed', 'false');
    t = Date.now();
    await page.keyboard.insertText('c');
    await sent(t, 'c', 'the next c, ctrl released');

    await ctrl.tap();
    t = Date.now();
    await page.keyboard.press('KeyB');
    await sent(t, '\x02', 'ctrl armed, then b pressed (tmux\'s prefix)');
    await expect(ctrl).toHaveAttribute('aria-pressed', 'false');

    await ctrl.tap();
    await ctrl.tap();
    expect(await modState(f, 'Control')).toBe('locked');
    await expect(ctrl).toHaveAttribute('aria-pressed', 'true');
    t = Date.now();
    await page.keyboard.insertText('c');
    await page.keyboard.insertText('d');
    await sent(t, '\x03\x04', 'ctrl locked across two characters');
    expect(await modState(f, 'Control')).toBe('locked');
    await ctrl.tap();
    expect(await modState(f, 'Control')).toBe('off');
    t = Date.now();
    await page.keyboard.insertText('x');
    await sent(t, 'x', 'ctrl unlocked');

    const alt = key(f, 'Alt');
    await alt.tap();
    t = Date.now();
    await page.keyboard.insertText('b');
    await sent(t, '\x1bb', 'alt then b');
    await expect(alt).toHaveAttribute('aria-pressed', 'false');

    await ctrl.tap();
    await alt.tap();
    t = Date.now();
    await page.keyboard.insertText('x');
    await sent(t, '\x1b\x18', 'ctrl and alt, then x');
    expect([await modState(f, 'Control'), await modState(f, 'Alt')]).toEqual(['off', 'off']);

    await ctrl.tap();
    t = Date.now();
    await key(f, 'Left').tap();
    await sent(t, '\x1b[1;5D', 'ctrl and left');
    await alt.tap();
    t = Date.now();
    await key(f, 'Slash').tap();
    await sent(t, '\x1b/', 'alt and /');
    await ctrl.tap();
    t = Date.now();
    await key(f, 'Slash').tap();
    await sent(t, '\x1f', 'ctrl and / (^_)');
    await alt.tap();
    t = Date.now();
    await page.keyboard.press('Enter');
    await sent(t, '\x1b\r', 'alt and the keyboard\'s Enter');
    expect(await modState(f, 'Alt')).toBe('off');

    await ctrl.tap();
    t = Date.now();
    await page.keyboard.insertText('hello');
    await sent(t, 'hello', 'a multi-character insert with ctrl armed');
    expect(await modState(f, 'Control')).toBe('off');

    await ctrl.tap();
    t = Date.now();
    await f.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'c');
      document.querySelector('.xterm-helper-textarea')?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await sent(t, 'c', 'a one-character paste with ctrl armed');
    expect(await modState(f, 'Control')).toBe('off');
    expect(await focusIs(f)).toBe('xterm');
  });

  // The paste field is focused here where a long press on a blank cell would
  // have the platform focus it.
  test('with the paste field over the grid: it ends above the bar; a bar key reaches the shell and the keyboard stays; an armed ctrl applies to a character or a key typed at the field', async ({ page }) => {
    const f = await shell(page);
    await keyboardUp(page, PHONE);
    await expect(toolbar(f)).toBeVisible();
    await expect.poll(() => f.evaluate(() => {
      const l = (document.querySelector('.lem-paste-layer') as HTMLElement).getBoundingClientRect();
      const top = (document.querySelector('.lem-keybar') as HTMLElement).getBoundingClientRect().top;
      const keys = [...document.querySelectorAll('.lem-key')].map((k) => k.getBoundingClientRect())
        .filter((r) => r.left >= 0 && r.right <= innerWidth)
        .map((r) => (document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)?.closest('.lem-keybar') ?? null) !== null);
      return { field: l.height > 0, above: l.bottom <= top + 0.5, keys: keys.length > 0 && keys.every(Boolean) };
    }), { message: 'the paste field is over the grid, ends above the bar, and no key is under it' }).toEqual({ field: true, above: true, keys: true });

    const focusField = () => f.evaluate(() => {
      const l = document.querySelector('.lem-paste-layer') as HTMLTextAreaElement;
      l.inputMode = 'text';
      l.focus();
    });
    const editing = () => f.evaluate(() => {
      const a = document.activeElement;
      return a?.classList.contains('lem-paste-layer') ? 'field' : a?.classList.contains('xterm-helper-textarea') ? 'xterm' : String(a?.tagName);
    });
    await focusField();
    await page.waitForTimeout(100);
    await expect(toolbar(f)).toBeVisible();

    // The focus may stay in the field or move to xterm's input (keepFocus).
    let t = Date.now();
    await key(f, 'Tab').tap();
    await sent(t, '\t', 'tab on the bar with the paste field focused');
    expect(['field', 'xterm'], 'the focus left the terminal\'s inputs').toContain(await editing());
    await expect(toolbar(f)).toBeVisible();

    const ctrl = key(f, 'Control');
    await ctrl.tap();
    await focusField();
    expect(await editing()).toBe('field');
    t = Date.now();
    await page.keyboard.insertText('c');
    await sent(t, '\x03', 'ctrl armed, then c typed at the paste field');
    await expect(ctrl).toHaveAttribute('aria-pressed', 'false');
    expect(await focusIs(f)).toBe('xterm');

    await ctrl.tap();
    await focusField();
    expect(await editing()).toBe('field');
    t = Date.now();
    await page.keyboard.press('ArrowUp');
    await sent(t, '\x1b[1;5A', 'ctrl armed, then ↑ at the paste field');
    await expect(ctrl).toHaveAttribute('aria-pressed', 'false');
    expect(await focusIs(f)).toBe('xterm');
  });

  test('a held arrow repeats until let go; a sideways drag on the bar scrolls it and types nothing; hide keyboard takes the focus away', async ({ page, browserName }) => {
    const f = await shell(page);
    await keyboardUp(page, PHONE);
    await expect(toolbar(f)).toBeVisible();
    let t = Date.now();
    await hold(page, browserName, key(f, 'Left'), 1000);
    const held = await typedSince(t);
    expect(held.replaceAll('\x1b[D', ''), 'a held left sent something else').toBe('');
    // First repeat at 400 ms, then one every 50: about 13 in a second.
    const n = countOf(held, '\x1b[D');
    expect(n, `left sent ${n} times while held for a second`).toBeGreaterThanOrEqual(6);
    expect(n).toBeLessThanOrEqual(20);
    await page.waitForTimeout(600);
    expect(countOf(await typedSince(t), '\x1b[D'), 'the repeat went on after the finger lifted').toBe(n);
    t = Date.now();
    await key(f, 'Right').tap();
    await sent(t, '\x1b[C', 'a tap on right');
    expect(await focusIs(f)).toBe('xterm');

    t = Date.now();
    await hold(page, browserName, key(f, 'Down'), 200, { dx: -120 });
    await page.waitForTimeout(500);
    expect(JSON.stringify(await typedSince(t)), 'a drag on the bar typed').toBe('""');
    expect(await focusIs(f)).toBe('xterm');

    // The system's keyboard goes once the terminal's input loses the focus.
    await key(f, 'Hide keyboard').tap();
    await expect(toolbar(f)).toBeHidden();
    expect(await focusIs(f)).toBe('none');
  });

  test('hide keyboard: the keyboard stays down once the tap is over (the rest of the tap lands where the bar was, on the grid); a tap on the grid brings it back', async ({ page }) => {
    const f = await shell(page);
    // 'refocused' if the terminal's input takes the focus within ms, else 'kept away'.
    const watch = (ms: number) =>
      f.evaluate((ms) => {
        const ta = document.querySelector('.xterm-helper-textarea');
        const w = window as unknown as { refocused?: Promise<string> };
        w.refocused = new Promise((done) => {
          ta?.addEventListener('focus', () => done('refocused'), { once: true });
          setTimeout(() => done('kept away'), ms);
        });
      }, ms);
    const watched = () => f.evaluate(() => (window as unknown as { refocused?: Promise<string> }).refocused);

    // Safari on iOS hit-tests a tap's click after the finger lifts, on a later
    // run-loop turn, when the bar is gone and the grid is under the finger.
    // Neither harness browser does this, so it is replayed here.
    const restOfTap = (at: { x: number; y: number }) =>
      f.evaluate(({ x, y }) => {
        const n = document.elementFromPoint(x, y);
        for (const type of ['mousedown', 'mouseup', 'click']) {
          n?.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, detail: 1 }));
        }
        return n !== null && document.getElementById('terminal')?.contains(n) === true;
      }, at);

    for (const round of [1, 2]) {
      await keyboardUp(page, PHONE);
      await expect(toolbar(f)).toBeVisible();
      const at = await key(f, 'Hide keyboard').evaluate((b) => {
        const r = b.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await watch(1500);
      await key(f, 'Hide keyboard').tap();
      await expect(toolbar(f)).toBeHidden();
      expect(await restOfTap(at), 'the grid is under the finger once the bar has gone').toBe(true);
      // As the system's keyboard does once the input lost the focus.
      await keyboardDown(page, PHONE);
      expect(await watched(), `round ${round}: the tap that hid the keyboard focused the terminal again`).toBe('kept away');
      expect(await focusIs(f)).toBe('none');
      await expect(toolbar(f)).toBeHidden();
      await activateFrame(page, f, { tap: true });
      await f.locator('.xterm').tap();
      await expect.poll(() => focusIs(f)).toBe('xterm');
    }

    // A new tap on the grid right after Hide keyboard must not be taken for
    // the rest of the one before.
    await keyboardUp(page, PHONE);
    await expect(toolbar(f)).toBeVisible();
    await key(f, 'Hide keyboard').tap();
    await keyboardDown(page, PHONE);
    await activateFrame(page, f, { tap: true });
    await f.locator('.xterm').tap();
    await expect.poll(() => focusIs(f)).toBe('xterm');
    await keyboardUp(page, PHONE);
    await expect(toolbar(f)).toBeVisible();
    const t = Date.now();
    await key(f, 'Escape').tap();
    await sent(t, '\x1b', 'esc after the keyboard came back');
    expect(await focusIs(f)).toBe('xterm');
  });

  test('an iOS-like visual viewport (the layout viewport not shrinking): the bar\'s bottom at the visual viewport\'s, the rows above it', async ({ page }) => {
    const f = await shell(page);
    // As Safari has it when the keyboard covers the layout viewport.
    await f.evaluate((kb) => {
      const fake = new EventTarget();
      Object.defineProperties(fake, {
        width: { get: () => innerWidth },
        height: { get: () => innerHeight - kb },
        offsetTop: { value: 0 },
        offsetLeft: { value: 0 },
        pageTop: { value: 0 },
        pageLeft: { value: 0 },
        scale: { value: 1 },
      });
      Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
      window.dispatchEvent(new Event('resize'));
    }, PHONE.kb);
    await expect(toolbar(f)).toBeVisible();
    await expect.poll(() => f.evaluate(() => {
      const s = document.querySelector('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen')?.getBoundingClientRect();
      const b = document.querySelector('.lem-keybar')?.getBoundingClientRect();
      return s !== undefined && b !== undefined && s.bottom <= b.top + 0.5;
    })).toBe(true);
    const g = await f.evaluate(() => ({
      bar: document.querySelector('.lem-keybar')?.getBoundingClientRect().bottom ?? NaN,
      vvBottom: (window.visualViewport?.offsetTop ?? 0) + (window.visualViewport?.height ?? 0),
    }));
    expect(Math.abs(g.bar - g.vvBottom), JSON.stringify(g)).toBeLessThanOrEqual(1);
    const t = Date.now();
    await key(f, 'Escape').tap();
    await sent(t, '\x1b', 'esc');
  });

  test('a modifier\'s state moves no key: off, armed and locked lay out the same; the strip is flat, the keys 44 px tall', async ({ page }) => {
    const f = await shell(page);
    await keyboardUp(page, PHONE);
    await expect(toolbar(f)).toBeVisible();
    const layout = () =>
      f.evaluate(() =>
        [...document.querySelectorAll('.lem-keybar .lem-key')].map((k) => {
          const r = k.getBoundingClientRect();
          return [Math.round(r.left * 10), Math.round(r.top * 10), Math.round(r.width * 10), Math.round(r.height * 10)].join(',');
        }),
      );
    const off = await layout();
    await key(f, 'Control').tap();
    expect(await modState(f, 'Control')).toBe('armed');
    expect(await layout(), 'arming ctrl moved a key').toEqual(off);
    // A slow second tap: off; then a double tap: locked.
    await page.waitForTimeout(600);
    await key(f, 'Control').tap();
    expect(await modState(f, 'Control')).toBe('off');
    await key(f, 'Control').tap();
    await key(f, 'Control').tap();
    expect(await modState(f, 'Control')).toBe('locked');
    expect(await layout(), 'locking ctrl moved a key').toEqual(off);
    await key(f, 'Control').tap();
    expect(await modState(f, 'Control')).toBe('off');
    const look = await f.evaluate(() =>
      [...document.querySelectorAll('.lem-keybar .lem-key')].map((k) => {
        const c = getComputedStyle(k);
        return { h: k.getBoundingClientRect().height, bg: c.backgroundColor, border: c.borderTopWidth, shadow: c.boxShadow };
      }),
    );
    for (const k of look) expect(k).toMatchObject({ h: 44, bg: 'rgba(0, 0, 0, 0)', border: '0px', shadow: 'none' });
  });

  test('screens: the key bar on a phone and a tablet (no keyboard, idle, ctrl armed, ctrl locked, scrolled)', async ({ page, browserName }) => {
    test.skip(process.env.RT_SCREENS !== '1' || browserName !== 'chromium', 'screenshots only: RT_SCREENS=1, Chromium');
    const phone: Size = { viewport: { width: 390, height: 844 }, kb: 336 };
    await page.setViewportSize(phone.viewport);
    const f = await shell(page);
    await command(page, f, 'ruler', 'ruler done');
    // CDP's capture, not page.screenshot: Playwright's took the focus from
    // the frame, and the bar went with it.
    const cdp = await page.context().newCDPSession(page);
    mkdirSync('./results/screens', { recursive: true });
    const shot = async (name: string) => {
      const { data } = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
      writeFileSync(`./results/screens/keybar-${name}-v2.png`, Buffer.from(data, 'base64'));
    };
    await page.waitForTimeout(400);
    await expect(toolbar(f)).toBeHidden();
    await shot('phone-no-keyboard');
    await keyboardUp(page, phone);
    await expect(toolbar(f)).toBeVisible();
    await page.waitForTimeout(400);
    await shot('phone-idle');
    await key(f, 'Control').tap();
    await shot('phone-ctrl-armed');
    // Off again (the tap after the shot may have come within the double tap).
    for (let i = 0; i < 2 && (await modState(f, 'Control')) !== 'off'; i++) await key(f, 'Control').tap();
    await key(f, 'Control').tap();
    await key(f, 'Control').tap();
    expect(await modState(f, 'Control')).toBe('locked');
    await shot('phone-ctrl-locked');
    await key(f, 'Control').tap();
    await f.evaluate(() => {
      const row = document.querySelector('.lem-keys');
      if (row) row.scrollLeft = row.scrollWidth;
    });
    await page.waitForTimeout(200);
    await shot('phone-scrolled');
    await f.evaluate(() => {
      const row = document.querySelector('.lem-keys');
      if (row) row.scrollLeft = 0;
    });
    await keyboardDown(page, phone);
    await page.setViewportSize(TABLET.viewport);
    await activateFrame(page, f, { tap: true });
    await f.locator('.xterm').tap();
    await keyboardUp(page, TABLET);
    await expect(toolbar(f)).toBeVisible();
    await page.waitForTimeout(400);
    await shot('tablet-idle');
    await key(f, 'Alt').tap();
    await shot('tablet-alt-armed');
  });
});

async function viewShell(page: Page): Promise<{ f: Frame; v: Viewer }> {
  // The page's own full screen, as on iPhone Safari (no element fullscreen).
  await page.addInitScript(() => Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false }));
  const t0 = Date.now();
  const v = await openAsViewer(page);
  await expect.poll(async () => synsOf(await hostLog('syn'), t0).map((l) => l.mode), { message: 'a view SYN' }).toContain('view');
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
  // Out of full screen the share's header leaves too little room for any bar
  // with the keyboard up; in full screen only the view can keep the bar away.
  await fullScreen(page, RES.termA);
  await activateFrame(page, f, { tap: true });
  await f.locator('.xterm').tap();
  return { f, v };
}

/** History requests (tag 6) are left out. */
async function viewSentSince(t0: number): Promise<{ tags: number[]; stdin: string }> {
  await new Promise((r) => setTimeout(r, 1000)); // what is in flight lands first
  const tags = termA(await hostLog('view-in'), t0)
    .filter((l) => l.tag !== 6)
    .map((l) => Number(l.tag));
  return { tags, stdin: await typedSince(t0) };
}

test.describe('key bar, a view', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (README, Skips)');
  test.use({
    viewport: PHONE.viewport,
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });

  test("a view shows no key bar: the grid tapped, the keyboard's room taken", async ({ page }) => {
    test.fixme(true, 'guests are refused until sharing works with browser keys');
    const { f } = await viewShell(page);
    await keyboardUp(page, PHONE);
    await page.waitForTimeout(600);
    expect(await f.evaluate(() => document.body.classList.contains('lem-keybar-on')), 'the key bar showed in a view').toBe(false);
    await expect(toolbar(f), 'the key bar showed in a view').toBeHidden();
  });

  test("a view sends nothing but tag 6 for the bar's keys: its buttons pressed, its keydowns synthesized", async ({ page }) => {
    test.fixme(true, 'guests are refused until sharing works with browser keys');
    const { f } = await viewShell(page);
    await keyboardUp(page, PHONE);
    const t0 = Date.now();
    await f.evaluate(() => {
      // Hidden in a view, but pressed anyway, as a tap and as a click.
      const buttons = [...document.querySelectorAll('.lem-keybar .lem-key')].filter((b) => b.getAttribute('aria-label') !== 'Hide keyboard');
      for (const b of buttons) {
        for (const type of ['pointerdown', 'pointerup']) {
          b.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true }));
        }
      }
      for (const b of buttons) b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      // What keybar.js sendKey dispatches at xterm's input.
      const ta = document.querySelector('.xterm-helper-textarea');
      const keys: [string, string, number, boolean, boolean][] = [
        ['Escape', 'Escape', 27, false, false],
        ['Tab', 'Tab', 9, false, false],
        ['Enter', 'Enter', 13, false, false],
        ['ArrowLeft', 'ArrowLeft', 37, false, false],
        ['ArrowUp', 'ArrowUp', 38, false, false],
        ['ArrowRight', 'ArrowRight', 39, true, false],
        ['ArrowDown', 'ArrowDown', 40, false, false],
        ['Home', 'Home', 36, false, false],
        ['End', 'End', 35, false, false],
        ['PageUp', 'PageUp', 33, false, false],
        ['PageDown', 'PageDown', 34, false, false],
        ['c', 'KeyC', 67, true, false],
        ['b', 'KeyB', 66, false, true],
      ];
      for (const [key, code, keyCode, ctrlKey, altKey] of keys) {
        for (const type of ['keydown', 'keyup']) {
          const e = new KeyboardEvent(type, { key, code, keyCode, which: keyCode, ctrlKey, altKey, bubbles: true, cancelable: true } as KeyboardEventInit);
          if (e.keyCode !== keyCode) {
            Object.defineProperty(e, 'keyCode', { get: () => keyCode });
            Object.defineProperty(e, 'which', { get: () => keyCode });
          }
          ta?.dispatchEvent(e);
        }
      }
    });
    expect(await viewSentSince(t0), 'a view sent a bar key upstream').toEqual({ tags: [], stdin: '' });
  });

  test('back from a view: the bar shows above the keyboard again, over a grid that fills the box above it (no letterbox, no scale)', async ({ page }) => {
    test.fixme(true, 'guests are refused until sharing works with browser keys');
    const { f, v } = await viewShell(page);
    await keyboardUp(page, PHONE);
    await page.waitForTimeout(400);
    await expect(toolbar(f)).toBeHidden();
    await keyboardDown(page, PHONE);
    // The same frame offered control (not a reload).
    await f.evaluate(() => {
      (window as { lemSame?: boolean }).lemSame = true;
    });
    const t0 = Date.now();
    await page.getByRole('button', { name: /^Exit full screen: shell/ }).click();
    v.control();
    await reconnect(page, RES.termA);
    await expect
      .poll(async () => synsOf(await hostLog('syn'), t0).map((l) => l.mode), { message: 'a control stream after the reconnect' })
      .toContain('control');
    expect(await f.evaluate(() => (window as { lemSame?: boolean }).lemSame), 'the frame was not reloaded').toBe(true);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    await fullScreen(page, RES.termA);
    await activateFrame(page, f, { tap: true });
    await f.locator('.xterm').tap();
    expect(await focusIs(f)).toBe('xterm');
    await keyboardUp(page, PHONE);
    await expect(toolbar(f)).toBeVisible();
    const box = () =>
      f.evaluate(() => {
        const s = document.querySelector('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen')?.getBoundingClientRect();
        const p = document.getElementById('terminal')?.getBoundingClientRect();
        const b = document.querySelector('.lem-keybar')?.getBoundingClientRect();
        const x = document.querySelector<HTMLElement>('.xterm');
        const rows = document.querySelectorAll('.lem-test-rows > div').length;
        return {
          view: document.body.classList.contains('lem-view'),
          hatched: getComputedStyle(document.getElementById('terminal') as Element).backgroundImage.includes('gradient'),
          transform: x?.style.transform ?? '',
          topLeft: s !== undefined && p !== undefined && Math.abs(s.left - p.left) <= 1 && Math.abs(s.top - p.top) <= 1,
          filled: s !== undefined && p !== undefined && rows > 0 && p.bottom - s.bottom < s.height / rows + 1,
          above: s !== undefined && p !== undefined && b !== undefined && s.bottom <= b.top + 0.5 && p.bottom <= b.top + 0.5,
          rows,
        };
      });
    await expect
      .poll(
        async () => {
          const g = await box();
          return g.topLeft && g.filled && g.above;
        },
        { message: 'the grid refitted above the bar' },
      )
      .toBe(true);
    const g = await box();
    expect(g, "the view's letterbox or scale is gone").toMatchObject({ view: false, hatched: false, transform: '' });
    // The control stream has the grid's size, not the view's 100 x 30.
    await expect.poll(async () => termA(await hostLog('resize'), t0).at(-1)?.rows).toBe(g.rows);
    const t1 = Date.now();
    await key(f, 'Tab').tap();
    await sent(t1, '\t', 'tab after the view');
  });
});

test.describe('key bar, tablet', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (README, Skips)');
  test.use({
    viewport: TABLET.viewport,
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });

  test('a tablet: the bar with an on-screen keyboard, none with a hardware keyboard (a shortcut bar\'s height is no keyboard)', async ({ page }) => {
    const f = await shell(page);
    // A hardware keyboard: iPadOS shows at most its shortcut bar, about 70 px.
    await page.setViewportSize({ width: TABLET.viewport.width, height: TABLET.viewport.height - 70 });
    await page.waitForTimeout(500);
    await expect(toolbar(f)).toBeHidden();
    await keyboardDown(page, TABLET);
    await keyboardUp(page, TABLET);
    await expect(toolbar(f)).toBeVisible();
    const t = Date.now();
    await key(f, 'Tab').tap();
    await key(f, 'Page down').tap();
    await sent(t, '\t\x1b[6~', 'tab and pgdn on a tablet');
    expect(await focusIs(f)).toBe('xterm');
  });
});

test.describe('key bar, find', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (README, Skips)');
  test.use({
    viewport: PHONE.viewport,
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });

  test("find on the bar opens the terminal's find bar; while its field has the focus the bar's keys send nothing to the shell", async ({ page }) => {
    const f = await shell(page);
    await keyboardUp(page, PHONE);
    await expect(toolbar(f)).toBeVisible();
    const t = Date.now();
    await key(f, 'Find').tap();
    await expect(f.getByRole('search')).toBeVisible();
    const field = f.getByRole('textbox', { name: 'Find in terminal' });
    await expect(field).toBeFocused();
    // Forced: a held bar is aria-disabled, which a tap would wait out.
    for (const name of ['Slash', 'Hyphen', 'Escape', 'Up', 'Tab', 'Page up']) await key(f, name).tap({ force: true });
    await sent(t, '', "the bar's keys reached the shell while find's field had the focus");
    await expect(field, 'the field kept the focus').toBeFocused();
    await expect(toolbar(f)).toHaveAttribute('aria-disabled', 'true');
    await f.getByRole('button', { name: 'Close find' }).click();
    await expect(toolbar(f)).not.toHaveAttribute('aria-disabled', 'true');
    await key(f, 'Slash').tap();
    await sent(t, '/', 'the bar after find closed');
  });
});

test.describe('key bar, desktop', () => {
  test('a mouse and a hardware keyboard (fine pointer): no bar, whatever the frame\'s height', async ({ page }) => {
    const size = { width: 1280, height: 800 };
    await page.setViewportSize(size);
    await signIn(page);
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    expect(await focusIs(f)).toBe('xterm');
    await page.setViewportSize({ width: size.width, height: size.height - 400 });
    await page.waitForTimeout(600);
    await expect(toolbar(f)).toBeHidden();
    const t = Date.now();
    await page.keyboard.type('c');
    await sent(t, 'c', 'a c typed on the desktop');
  });
});
