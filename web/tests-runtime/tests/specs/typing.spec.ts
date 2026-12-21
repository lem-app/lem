// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Every way of typing reaches the shell whole, once and in order, whether xterm takes the text
// from a key or from its hidden textarea. The DevTools protocol's keys, compositions and
// insertions go through Chromium's own input path; what a real keyboard, IME or phone adds before
// that path is not here.

import type { CDPSession, Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { GRID } from '../lib/screen.ts';
import { D, RES, activateFrame, hostLog, open, pressChrome, resourceFrame, signIn } from '../lib/rt.ts';
import { clickText, selected } from '../lib/term-hook.ts';
import { openAsViewer } from '../lib/viewer.ts';

const CDP_ONLY = 'keys and compositions are driven through the DevTools protocol';

const typedSince = async (t0: number) =>
  (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');

/** Exactly want reaches the host from t0 on, and nothing more after a while. */
async function sent(t0: number, want: string, what: string): Promise<void> {
  await expect.poll(() => typedSince(t0), { message: what }).toBe(want);
  await new Promise((r) => setTimeout(r, 400));
  expect(JSON.stringify(await typedSince(t0)), what).toBe(JSON.stringify(want));
}

/** What xterm's textarea holds. */
const field = (f: Frame) => f.evaluate(() => (document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement).value);

/** Each keypress since the last call, as its character and whether its default was cancelled. */
const presses = (f: Frame) =>
  f.evaluate(() => {
    const w = window as unknown as { __presses?: string[] };
    if (w.__presses === undefined) {
      w.__presses = [];
      window.addEventListener('keypress', (e) => w.__presses?.push(`${e.key} ${e.defaultPrevented ? 'cancelled' : 'kept'}`));
    }
    return w.__presses.splice(0);
  });

async function shell(page: Page, platform?: 'Win32' | 'MacIntel'): Promise<Frame> {
  if (platform !== undefined) await page.context().addInitScript((p) => Object.defineProperty(Navigator.prototype, 'platform', { get: () => p }), platform);
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('more\r');
  await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
  expect(await field(f)).toBe('');
  await presses(f);
  return f;
}

const ALT = 1;
const CTRL = 2;
interface Press {
  key: string;
  code: string;
  vk: number;
  /** The keypresses the key makes, '' for none. */
  text?: string;
  modifiers?: number;
}

/** One key, down and up. A text of several characters is as many keypresses, as Windows makes
 * them for an accent and a letter that do not combine. */
async function key(cdp: CDPSession, { key: k, code, vk, text = '', modifiers = 0 }: Press): Promise<void> {
  const base = { key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
  for (const ch of text) await cdp.send('Input.dispatchKeyEvent', { type: 'char', ...base, key: ch, text: ch, unmodifiedText: ch });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

const IME: Press = { key: 'Process', code: 'KeyK', vk: 229 };

test('each character typed on a desktop is sent once, in order, and none stays in the textarea', async ({ page }) => {
  const f = await shell(page);
  const t0 = Date.now();
  await page.keyboard.type('Ab C3dEf?G', { delay: 20 });
  await sent(t0, 'Ab C3dEf?G', 'typed text');
  expect(await field(f), 'the browser typed into the textarea too').toBe('');
});

test('a capital typed over a mouse selection replaces it in the textarea, and a composition after it arrives whole', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', CDP_ONLY);
  const f = await shell(page);
  const cdp = await page.context().newCDPSession(page);
  await clickText(f, 'more-output-1', { clicks: 2 });
  await expect.poll(() => selected(f)).toBe(true);
  await expect.poll(() => field(f)).not.toBe('');
  const t0 = Date.now();
  await page.keyboard.press('A');
  await sent(t0, 'A', 'a capital over the selection');
  expect(await field(f)).toBe('A');
  await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
  await cdp.send('Input.insertText', { text: '漢' });
  await sent(t0, 'A漢', 'a composition after it');
});

test('compositions, between capitals and given up: whole, in order, no key cancelled while composing', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', CDP_ONLY);
  const f = await shell(page);
  const cdp = await page.context().newCDPSession(page);
  const t0 = Date.now();
  await page.keyboard.type('A B');
  expect(await presses(f)).toEqual(['A cancelled', '  cancelled', 'B cancelled']);

  for (const text of ['か', 'かん']) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: IME.key, code: IME.code, windowsVirtualKeyCode: 229 });
    await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75 });
  }
  expect(await typedSince(t0), 'a composition was sent before its end').toBe('A B');
  // The capital waits for the commit to be sent: xterm reads a commit by a timer, and a key in the
  // same instant loses or repeats text whatever the key's default does.
  await cdp.send('Input.insertText', { text: '漢字' });
  await sent(t0, 'A B漢字', 'a composition after capitals');
  await page.keyboard.press('C');
  await sent(t0, 'A B漢字C', 'a composition between capitals');
  expect(await presses(f)).toEqual(['C cancelled']);

  // A composition given up leaves nothing.
  await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
  await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
  await page.keyboard.press('D');
  await sent(t0, 'A B漢字CD', 'a capital after a composition given up');
});

