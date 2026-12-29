// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Dictation on iOS writes into the terminal's field with no key behind it, and rewrites what it
// wrote as it hears more. The edits here are the ones WebKit's UIKit calls make, through the
// engine's own editor: insertText: is execCommand('insertText'), and replaceDictatedText: selects
// the old words and inserts over them. Some builds of iOS 27 make the rewrites as a composition
// instead. Only a device shows the system's own timing.

import type { CDPSession, Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  HOST_API, RES, activateFrame, closeConnections, hostLog, hostPrint, open, pressChrome, reconnect, resourceFrame,
  setGlobalHooks, signIn, splitOpen, tab, type Res,
} from '../lib/rt.ts';
import { ROWS_ON } from '../lib/screen.ts';
import { RENDERER_KEY, asStaging } from '../lib/staging.ts';

const typedSince = async (t0: number, r: Res = RES.termA) =>
  (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === r.id).map((l) => String(l.data)).join('');

/** Longer than a word put in whole waits to be sent. */
const QUIET = 1600;

// wait-ok: that nothing is sent has no event to wait for
const passes = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sent(t0: number, want: string, what: string): Promise<void> {
  await expect.poll(() => typedSince(t0), { message: what }).toBe(want);
  await passes(400);
  expect(JSON.stringify(await typedSince(t0)), what).toBe(JSON.stringify(want));
}

async function shell(page: Page, platform = 'iPhone', rows = false): Promise<Frame> {
  if (rows) await asStaging(page);
  await page.context().addInitScript((p) => Object.defineProperty(Navigator.prototype, 'platform', { get: () => p }), platform);
  await signIn(page);
  if (rows) await page.evaluate((k) => localStorage.setItem(k, 'rows'), RENDERER_KEY);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f, { tap: true });
  await f.locator('.xterm').tap();
  await expect.poll(() => f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'))).toBe(true);
  return f;
}

/** insertText: */
const says = (f: Frame, text: string) => f.evaluate((t) => document.execCommand('insertText', false, t), text);

/** replaceDictatedText:withText: the old words, found before the caret, selected and written over.
 * Not found, nothing happens; and an empty text leaves them selected, for the insertText: after it. */
const rewrites = (f: Frame, old: string, text: string) =>
  f.evaluate(
    ({ old, text }) => {
      const ta = document.activeElement as HTMLTextAreaElement;
      const end = ta.selectionStart;
      if (ta.value.slice(0, end).slice(-old.length) !== old) return;
      ta.setSelectionRange(end - old.length, end);
      if (text !== '') document.execCommand('insertText', false, text);
    },
    { old, text },
  );

/** The end of a phrase: the words taken out and the final ones put in, in one turn. */
async function finishes(f: Frame, old: string, text: string): Promise<void> {
  await f.evaluate(
    ({ old, text }) => {
      const ta = document.activeElement as HTMLTextAreaElement;
      const end = ta.selectionStart;
      if (ta.value.slice(0, end).slice(-old.length) === old) ta.setSelectionRange(end - old.length, end);
      document.execCommand('insertText', false, text);
    },
    { old, text },
  );
}

interface Key {
  /** The character a keypress brings, for a key that has one. */
  press?: boolean;
  /** What the key does to the field, unless it was taken: old words out, then new ones in. */
  edits?: { old: string; text: string };
  /** The keyboard makes its edits whether or not the page took the key. */
  always?: boolean;
}

