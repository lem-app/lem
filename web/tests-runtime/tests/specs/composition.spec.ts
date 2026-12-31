// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A phrase being composed, and what the page sends in the middle of it: a key of the bar, a paste,
// the focus or the connection going. Chromium composes for real, through the DevTools protocol, as
// Android's keyboard and voice typing do. Firefox and WebKit have no such way in, so there the
// events and the edits of the field are replayed, in the order each engine's source makes them.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { STORY, agent, layoutButton, view } from '../lib/agent.ts';
import {
  HOST_API, RES, activateFrame, closeConnections, hostLog, open, pressChrome, reconnect, resourceFrame, setGlobalHooks, signIn, tab,
} from '../lib/rt.ts';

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
  /** None: the browser ends the composition with the words as they are, if there still is one. */
  text?: string;
  ends?: boolean;
  /** Pressed in the same turn. */
  key?: { key: string; keyCode: number };
}

/** The steps, all in one turn of the page. */
const replay = (f: Frame, order: Order, steps: Step[]) =>
  f.evaluate(
    ({ order, steps }) => {
      const w = window as unknown as { __from?: number; __shown?: string };
      const ta = document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement;
      const comp = (type: string, data: string) => ta.dispatchEvent(new CompositionEvent(type, { data, bubbles: true, composed: true }));
      const input = (type: string, inputType: string, data: string | null) =>
        ta.dispatchEvent(new InputEvent(type, { inputType, data, isComposing: true, bubbles: true, composed: true }));
      const down = (key: string, keyCode: number, isComposing: boolean) => {
        const e = new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true, composed: true });
        for (const n of ['keyCode', 'which']) Object.defineProperty(e, n, { get: () => keyCode });
        ta.dispatchEvent(e);
      };
      const put = (text: string) => {
        ta.setRangeText(text, w.__from ?? 0, ta.value.length, 'end');
        w.__shown = ta.value;
      };
      // No engine composes on in a field whose text the page replaced.
      if (ta.value !== w.__shown || ta.value === '') delete w.__from;
      for (const { text, ends, key } of steps) {
        if (text === undefined) {
          if (w.__from !== undefined) comp('compositionend', ta.value.slice(w.__from));
          delete w.__from;
          continue;
        }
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
        if (ends) {
          delete w.__from;
          comp('compositionend', text);
          if (order === 'lateInput') input('input', 'insertCompositionText', text);
          if (order === 'webkit') down('Process', 229, false);
        }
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

const NOT_TYPED = 'The last words were not typed.';

/** The page puts text in itself, as a file's path once its upload ends. */
const puts = (f: Frame, text: string) =>
  f.evaluate((t) => (window as unknown as { __lemT: { term: { paste(d: string): void } } }).__lemT.term.paste(t), text);

/** The user pastes, by the keyboard's or the browser's own menu. */
const pastes = (f: Frame, text: string) =>
  f.evaluate((t) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true }));
  }, text);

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
  test(`the bar's ${name} in the middle of a phrase: its words, then the key, each once, and a new phrase after it`, async ({ page, browserName }) => {
    const { f, composes, commits } = await start(page, browserName);
    const t0 = Date.now();
    await composes('git', 'git status');
    await presses(f, name);
    await types(t0, `git status${bytes}`, name);
    await expect(f.locator('.composition-view'), 'the words are still shown as composed').toBeHidden();
    await composes(' no', ' now');
    await commits(' now');
    await typedOnly(page, t0, `git status${bytes} now`, 'the next phrase');
  });
}

for (const [key, bytes] of [['ArrowRight', '\x1b[C'], ['Enter', '\r'], ['Control+c', '\x03']] as const) {
  test(`${key} in the middle of a phrase, then keys: each once, in order`, async ({ page, browserName }) => {
    const { composes } = await start(page, browserName);
    const t0 = Date.now();
    await composes('git', 'git status');
    await page.keyboard.press(key);
    await types(t0, `git status${bytes}`, key);
    for (const k of ['A', 'b', 'C', 'd', 'Space', 'e']) await page.keyboard.press(k);
    await typedOnly(page, t0, `git status${bytes}AbCd e`, 'the keys after it');
  });
}

for (const key of ['tab', 'right'] as const) {
  test(`the bar's ${key}, and the browser then ends the phrase: its words are not typed again`, async ({ page, browserName }) => {
    const { f } = await start(page, browserName);
    const t0 = Date.now();
    await replay(f, 'chromium', [{ text: 'git' }, { text: 'git status' }]);
    await presses(f, key);
    await replay(f, 'chromium', [{}]);
    await typedOnly(page, t0, `git status${key === 'tab' ? '\t' : '\x1b[C'}`, key);
  });
}

for (const [what, shown, later] of [
  ['Chinese', 'ni hao', '你好'],
  ['Japanese', 'にほんご', '日本語です'],
  ['fewer words', 'twenty five', '25 files'],
  ['more words', 'foobar', 'foo bar baz'],
  ['a shorter word', 'src', 's'],
  ['marks', '...', '… ls'],
] as const) {
  test(`${what}: a phrase is typed as it is shown when the bar is pressed, and what is composed after is new, all of it typed`, async ({ page, browserName }) => {
    const { f, composes, commits } = await start(page, browserName);
    const t0 = Date.now();
    await composes(shown);
    await presses(f, 'slash');
    await types(t0, `${shown}/`, 'the bar');
    await composes(later);
    await commits(later);
    await typedOnly(page, t0, `${shown}/${later}`, 'the next phrase');
  });
}