test('a key an IME took keeps its keypress as the browser has it', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', CDP_ONLY);
  const f = await shell(page);
  const cdp = await page.context().newCDPSession(page);
  await key(cdp, { ...IME, text: 'é' });
  expect(await presses(f)).toEqual(['é kept']);
  await key(cdp, { key: 'A', code: 'KeyA', vk: 65, text: 'A' });
  expect(await presses(f)).toEqual(['A cancelled']);
});

test('dead keys as Windows and Linux send them: combined, with a space, and with a letter that does not combine', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', CDP_ONLY);
  const f = await shell(page);
  const cdp = await page.context().newCDPSession(page);
  const dead = () => key(cdp, { key: 'Dead', code: 'BracketLeft', vk: 219 });
  const t0 = Date.now();
  await dead();
  await key(cdp, { key: 'é', code: 'KeyE', vk: 69, text: 'é' });
  await sent(t0, 'é', 'accent, letter');
  await dead();
  await key(cdp, { key: '´', code: 'Space', vk: 32, text: '´' });
  await sent(t0, 'é´', 'accent, space');
  await dead();
  await key(cdp, { key: 'x', code: 'KeyX', vk: 88, text: '´x' });
  await sent(t0, 'é´´x', 'accent, a letter that does not combine');
  await key(cdp, { key: 'e', code: 'KeyE', vk: 69, text: 'e' });
  await sent(t0, 'é´´xe', 'the letter after it');
  expect(await field(f)).toBe('');
});

test('dead keys as macOS sends them, a short composition: combined, with a space, and with a letter that does not combine', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', CDP_ONLY);
  await shell(page, 'MacIntel');
  const cdp = await page.context().newCDPSession(page);
  const t0 = Date.now();
  let want = '';
  for (const text of ['é', '´', '´x']) {
    await page.keyboard.press('A');
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Dead', code: 'KeyE', windowsVirtualKeyCode: 229, modifiers: ALT });
    await cdp.send('Input.imeSetComposition', { text: '´', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Dead', code: 'KeyE', windowsVirtualKeyCode: 69 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: text, code: 'KeyE', windowsVirtualKeyCode: 229 });
    await cdp.send('Input.insertText', { text });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'e', code: 'KeyE', windowsVirtualKeyCode: 69 });
    want += `A${text}`;
    await sent(t0, want, `the accent, then ${text}`);
  }
});

for (const [name, platform, held, modifiers] of [
  ['AltGr on Linux', undefined, 'AltGraph', 0],
  ['AltGr on Windows', 'Win32', 'AltGraph', ALT | CTRL],
  ['Option on a Mac', 'MacIntel', 'Alt', ALT],
] as const) {
  test(`${name}: its characters are sent once, as they are`, async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', CDP_ONLY);
    const f = await shell(page, platform);
    const cdp = await page.context().newCDPSession(page);
    const t0 = Date.now();
    const mod = { key: held, code: 'AltRight', windowsVirtualKeyCode: 18, modifiers };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...mod });
    await key(cdp, { key: '@', code: 'KeyQ', vk: 81, text: '@', modifiers });
    await key(cdp, { key: '€', code: 'KeyE', vk: 69, text: '€', modifiers });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...mod, modifiers: 0 });
    await page.keyboard.press('A');
    await sent(t0, '@€A', name);
    expect(await field(f)).toBe('');
  });
}