/** A soft key as WebKit gives it for a letter outside ASCII, which no Playwright key is. */
const softKey = (f: Frame, key: string, keyCode: number, { press = false, edits, always = false }: Key = {}) =>
  f.evaluate(
    ({ key, keyCode, press, edits, always }) => {
      const ta = document.activeElement as HTMLTextAreaElement;
      const send = (type: string, charCode = 0) => {
        const e = new KeyboardEvent(type, { key, bubbles: true, cancelable: true, composed: true });
        for (const [n, v] of Object.entries({ keyCode: charCode || keyCode, which: charCode || keyCode, charCode })) Object.defineProperty(e, n, { get: () => v });
        return ta.dispatchEvent(e);
      };
      let goes = send('keydown');
      if (goes && press) goes = send('keypress', key.codePointAt(0));
      if ((goes || always) && edits) {
        if (edits.old !== '') {
          ta.setSelectionRange(ta.value.length - edits.old.length, ta.value.length);
          document.execCommand('delete');
        }
        document.execCommand('insertText', false, edits.text);
      }
      send('keyup');
    },
    { key, keyCode, press, edits, always },
  );

/** Dictation in the builds of iOS that rewrite by composing, in the middle of a phrase. */
const composed = (f: Frame, text: string) =>
  f.evaluate((text) => {
    const ta = document.activeElement as HTMLTextAreaElement;
    document.execCommand('insertText', false, 'x');
    ta.setSelectionRange(ta.value.length - 1, ta.value.length);
    document.execCommand('delete');
    const at = ta.value.length;
    ta.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true, composed: true, cancelable: true }));
    ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: text, bubbles: true, composed: true }));
    const edit = { inputType: 'insertCompositionText', data: text, isComposing: true, bubbles: true, composed: true };
    ta.dispatchEvent(new InputEvent('beforeinput', edit));
    ta.setRangeText(text, at, ta.value.length, 'end');
    ta.dispatchEvent(new InputEvent('input', edit));
  }, text);

/** Words dictated and rewritten, so held until something else is done. */
async function puts(f: Frame, text: string): Promise<void> {
  await says(f, 'x');
  await rewrites(f, 'x', text);
  await expect(shown(f)).toHaveText(text);
}

/** The words held and not typed yet, as the terminal shows them. */
const shown = (f: Frame) => f.locator('.composition-view.lem-dictated');

async function holds(f: Frame, t0: number, text: string, typed = ''): Promise<void> {
  await expect(shown(f)).toHaveText(text);
  await passes(QUIET);
  await expect(shown(f)).toHaveText(text);
  expect(await typedSince(t0), 'sent while held').toBe(typed);
}

const phone = {
  viewport: { width: 390, height: 664 },
  hasTouch: true,
  isMobile: async ({ browserName }: { browserName: string }, use: (v: boolean) => Promise<void>) => use(browserName !== 'firefox'),
};