test('Backspace after the bar cut a phrase takes the last character typed', async ({ page, browserName }) => {
  const { f, composes } = await start(page, browserName);
  const t0 = Date.now();
  await composes('src');
  await presses(f, 'slash');
  await page.keyboard.press('Backspace');
  await typedOnly(page, t0, 'src/\x7f', 'Backspace');
});

test("the bar's ctrl in the middle of a phrase is for the next key, not for its words", async ({ page, browserName }) => {
  const { f, composes } = await start(page, browserName);
  const t0 = Date.now();
  await composes('d');
  await presses(f, 'ctrl');
  await types(t0, 'd', 'the letter composed');
  await puts(f, '/tmp/x ');
  // eslint-disable-next-line no-control-regex
  await expect.poll(async () => (await typedSince(t0)).replace(/\x1b\[20[01]~/g, '')).toBe('d/tmp/x ');
  await presses(f, 'ctrl');
  const t1 = Date.now();
  await page.keyboard.press('c');
  await typedOnly(page, t1, '\x03', 'the next key');
});

for (const [who, paste] of [['the page puts in', puts], ['the user pastes', pastes]] as const) {
  test(`text ${who} in the middle of a phrase, then another phrase: each once`, async ({ page, browserName }) => {
    test.skip(paste === pastes && browserName === 'firefox', 'Firefox ignores clipboardData on a synthetic paste event');
    const { f, composes, commits } = await start(page, browserName);
    const t0 = Date.now();
    await composes('n', 'ni');
    await paste(f, '/tmp/x ');
    await composes('ha', 'hao');
    await commits('hao');
    await page.keyboard.press('Enter');
    // eslint-disable-next-line no-control-regex
    await expect.poll(async () => (await typedSince(t0)).replace(/\x1b\[20[01]~/g, '')).toBe('ni/tmp/x hao\r');
  });
}

test('the keys going elsewhere in the middle of a phrase: its words are typed, with no Enter', async ({ page, browserName }) => {
  const { f, composes } = await start(page, browserName);
  const t0 = Date.now();
  await composes('git', 'git status\n');
  await pressChrome(page);
  await types(t0, 'git status ', 'a press outside');
  await activateFrame(page, f, { tap: true });
  await focuses(f);
  await typedOnly(page, t0, 'git status ', 'back in the terminal');
});

for (const then of ['it ends', 'the keys go elsewhere'] as const) {
  test(`a connection that drops in the middle of a phrase, and ${then}: a note says its words were not typed`, async ({ page, browserName }) => {
    const { f, composes, commits } = await start(page, browserName);
    const t0 = Date.now();
    await composes('git', 'git status');
    // The next connection takes a while.
    await setGlobalHooks(['signal-5000']);
    try {
      await closeConnections(page);
      await expect(tab(page, RES.termA)).not.toHaveAttribute('data-status', 'open');
      if (then === 'it ends') await commits('git status');
      else await f.evaluate(() => (document.activeElement as HTMLElement).blur());
      await expect(f.locator('.lem-note')).toHaveText(NOT_TYPED);
    } finally {
      await setGlobalHooks([]);
    }
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
    await activateFrame(page, f, { tap: true });
    await focuses(f);
    await typedOnly(page, t0, '', 'the reconnected terminal');
  });
}

test.describe('a session that ends', () => {
  const host = async (what: string) => expect((await fetch(`${HOST_API}/snapshot?do=${what}`)).status).toBe(200);
  test.beforeEach(() => host('on'));
  test.afterEach(() => host('off'));

  test('in the middle of a phrase: a note says its words were not typed, and the next session gets none of them', async ({ page, browserName }) => {
    const { f, composes } = await start(page, browserName);
    const t0 = Date.now();
    await composes('sec', 'secret');
    await host('end');
    await expect(f.locator('.lem-note')).toHaveText('The session ended before the last words were typed.');
    await reconnect(page, RES.termA);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
    await activateFrame(page, f, { tap: true });
    await focuses(f);
    await typedOnly(page, t0, '', 'the next session');
  });
});

test.describe('the Agent view', () => {
  test.beforeEach(() => agent.on());
  test.afterEach(() => agent.off());

  test('opened in the middle of a phrase: a note says its words were not typed', async ({ page, browserName }) => {
    const { f, composes } = await start(page, browserName);
    await agent.session();
    await agent.say(...STORY);
    await expect(f.locator('body')).toHaveAttribute('data-agent', 'terminal');
    const t0 = Date.now();
    await composes('git', 'git status');
    await layoutButton(f, 'Agent').click();
    await expect(view(f)).toBeVisible();
    await expect(f.locator('.lem-note')).toHaveText(NOT_TYPED);
    expect(await typedSince(t0)).toBe('');
  });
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
    await replay(f, order, [{ text: '日' }, { text: '日本', ends: true, key: { key: 'ArrowRight', keyCode: 39 } }]);
    await replay(f, order, [{ text: 'に', ends: true }, { text: 'ほ', key: { key: 'Enter', keyCode: 13 } }]);
    await typedOnly(page, t0, '/한글/日本\x1b[Cにほ\r', 'a key in the turn of the end');
  });
}
