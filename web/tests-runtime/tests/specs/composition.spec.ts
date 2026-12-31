// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A phrase being composed, and what the page sends in the middle of it: a key of the bar, a paste,
// the focus or the connection going. Chromium composes for real, through the DevTools protocol, as
// Android's keyboard and voice typing do. Firefox and WebKit have no such way in, so there the
// events and the edits of the field are replayed, in the order each engine's source makes them.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, closeConnections, hostLog, open, pressChrome, resourceFrame, setGlobalHooks, signIn, tab } from '../lib/rt.ts';

const typedSince = async (t0: number) =>
  (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');

const types = (t0: number, want: string, what: string) => expect.poll(() => typedSince(t0), { message: what }).toBe(want);

/** Exactly want was typed: a key typed next comes right after it. */
async function typedOnly(page: Page, t0: number, want: string, what: string): Promise<void> {
  await types(t0, want, what);
  await page.keyboard.press('q');
  await types(t0, `${want}q`, what);
}

/**
 * How the events of a composition come.
 * w3c: UI Events, 3.6.6: beforeinput, compositionupdate, the edit, input; compositionend last.
 * chromium: InputMethodController::InsertTextDuringCompositionWithEvents: compositionupdate comes
 * before beforeinput. On Android each edit has a keydown of 229 before it.
 * webkit: Editor::setComposition: the end takes the words out and puts them in again, then
 * compositionend, and the key that ended it comes after that (WebKit 165004).
 * gecko: compositionupdate before beforeinput, and no key of its own. lateInput: with
 * dom.input_events.dispatch_before_compositionend off, the last input comes after compositionend.
 */
const ORDERS = ['w3c', 'chromium', 'webkit', 'gecko', 'lateInput'] as const;
type Order = (typeof ORDERS)[number];

interface Step {
  text: string;
  ends?: boolean;
  /** Pressed in the turn the composition ends. */
  key?: { key: string; keyCode: number };
}

/** The steps, all in one turn of the page. */
const replay = (f: Frame, order: Order, steps: Step[]) =>
  f.evaluate(
    ({ order, steps }) => {
      const w = window as unknown as { __from?: number };
      const ta = document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement;
      const comp = (type: string, data: string) => ta.dispatchEvent(new CompositionEvent(type, { data, bubbles: true, composed: true }));
      const input = (type: string, inputType: string, data: string | null) =>
        ta.dispatchEvent(new InputEvent(type, { inputType, data, isComposing: true, bubbles: true, composed: true }));
      const down = (key: string, keyCode: number, isComposing: boolean) => {
        const e = new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true, composed: true });
        for (const n of ['keyCode', 'which']) Object.defineProperty(e, n, { get: () => keyCode });
        ta.dispatchEvent(e);
      };
      const put = (text: string) => ta.setRangeText(text, Math.min(w.__from ?? 0, ta.value.length), ta.value.length, 'end');
      for (const { text, ends, key } of steps) {
        if (order === 'chromium') down('Unidentified', 229, w.__from !== undefined);
        if (w.__from === undefined) {
          w.__from = ta.value.length;
          comp('compositionstart', '');
        }
        if (ends && order === 'webkit') {
          input('beforeinput', 'deleteCompositionText', null);
          put('');
          input('input', 'deleteCompositionText', null);
          input('beforeinput', 'insertFromComposition', text);
          put(text);
          input('input', 'insertFromComposition', text);
        } else {
          if (order === 'w3c') input('beforeinput', 'insertCompositionText', text);
          comp('compositionupdate', text);
          if (order !== 'w3c') input('beforeinput', 'insertCompositionText', text);
          put(text);
          if (!(ends && order === 'lateInput')) input('input', 'insertCompositionText', text);
        }
        if (!ends) continue;
        delete w.__from;
        comp('compositionend', text);
        if (order === 'lateInput') input('input', 'insertCompositionText', text);
        if (order === 'webkit') down('Process', 229, false);
        if (key !== undefined) down(key.key, key.keyCode, false);
      }
    },
    { order, steps },
  );

interface Ime {
  f: Frame;
  /** The phrase as it is heard or typed so far, each version in place of the last. */
  composes(...texts: string[]): Promise<void>;
  /** Its end. */
  commits(text: string): Promise<void>;
}

async function start(page: Page, browserName: string): Promise<Ime> {
  await page.context().addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'Linux armv8l' }));
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f, { tap: true });
  await focuses(f);
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    return {
      f,
      composes: async (...texts) => {
        for (const text of texts) await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      },
      commits: async (text) => void (await cdp.send('Input.insertText', { text })),
    };
  }
  const order = browserName === 'webkit' ? 'webkit' : 'gecko';
  return {
    f,
    composes: async (...texts) => {
      for (const text of texts) await replay(f, order, [{ text }]);
    },
    commits: (text) => replay(f, order, [{ text, ends: true }]),
  };
}