test.describe('dictation on iOS', () => {
  test.skip(({ browserName }) => browserName !== 'webkit', 'iOS has only WebKit, and what is replayed is its editor');
  test.use(phone);

  for (const rows of ROWS_ON ? [true] : [false, true]) {
    const by = rows ? ', the rows drawing it' : '';
    test(`words rewritten as they are heard are shown, and reach the shell once, as they ended, before Enter${by}`, async ({ page }) => {
      const f = await shell(page, 'iPhone', rows);
      const t0 = Date.now();
      await says(f, 'Get');
      await rewrites(f, 'Get', 'Get stat');
      await rewrites(f, 'Get stat', 'git status');
      await finishes(f, 'git status', 'git status --short');
      await holds(f, t0, 'git status --short');
      await expect(f.locator('.lem-rows')).toHaveCount(rows ? 1 : 0);
      // Over the grid, whoever draws it, not under it.
      const over = await f.evaluate(() => {
        const span = document.querySelector('.lem-dictated > span') as HTMLElement;
        const view = span.parentElement as HTMLElement;
        view.style.pointerEvents = 'auto';
        const { left, top, width, height } = span.getClientRects()[0] as DOMRect;
        const at = document.elementsFromPoint(left + width / 2, top + height / 2);
        view.style.pointerEvents = '';
        return { span: at.indexOf(span), grid: at.findIndex((e) => e.closest('.lem-rows, .xterm-screen') !== null && !view.contains(e)) };
      });
      expect(over.span, 'the words are not on the screen').toBeGreaterThanOrEqual(0);
      expect(over.grid === -1 || over.span < over.grid, 'the words are under the grid').toBe(true);
      await page.keyboard.press('Enter');
      await sent(t0, 'git status --short\r', 'a dictated command');
      await expect(shown(f)).toHaveCount(0);
    });

    test(`a key, a key of the bar and a paste come after the words held${by}`, async ({ page }) => {
      const f = await shell(page, 'iPhone', rows);
      const put = (text: string) => puts(f, text);
      let t0 = Date.now();
      await put('one');
      await page.keyboard.press('b');
      await sent(t0, 'oneb', 'a letter');
      t0 = Date.now();
      await put('two');
      await page.keyboard.press('Backspace');
      await sent(t0, 'two\x7f', 'Backspace');
      t0 = Date.now();
      await put('three');
      // As the bar's keys arrive: a key at the field, and a character put in by the page.
      await f.evaluate(() => {
        const bar = document.querySelector('.lem-keybar') as HTMLElement;
        (bar.querySelector('[data-key="tab"]') as HTMLElement).click();
      });
      await sent(t0, 'three\t', 'the bar\'s tab');
      t0 = Date.now();
      await put('four');
      await f.evaluate(() => (document.querySelector('.lem-keybar [data-key="slash"]') as HTMLElement).click());
      await sent(t0, 'four/', 'the bar\'s slash');
      t0 = Date.now();
      await put('I');
      await f.evaluate(() => (document.querySelector('.lem-keybar [data-key="ctrl"]') as HTMLElement).click());
      await expect(shown(f)).toHaveText('I');
      await page.keyboard.press('b');
      await sent(t0, 'I\x02', 'ctrl armed after the words, then b');
      t0 = Date.now();
      await put('five');
      await f.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'six');
        document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      // eslint-disable-next-line no-control-regex
      await expect.poll(async () => (await typedSince(t0)).replace(/\x1b\[20[01]~/g, ''), { message: 'a paste' }).toBe('fivesix');
    });

    test(`a click a program takes comes after the words held${by}`, async ({ page }) => {
      const f = await shell(page, 'iPad', rows);
      await page.keyboard.type('mouse\r');
      // The rows' own text: the hook's copy of it is kept fresh only where the developers' switch draws them.
      await expect(f.locator(rows ? '.lem-rows' : '.lem-test-rows')).toContainText('mouse on');
      const t0 = Date.now();
      await puts(f, 'words');
      const at = await (await f.frameElement()).boundingBox();
      if (at === null) throw new Error('no frame box');
      await page.mouse.click(at.x + 60, at.y + 90);
      await expect.poll(() => typedSince(t0), { message: 'the click never reached the program' }).toContain('\x1b[<0;');
      expect(await typedSince(t0)).toMatch(/^words\x1b\[<0;/);
    });
  }

  test('phrase after phrase, words taken back, and words with several readings', async ({ page }) => {
    const f = await shell(page);
    const t0 = Date.now();
    await says(f, 'Hello');
    await rewrites(f, 'Hello', 'Hello world');
    await finishes(f, 'Hello world', 'Hello, world.');
    await says(f, ' How');
    await rewrites(f, ' How', ' How are');
    // The user says "undo".
    await f.evaluate(() => {
      const ta = document.activeElement as HTMLTextAreaElement;
      ta.setSelectionRange(ta.value.length - ' How are'.length, ta.value.length);
      document.execCommand('delete');
    });
    await expect(shown(f)).toHaveText('Hello, world.');
    // insertText:alternatives:, whose events carry neither a type nor the text.
    await f.evaluate(() => {
      const ta = document.activeElement as HTMLTextAreaElement;
      ta.dispatchEvent(new InputEvent('beforeinput', { inputType: '', bubbles: true, cancelable: true, composed: true }));
      ta.setRangeText(' Their', ta.value.length, ta.value.length, 'end');
      ta.dispatchEvent(new InputEvent('input', { inputType: '', bubbles: true, composed: true }));
    });
    await holds(f, t0, 'Hello, world. Their');
    await page.keyboard.press('Enter');
    await sent(t0, 'Hello, world. Their\r', 'two phrases');
  });

  test('a word put in whole is typed after a moment with no key, and one never rewritten waits no longer', async ({ page }) => {
    const f = await shell(page);
    const t0 = Date.now();
    await says(f, 'swiped');
    await expect(shown(f)).toHaveText('swiped');
    await says(f, ' words');
    await sent(t0, 'swiped words', 'swiped words');
    await expect(shown(f)).toHaveCount(0);
  });

  test('what iOS rewrites after it was typed is not typed again, before an Enter or after', async ({ page }) => {
    const f = await shell(page);
    const t0 = Date.now();
    await says(f, 'git');
    await sent(t0, 'git', 'the first word');
    await rewrites(f, 'git', 'Git status');
    await expect(shown(f)).toHaveText(' status');
    await page.keyboard.press('Enter');
    await sent(t0, 'git status\r', 'its rewrite');
    // The words' last version comes only now.
    await finishes(f, 'Git status', 'Git status.');
    await passes(QUIET);
    await sent(t0, 'git status\r', 'a full stop after the Enter');
    await says(f, ' ls');
    await sent(t0, 'git status\r ls', 'the next words');
  });

  test('a new line dictated is no Enter', async ({ page }) => {
    const f = await shell(page);
    const t0 = Date.now();
    await says(f, 'rm');
    await rewrites(f, 'rm', 'first\nsecond');
    await page.keyboard.press('b');
    await expect.poll(() => typedSince(t0)).toMatch(/secondb$|second\x1b\[201~b$/);
    const got = await typedSince(t0);
    if (!got.startsWith('\x1b[200~')) expect(got).toBe('first secondb');
  });

  test('the keys going elsewhere: the words go to their own terminal, with no Enter', async ({ page }) => {
    // An iPad's width, for two panes side by side.
    await page.setViewportSize({ width: 1024, height: 768 });
    await shell(page, 'iPad');
    await splitOpen(page, RES.termA, RES.termB);
    const b = await resourceFrame(page, RES.termB);
    await expect(b.locator('.lem-test-rows')).toContainText('$');
    const a = await resourceFrame(page, RES.termA);
    await activateFrame(page, a, { tap: true });
    await a.locator('.xterm').tap();
    const t0 = Date.now();
    await says(a, 'echo');
    await rewrites(a, 'echo', 'echo one');
    await expect(shown(a)).toHaveText('echo one');
    await activateFrame(page, b, { tap: true });
    await b.locator('.xterm').tap();
    await page.keyboard.press('b');
    await expect.poll(() => typedSince(t0, RES.termB)).toBe('b');
    await sent(t0, 'echo one', 'the first terminal');
    expect(await typedSince(t0, RES.termB), 'another terminal took the words').toBe('b');
  });

  test('a connection that drops: the words stay on the screen, and are typed once by the next key', async ({ page }) => {
    const f = await shell(page);
    const syns = async () => (await hostLog('syn')).filter((l) => l.resource === RES.termA.id).length;
    const t0 = Date.now();
    await says(f, 'echo');
    await rewrites(f, 'echo', 'echo kept');
    const before = await syns();
    await closeConnections(page);
    await expect.poll(syns, { timeout: 30_000 }).toBeGreaterThan(before);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    expect(await typedSince(t0), 'typed by the reconnect').toBe('');
    await expect(shown(f)).toHaveText('echo kept');
    await activateFrame(page, f, { tap: true });
    await f.evaluate(() => (document.querySelector('.xterm-helper-textarea') as HTMLElement).focus());
    await page.keyboard.press('b');
    await sent(t0, 'echo keptb', 'after the reconnect');
  });

  test('words said over the last screen, kept through a reconnect, are typed only by a key at the new one', { tag: '@security' }, async ({ page }) => {
    test.skip(ROWS_ON, 'a stream of frames is not held back here');
    const f = await shell(page);
    const hold = async (how: 'hold' | 'off') => expect((await fetch(`${HOST_API}/snapshot?do=${how}`)).status).toBe(200);
    const t0 = Date.now();
    await hold('hold');
    try {
      await reconnect(page, RES.termA);
      await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === RES.termA.id).length, { timeout: 30_000 }).toBeGreaterThan(0);
      await expect(f.locator('#terminal')).toHaveClass(/lem-kept/);
      await activateFrame(page, f, { tap: true });
      await f.locator('.xterm').tap();
      await says(f, 'rm x');
      await passes(QUIET);
      await expect(shown(f)).toHaveText('rm x');
      await hostPrint(RES.termA, 'the new screen ');
      await expect(f.locator('#terminal')).not.toHaveClass(/lem-kept/);
      await passes(QUIET);
      expect(await typedSince(t0), 'typed with no key pressed').toBe('');
      await page.keyboard.press('b');
      await sent(t0, 'rm xb', 'at the new screen');
    } finally {
      await hold('off');
    }
  });

  test('the words start at the cursor, take the rows they need, and stay on the screen', async ({ page }) => {
    const f = await shell(page);
    await says(f, 'a');
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    await rewrites(f, 'a', long);
    await expect(shown(f)).toHaveText(long);
    const at = await f.evaluate(() => {
      const v = (document.querySelector('.lem-dictated > span') as HTMLElement).getClientRects();
      const g = document.documentElement.getBoundingClientRect();
      const last = v[v.length - 1] as DOMRect;
      return { rows: v.length, right: Math.max(...[...v].map((r) => r.right)) - g.right, bottom: last.bottom - g.bottom };
    });
    expect(at.rows).toBeGreaterThan(3);
    expect(at.right).toBeLessThanOrEqual(1);
    expect(at.bottom).toBeLessThanOrEqual(1);
  });

  test('a frame without the keys takes no dictated words', async ({ page }) => {
    const f = await shell(page);
    await pressChrome(page);
    const t0 = Date.now();
    await f.evaluate(() => {
      const ta = document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement;
      ta.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: 'planted', bubbles: true, cancelable: true, composed: true }));
      ta.value = 'planted';
      ta.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: 'planted', bubbles: true, composed: true }));
    });
    await expect(shown(f)).toHaveCount(0);
    await passes(QUIET);
    expect(await typedSince(t0)).toBe('');
  });

  test('the output that comes meanwhile moves the words with the cursor', async ({ page }) => {
    const f = await shell(page);
    await says(f, 'a');
    await rewrites(f, 'a', 'waiting');
    const top = () => f.evaluate(() => (document.querySelector('.lem-dictated > span') as HTMLElement).getBoundingClientRect().top);
    const was = await top();
    await hostPrint(RES.termA, 'late\r\nlines\r\n$ ');
    await expect.poll(top).not.toBe(was);
    await expect(shown(f)).toHaveText('waiting');
  });

  test('a letter outside ASCII, an IME\'s key or not, comes after the words held', async ({ page }) => {
    const f = await shell(page);
    let t0 = Date.now();
    await puts(f, 'привет мир');
    await softKey(f, 'ф', 0, { press: true });
    await page.keyboard.press('Enter');
    await sent(t0, 'привет мирф\r', 'a Cyrillic letter');
    t0 = Date.now();
    await says(f, 'word');
    await softKey(f, '€', 0, { press: true });
    await sent(t0, 'word€', 'a sign after a word swiped');
    t0 = Date.now();
    await puts(f, 'git ');
    await page.keyboard.press('|');
    await sent(t0, 'git |', 'a space at the end of the words');
  });

  // Korean is garbled here without dictation too: it is to be no worse for it.
  for (const [how, keyCode, press, want] of [
    ['with the code of an input method', 229, false, 'ㅇ아안\r'],
    ['with no code, and a keypress', 0, true, 'ㅇㅏㄴ\r'],
  ] as const) {
    test(`a Korean key's two edits, ${how}, are read as they were without dictation`, async ({ page }) => {
      const f = await shell(page);
      const t0 = Date.now();
      for (const [key, old, text] of [['ㅇ', '', 'ㅇ'], ['ㅏ', 'ㅇ', '아'], ['ㄴ', '아', '안']] as const) {
        await softKey(f, key, keyCode, { press, edits: { old, text }, always: true });
      }
      await expect(shown(f)).toHaveCount(0);
      await page.keyboard.press('Enter');
      await sent(t0, want, 'one syllable');
    });
  }

  for (const [name, act] of [
    ['a character of the bar', (f: Frame) => f.evaluate(() => (document.querySelector('.lem-keybar [data-key="slash"]') as HTMLElement).click())],
    ['a few seconds', () => passes(4000)],
  ] as const) {
    test(`a session ended by what was dictated, then ${name}: the next words are new, and are shown`, async ({ page }) => {
      const f = await shell(page);
      await puts(f, 'exit');
      await page.keyboard.press('Enter');
      await expect(f.locator('.lem-test-rows')).toContainText('[session ended]');
      await act(f);
      await says(f, ' hello');
      await expect(shown(f)).toHaveText('hello');
    });
  }

  test('the no-break spaces French dictation writes are typed as spaces', async ({ page }) => {
    const f = await shell(page);
    const t0 = Date.now();
    await puts(f, 'bonjour\u00a0!');
    await page.keyboard.press('Enter');
    await sent(t0, 'bonjour !\r', 'a mark after a no-break space');
  });

  test('a paste of the page in the middle of composed dictation, then a word: each once', async ({ page }) => {
    const f = await shell(page);
    const t0 = Date.now();
    await composed(f, 'Test ');
    await expect(shown(f)).toHaveText('Test');
    // As a file's path, once its upload ends.
    await f.evaluate(() => (window as unknown as { __lemT: { term: { paste(d: string): void } } }).__lemT.term.paste('/tmp/x '));
    await says(f, 'word');
    await page.keyboard.press('Enter');
    // eslint-disable-next-line no-control-regex
    await expect.poll(async () => (await typedSince(t0)).replace(/\x1b\[20[01]~/g, '')).toBe('Test /tmp/x word\r');
  });

  test('Enter with no connection, then more words: all of them stay, and are typed once', async ({ page }) => {
    const f = await shell(page);
    const syns = async () => (await hostLog('syn')).filter((l) => l.resource === RES.termA.id).length;
    const t0 = Date.now();
    await puts(f, 'echo one');
    const before = await syns();
    await setGlobalHooks(['signal-5000']);
    try {
      await closeConnections(page);
      await expect(tab(page, RES.termA)).not.toHaveAttribute('data-status', 'open');
      await page.keyboard.press('Enter');
      await expect(shown(f)).toHaveText('echo one');
      await says(f, ' two');
      await expect(shown(f)).toHaveText('echo one two');
      expect(await syns(), 'connected again too soon for this test').toBe(before);
    } finally {
      await setGlobalHooks([]);
    }
    await expect.poll(syns, { timeout: 30_000 }).toBeGreaterThan(before);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
    await activateFrame(page, f, { tap: true });
    await f.evaluate(() => (document.querySelector('.xterm-helper-textarea') as HTMLElement).focus());
    await page.keyboard.press('b');
    await sent(t0, 'echo one twob', 'after the reconnect');
  });

  test('the page hidden: the words are typed, with no Enter', async ({ page }) => {
    const f = await shell(page);
    const t0 = Date.now();
    await puts(f, 'echo one');
    await f.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sent(t0, 'echo one', 'the page hidden');
    await expect(shown(f)).toHaveCount(0);
  });

  // The engine's own screen: a terminal of this kind takes what is typed like any other.
  test.describe('a stream of snapshots', () => {
    const host = async (what: string) => expect((await fetch(`${HOST_API}/snapshot?do=${what}`)).status).toBe(200);
    test.beforeEach(() => host('on'));
    test.afterEach(() => host('off'));

    test('the words are typed', async ({ page }) => {
      const f = await shell(page);
      const t0 = Date.now();
      await puts(f, 'echo one');
      await page.keyboard.press('Enter');
      await sent(t0, 'echo one\r', 'on a snapshot stream');
    });

    for (const how of ['held', 'composed'] as const) {
      test(`the session ends with words ${how}: a note says they were not typed, and the next session gets none of them`, async ({ page }) => {
        const f = await shell(page);
        const t0 = Date.now();
        if (how === 'held') await puts(f, 'secret');
        else await composed(f, 'secret');
        await expect(shown(f)).toHaveText('secret');
        // iOS goes on with the phrase it was in, as soon as the session is over.
        const rest = f.evaluate(async (how) => {
          const ta = document.activeElement as HTMLTextAreaElement;
          while (!document.body.textContent.includes('The session ended before the dictated words were typed.')) await new Promise(requestAnimationFrame);
          if (document.activeElement !== ta) throw new Error('the field lost the focus');
          if (how === 'composed') ta.dispatchEvent(new CompositionEvent('compositionend', { data: '', bubbles: true, composed: true }));
          ta.setSelectionRange(Math.max(0, ta.value.length - 'secret'.length), ta.value.length);
          document.execCommand('insertText', false, 'Secret words.');
        }, how);
        await host('end');
        await rest;
        await expect(shown(f)).toHaveCount(0);
        await reconnect(page, RES.termA);
        await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
        await passes(QUIET);
        await activateFrame(page, f, { tap: true });
        await f.locator('.xterm').tap();
        await page.keyboard.press('b');
        await sent(t0, 'b', 'the next session');
      });
    }
  });
});