test('a character outside the basic plane, put in by an emoji panel, arrives whole between capitals', async ({ page }) => {
  await shell(page);
  const t0 = Date.now();
  await page.keyboard.press('A');
  await page.keyboard.insertText('😀');
  await page.keyboard.press('B');
  await sent(t0, 'A😀B', 'an emoji');
});

test('a keypress xterm does not take is left to the browser, and nothing is sent for it', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', CDP_ONLY);
  const f = await shell(page);
  const cdp = await page.context().newCDPSession(page);
  const t0 = Date.now();
  await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'K', code: 'KeyK', windowsVirtualKeyCode: 75, text: 'K', modifiers: CTRL });
  expect(await presses(f)).toEqual(['K kept']);
  await sent(t0, '', 'a shortcut');
});

test('a paste by the keyboard between capitals, and a copy of the selection: each once and in order', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'clipboard permissions can be granted only on Chromium');
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: D });
  const f = await shell(page);
  await pressChrome(page);
  await page.evaluate(() => navigator.clipboard.writeText('Pasted Text'));
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  const t0 = Date.now();
  await page.keyboard.press('A');
  await page.keyboard.press('Control+V');
  await page.keyboard.press('B');
  await sent(t0, 'APasted TextB', 'a paste between capitals');
  await clickText(f, 'more-output-1', { clicks: 2 });
  await expect.poll(() => selected(f)).toBe(true);
  await page.keyboard.press('Control+C');
  await page.keyboard.press('C');
  await sent(t0, 'APasted TextBC', 'a capital after a copy');
  await pressChrome(page);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('more');
});

test('a view takes no capital, and its keypress is left to the browser', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  const t0 = Date.now();
  await openAsViewer(page);
  const f = await resourceFrame(page, RES.termA);
  await activateFrame(page, f);
  await f.locator(GRID).click();
  await presses(f);
  await page.keyboard.type('A B');
  expect(await presses(f)).toEqual(['A kept', '  kept', 'B kept']);
  await new Promise((r) => setTimeout(r, 400));
  expect((await hostLog('stdin')).filter((l) => l.at >= t0), 'the view sent input').toEqual([]);
});

test.describe('a phone', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (README, Skips)');
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });

  test('what its keyboard sends as keys stays in the textarea, for the keyboard to read back', async ({ page }) => {
    const f = await shell(page);
    const t0 = Date.now();
    await page.keyboard.type('A B');
    await sent(t0, 'A B', 'keys');
    expect(await field(f)).toBe('A B');
  });

  test('words put in whole, keys an IME took, a corrected word and Backspace on text and on none', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', CDP_ONLY);
    const f = await shell(page);
    const cdp = await page.context().newCDPSession(page);
    const t0 = Date.now();
    const ime = { key: 'Unidentified', code: '', windowsVirtualKeyCode: 229 };
    // A phone edits the field in the key's own turn, which two protocol messages cannot: the
    // page's own edit, made as the key arrives, stands in for it.
    await f.evaluate(() => window.addEventListener('keydown', () => document.execCommand('insertText', false, 'h'), { once: true }));
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ime });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ime });
    await sent(t0, 'h', 'a letter');
    await page.keyboard.press('A');
    await cdp.send('Input.insertText', { text: 'swiped ' });
    await sent(t0, 'hAswiped ', 'a swiped word');
    // The word as it is typed, then the keyboard's own in its place.
    await cdp.send('Input.imeSetComposition', { text: 'teh', selectionStart: 3, selectionEnd: 3 });
    await cdp.send('Input.insertText', { text: 'the' });
    await sent(t0, 'hAswiped the', 'a corrected word');
    const held = await field(f);
    expect(held).toBe('hAswiped the');
    // A phone deletes by editing the field, under a key that names nothing.
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ime, commands: ['deleteBackward'] });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ime });
    await sent(t0, 'hAswiped the\x7f', 'Backspace on text');
    expect(await field(f)).toBe(held.slice(0, -1));
    await page.keyboard.press('Enter');
    expect(await field(f)).toBe('');
    await page.keyboard.press('Backspace');
    await sent(t0, 'hAswiped the\x7f\r\x7f', 'Backspace on none');
  });
});