async function focuses(f: Frame): Promise<void> {
  await f.locator('.xterm').tap();
  await expect.poll(() => f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'))).toBe(true);
}

const presses = (f: Frame, key: string) => f.evaluate((k) => (document.querySelector(`.lem-keybar [data-key="${k}"]`) as HTMLElement).click(), key);

test.use({
  viewport: { width: 390, height: 664 },
  hasTouch: true,
  // Firefox has none.
  isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
});

test('phrase after phrase, then Enter: each once, as it ended', async ({ page, browserName }) => {
  const { composes, commits } = await start(page, browserName);
  const t0 = Date.now();
  await composes('get', 'get stat', 'git status');
  await commits('git status');
  await composes(' dash', ' dash short');
  await commits(' --short');
  await page.keyboard.press('Enter');
  await typedOnly(page, t0, 'git status --short\r', 'two phrases');
});

for (const [name, bytes] of [['tab', '\t'], ['slash', '/']] as const) {
  test(`the bar's ${name} in the middle of a phrase: after its words, and the rest of them after it, once`, async ({ page, browserName }) => {
    const { f, composes, commits } = await start(page, browserName);
    const t0 = Date.now();
    await composes('git', 'git status');
    await presses(f, name);
    await types(t0, `git status${bytes}`, name);
    await composes('get status', 'git status now');
    await expect(f.locator('.composition-view'), 'only what is not sent is shown').toBeVisible();
    await expect(f.locator('.composition-view')).toHaveText(/^ now$/);
    await commits('git status now');
    await types(t0, `git status${bytes} now`, 'the rest');
    await composes(' and');
    await commits(' and then');
    await typedOnly(page, t0, `git status${bytes} now and then`, 'the next phrase');
  });
}

test('a key that does not end the phrase: after its words, and they are not typed again', async ({ page, browserName }) => {
  const { composes, commits } = await start(page, browserName);
  const t0 = Date.now();
  await composes('git', 'git status');
  await page.keyboard.press('Enter');
  await types(t0, 'git status\r', 'Enter');
  // xterm.js emptied the field, and with it what the browser composed.
  await commits('ls');
  await typedOnly(page, t0, 'git status\rls', 'what follows');
});

test('a paste of the page in the middle of a phrase, then another phrase: each once', async ({ page, browserName }) => {
  const { f, composes, commits } = await start(page, browserName);
  const t0 = Date.now();
  await composes('n', 'ni');
  // As a file's path, once its upload ends. The field it empties ends the composition.
  await f.evaluate(() => {
    (window as unknown as { __lemT: { term: { paste(d: string): void } } }).__lemT.term.paste('/tmp/x ');
    delete (window as unknown as { __from?: number }).__from;
  });
  await composes('ha', 'hao');
  await commits('hao');
  await page.keyboard.press('Enter');
  // eslint-disable-next-line no-control-regex
  await expect.poll(async () => (await typedSince(t0)).replace(/\x1b\[20[01]~/g, '')).toBe('ni/tmp/x hao\r');
});

test('the keys going elsewhere in the middle of a phrase: its words are typed, with no Enter', async ({ page, browserName }) => {
  const { f, composes } = await start(page, browserName);
  const t0 = Date.now();
  await composes('git', 'git status');
  await pressChrome(page);
  await types(t0, 'git status', 'a press outside');
  await activateFrame(page, f, { tap: true });
  await focuses(f);
  await typedOnly(page, t0, 'git status', 'back in the terminal');
});

test('a connection that drops in the middle of a phrase: a note says its words were not typed', async ({ page, browserName }) => {
  const { f, composes, commits } = await start(page, browserName);
  const t0 = Date.now();
  await composes('git', 'git status');
  // The next connection takes a while.
  await setGlobalHooks(['signal-5000']);
  try {
    await closeConnections(page);
    await expect(tab(page, RES.termA)).not.toHaveAttribute('data-status', 'open');
    await commits('git status');
    await expect(f.locator('body')).toContainText('The last words were not typed: the connection was lost.');
  } finally {
    await setGlobalHooks([]);
  }
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  expect(await typedSince(t0), 'typed by the reconnect').toBe('');
});

for (const order of ORDERS) {
  test(`events in the order of ${order}: a syllable that begins as another ends, the bar, and a key in the turn of the end`, async ({ page, browserName }) => {
    const { f } = await start(page, browserName);
    const t0 = Date.now();
    await replay(f, order, [{ text: '' }]);
    await presses(f, 'slash');
    await types(t0, '/', 'the bar before the first syllable');
    await replay(f, order, [{ text: 'ㅎ' }]);
    await replay(f, order, [{ text: '하' }]);
    await replay(f, order, [{ text: '한', ends: true }, { text: 'ㄱ' }]);
    await replay(f, order, [{ text: '글' }]);
    await types(t0, '/한', 'the first syllable');
    await presses(f, 'slash');
    await types(t0, '/한글/', 'the bar');
    await replay(f, order, [{ text: '글', ends: true }, { text: '日' }]);
    await presses(f, 'slash');
    await types(t0, '/한글/日/', 'the bar again');
    await replay(f, order, [{ text: '日', ends: true }]);
    await replay(f, order, [{ text: 'に' }]);
    await replay(f, order, [{ text: '日本', ends: true, key: { key: 'Enter', keyCode: 13 } }]);
    await typedOnly(page, t0, '/한글/日/日本\r', 'a key in the turn of the end');
  });
}

test('xterm.js has what it composes by, under the names used', async ({ page, browserName }) => {
  const { f } = await start(page, browserName);
  const has = await f.evaluate(() => {
    const h = (window as unknown as { __lemT: { term: { _core?: { _compositionHelper?: Record<string, unknown> } } } }).__lemT.term._core?._compositionHelper;
    return [h?._isComposing, h?._isSendingComposition];
  });
  expect(has, '_compositionHelper._isComposing and ._isSendingComposition').toEqual([false, false]);
});