test.describe('an iPhone', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (README, Skips)');
  test.use(phone);

  test('the builds of iOS that rewrite by composing: once, as they ended', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'compositions are driven through the DevTools protocol');
    const f = await shell(page);
    const cdp = await page.context().newCDPSession(page);
    const t0 = Date.now();
    const composes = (text: string) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    for (const [first, final] of [['Te', 'Test one two.'], [' Th', ' Then three.']] as const) {
      await page.keyboard.insertText(first);
      await f.evaluate((first) => {
        const ta = document.activeElement as HTMLTextAreaElement;
        ta.setSelectionRange(ta.value.length - first.length, ta.value.length);
        document.execCommand('delete');
      }, first);
      await composes('test');
      await composes('test one to');
      await composes('');
      await page.keyboard.insertText(final);
    }
    await holds(f, t0, 'Test one two. Then three.');
    await page.keyboard.press('Enter');
    await sent(t0, 'Test one two. Then three.\r', 'composed dictation');
  });

  test('a key is sent in its own event, as with no dictation, and an IME composes as before', async ({ page, browserName }) => {
    const f = await shell(page);
    await f.evaluate(() => {
      const w = window as unknown as { __lemT: { term: { onData(fn: (d: string) => void): void } }; __by: string[] };
      w.__by = [];
      w.__lemT.term.onData((d) => w.__by.push(`${d}:${window.event?.type}`));
    });
    let t0 = Date.now();
    await page.keyboard.type('aB 1');
    await page.keyboard.press('Enter');
    await sent(t0, 'aB 1\r', 'keys');
    expect(await f.evaluate(() => (window as unknown as { __by: string[] }).__by)).toEqual(['a:keydown', 'B:keypress', ' :keypress', '1:keydown', '\r:keydown']);
    if (browserName !== 'chromium') return;
    const cdp: CDPSession = await page.context().newCDPSession(page);
    t0 = Date.now();
    await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '漢' });
    await sent(t0, '漢', 'a composition');
  });
});
