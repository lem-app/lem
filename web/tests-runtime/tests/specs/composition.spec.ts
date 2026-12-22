// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A phrase being composed, and what the page sends in the middle of it: a key of the bar, a paste,
// the focus or the connection going. Chromium composes for real, through the DevTools protocol, as
// Android's keyboard and voice typing do; Firefox and WebKit have no such way in, so there the
// events and the edits of the field are made as each engine makes them.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, closeConnections, hostLog, open, pressChrome, resourceFrame, setGlobalHooks, signIn, tab } from '../lib/rt.ts';

const typedSince = async (t0: number) =>
  (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');

async function sent(t0: number, want: string, what: string): Promise<void> {
  await expect.poll(() => typedSince(t0), { message: what }).toBe(want);
  // wait-ok: that nothing more is sent has no event to wait for
  await new Promise((r) => setTimeout(r, 400));
  expect(JSON.stringify(await typedSince(t0)), what).toBe(JSON.stringify(want));
}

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
  await f.locator('.xterm').tap();
  await expect.poll(() => f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'))).toBe(true);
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
  const step = (text: string, ends: boolean) =>
    f.evaluate(
      ({ text, ends }) => {
        const w = window as unknown as { __from?: number };
        const ta = document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement;
        const comp = (type: string, data: string) => ta.dispatchEvent(new CompositionEvent(type, { data, bubbles: true, composed: true }));
        if (w.__from === undefined) {
          w.__from = ta.value.length;
          comp('compositionstart', '');
        }
        comp('compositionupdate', text);
        const edit = { inputType: 'insertCompositionText', data: text, isComposing: true, bubbles: true, composed: true };
        ta.dispatchEvent(new InputEvent('beforeinput', edit));
        ta.setRangeText(text, Math.min(w.__from, ta.value.length), ta.value.length, 'end');
        ta.dispatchEvent(new InputEvent('input', edit));
        if (!ends) return;
        delete w.__from;
        comp('compositionend', text);
      },
      { text, ends },
    );
  return {
    f,
    composes: async (...texts) => {
      for (const text of texts) await step(text, false);
    },
    commits: (text) => step(text, true),
  };
}

const presses = (f: Frame, key: string) => f.evaluate((k) => (document.querySelector(`.lem-keybar [data-key="${k}"]`) as HTMLElement).click(), key);

test.use({
  viewport: { width: 390, height: 664 },
  hasTouch: true,
  // Firefox has none.
  isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
});

test('phrase after phrase, then Enter: as before, each once, as it ended', async ({ page, browserName }) => {
  const { composes, commits } = await start(page, browserName);
  const t0 = Date.now();
  await composes('get', 'get stat', 'git status');
  await commits('git status');
  await composes(' dash', ' dash short');
  await commits(' --short');
  await page.keyboard.press('Enter');
  await sent(t0, 'git status --short\r', 'two phrases');
});

for (const [name, bytes] of [['tab', '\t'], ['slash', '/']] as const) {
  test(`the bar's ${name} in the middle of a phrase: after its words, and the rest of them after it, once`, async ({ page, browserName }) => {
    const { f, composes, commits } = await start(page, browserName);
    const t0 = Date.now();
    await composes('git', 'git status');
    await presses(f, name);
    await expect.poll(() => typedSince(t0)).toBe(`git status${bytes}`);
    await composes('get status', 'git status now');
    await commits('git status now');
    await sent(t0, `git status${bytes} now`, name);
    await composes(' and');
    await commits(' and then');
    await sent(t0, `git status${bytes} now and then`, 'the next phrase');
  });
}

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
  const { composes } = await start(page, browserName);
  const t0 = Date.now();
  await composes('git', 'git status');
  await pressChrome(page);
  await sent(t0, 'git status', 'a press outside');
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
    await expect(f.locator('body')).toContainText('The connection dropped before the words were typed.');
  } finally {
    await setGlobalHooks([]);
  }
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  expect(await typedSince(t0), 'typed by the reconnect').toBe('');
});

test('xterm.js has what sends a composition early, under the names used', async ({ page, browserName }) => {
  const { f } = await start(page, browserName);
  const has = await f.evaluate(() => {
    const h = (window as unknown as { __lemT: { term: { _core?: { _compositionHelper?: { keydown?: unknown; _compositionPosition?: { end?: unknown } } } } } }).__lemT.term._core?._compositionHelper;
    return [typeof h?.keydown, typeof h?._compositionPosition?.end];
  });
  expect(has, '_compositionHelper.keydown and ._compositionPosition.end').toEqual(['function', 'number']);
});
