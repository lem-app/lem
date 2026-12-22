// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { originCore } from '@lem/runtime/lem-label.js';
import { decodeLook, encodeLook } from '@/runtime/look-fragment';
import { forgetWorkspaces } from '@/runtime/persist';
import { DEFAULT_PREFS, resetLookStore, savedPrefs, savePrefs } from '@/runtime/term-look';
import {
  captureTabOpen,
  forgetIntents,
  hintKey,
  INTENT_PREFIX,
  isWebKit,
  landUrlOk,
  markDelegated,
  markMoved,
  markOpened,
  mayRestart,
  MOVED_PREFIX,
  MOVED_WATCH_MS,
  openOwnTab,
  parseTabFragment,
  resetTabOpen,
  restartAnswered,
  signInReturn,
  signOutLine,
  SIGN_OUT_LINE,
  startUrl,
  tabLabelFor,
  tabNav,
  tabOpenFor,
  tabOrigin,
  tabPathLabel,
  takeIntent,
  takeIntentKind,
  takeIntentOnce,
  watchMoved,
  withHandover,
  writeIntent,
} from './own-tab';

const LABEL = 'tabcdefghijklmnopqrst';
const OTHER = 'tzyxwvutsrqponmlkjihg';
const I = 'AAAAAAAAAAAAAAAAAAAAAA';
const B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA';
const W = 'CCCCCCCCCCCCCCCCCCCCCA';
const K = `B${'A'.repeat(86)}`;
const N = 'EEEEEEEEEEEEEEEEEEEEEA';
const CODE = 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDA';
const CFG = { originSuffix: 'lemhost.test', originPort: '' };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetLookStore();
});
afterEach(() => {
  resetTabOpen();
  vi.restoreAllMocks();
});

describe('the /tab/ fragment', () => {
  it('takes the shell’s bounce: i and b, and w from a Workspace open, in any order', () => {
    expect(parseTabFragment('')).toEqual({ kind: 'none' });
    expect(parseTabFragment('#')).toEqual({ kind: 'none' });
    expect(parseTabFragment(`#i=${I}&b=${B}`)).toEqual({ kind: 'open', i: I, b: B, w: null });
    expect(parseTabFragment(`#i=${I}&b=${B}&w=${W}`)).toEqual({ kind: 'open', i: I, b: B, w: W });
    expect(parseTabFragment(`#w=${W}&b=${B}&i=${I}`)).toEqual({ kind: 'open', i: I, b: B, w: W });
  });

  it('refuses, whole, a forged fragment: bad shapes, extra or repeated members, markup, encodings', () => {
    const bad = [
      `#i=${I}`,
      `#b=${B}`,
      `#w=${W}`,
      `#i=${I}x&b=${B}`,
      `#i=${I.slice(1)}&b=${B}`,
      `#i=AAAAAAAAAAAAAAAAAAAAAB&b=${B}`, // right length, but its last character's padding bits are set
      `#i=${I}&b=${B.slice(0, 42)}B`, // the same for b
      `#i=${I}&b=${B}&c=${CODE}`,
      `#i=${I}&b=${B}&url=https://evil.test`,
      `#i=${I}&b=${B}&i=${I}`,
      `#i=${I}&b=${B}&`,
      `#i=${I}&b=${B}&w`,
      `#i=%41${I.slice(1)}&b=${B}`,
      `#i=<img src=x onerror=alert(1)>&b=${B}`,
      `#i=${I}&b=${B}&w=<script>`,
      `#I=${I}&b=${B}`,
      `#i=${I}&b=${B}&w=${W}${'&w=x'.repeat(40)}`, // too long
      `#i=${I}&&b=${B}`,
      `#i=${I};b=${B}`,
      `#i= ${I}&b=${B}`,
    ];
    for (const h of bad) expect(parseTabFragment(h).kind, h).toBe('bad');
  });

  it('keeps a well-formed w of a bad fragment, only so its intent can be removed', () => {
    expect(parseTabFragment(`#w=${W}&x=1`)).toEqual({ kind: 'bad', w: W });
    expect(parseTabFragment(`#w=<b>&i=${I}`)).toEqual({ kind: 'bad', w: null });
  });

  it('is read and removed from the address bar, with the query, before anything else; kept in memory only', () => {
    const replaceState = vi.fn();
    const frag = captureTabOpen(
      { pathname: `/tab/${LABEL}`, hash: `#i=${I}&b=${B}`, search: '?x=1' },
      { replaceState },
    );
    expect(frag).toEqual({ kind: 'open', i: I, b: B, w: null });
    expect(replaceState).toHaveBeenCalledWith(null, '', `/tab/${LABEL}`);
    expect(tabOpenFor(`/tab/${LABEL}`).frag).toEqual(frag);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(tabOpenFor(`/tab/${OTHER}`).frag).toEqual({ kind: 'none' });
  });

  it('touches no other page', () => {
    const replaceState = vi.fn();
    expect(captureTabOpen({ pathname: '/i', hash: '#tok', search: '' }, { replaceState })).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe('the /tab/ fragment under Lock', () => {
  it('takes the tab’s key and its n, both or neither, and only with the w of an open from here', () => {
    expect(parseTabFragment(`#i=${I}&b=${B}&w=${W}&k=${K}&n=${N}`)).toEqual({
      kind: 'open',
      i: I,
      b: B,
      w: W,
      lock: { k: K, n: N },
    });
    for (const h of [
      `#i=${I}&b=${B}&k=${K}&n=${N}`,
      `#i=${I}&b=${B}&w=${W}&k=${K}`,
      `#i=${I}&b=${B}&w=${W}&n=${N}`,
      `#i=${I}&b=${B}&w=${W}&k=${K}&n=${N}&k=${K}`,
      `#i=${I}&b=${B}&w=${W}&k=${K}&n=${N}&l=1`,
      `#i=${I}&b=${B}&w=${W}&k=C${K.slice(1)}&n=${N}`,
      `#i=${I}&b=${B}&w=${W}&k=${K}A&n=${N}`,
      `#i=${I}&b=${B}&w=${W}&k=${K}&n=${N}&${'x'.repeat(100)}`,
    ])
      expect(parseTabFragment(h).kind, h).toBe('bad');
  });

  it('takes the word that a machine refused the tab, from a tab with no w', () => {
    expect(parseTabFragment(`#i=${I}&b=${B}&l=1`)).toEqual({
      kind: 'open',
      i: I,
      b: B,
      w: null,
      refused: true,
    });
    for (const h of [`#i=${I}&b=${B}&l=2`, `#i=${I}&b=${B}&w=${W}&l=1`])
      expect(parseTabFragment(h).kind, h).toBe('bad');
  });

  it('asks the tab for a key only beside a w, and names the open whose page it keeps', () => {
    const start = `https://${LABEL}.lemhost.test/__lem/tab/start`;
    expect(startUrl(LABEL, CFG, W, null, { r: null })).toBe(`${start}#w=${W}&k=1`);
    expect(startUrl(LABEL, CFG, W, null, { r: I })).toBe(`${start}#w=${W}&k=1&r=${I}`);
    expect(startUrl(LABEL, CFG, null, null, { r: I })).toBe(start);
  });

  it('answers in the land URL’s fragment, with the tab’s own n', () => {
    expect(withHandover('https://x/land#i=1&c=2', new Uint8Array([1, 2, 3]), N)).toBe(
      `https://x/land#i=1&c=2&d=AQID&n=${N}`,
    );
    expect(withHandover('https://x/land#i=1&c=2', 'off', N)).toBe(`https://x/land#i=1&c=2&o=off&n=${N}`);
    expect(() => withHandover('https://x/land#i=1&c=2', 'off', 'x&d=1')).toThrow();
  });
});

describe('one w, two pages', () => {
  // Both pages read before either removes, as two processes with their own view of storage can.
  function lagging(): Storage {
    const seen = new Map<string, string>();
    return {
      getItem: (k: string) => seen.get(k) ?? localStorage.getItem(k),
      setItem: (k: string, v: string) => seen.set(k, v),
      removeItem: (k: string) => {
        seen.delete(k);
        localStorage.removeItem(k);
      },
    } as unknown as Storage;
  }

  it('take turns: the second finds none', async () => {
    let turn: Promise<unknown> = Promise.resolve();
    const names: string[] = [];
    const locks = {
      request: (name: string, fn: () => unknown) => {
        names.push(name);
        const mine = turn.then(fn);
        turn = mine;
        return mine;
      },
    } as unknown as LockManager;
    const w = writeIntent(localStorage, LABEL, 'u_1', 5) ?? '';
    const got = await Promise.all([
      takeIntentOnce(locks, lagging(), w, LABEL, 'u_1', 6),
      takeIntentOnce(locks, lagging(), w, LABEL, 'u_1', 6),
    ]);
    expect(got).toEqual(['open', 'none']);
    expect(new Set(names).size).toBe(1);
    expect(names).toHaveLength(2);
  });
});

describe('what sign-out says of the tabs', () => {
  const day = (s: number) =>
    new Date(s * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'long' });

  it('is one line: with the last day a tab stays unlocked while that is ahead, else the one of their data', () => {
    expect(signOutLine(localStorage, 1000)).toBeNull();
    markOpened(localStorage);
    expect(signOutLine(localStorage, 1000)).toBe(SIGN_OUT_LINE);
    markDelegated(localStorage, 2_000_000);
    markDelegated(localStorage, 1_000_000);
    expect(signOutLine(localStorage, 1000)).toBe(
      `Apps and terminals you opened in their own tab can stay unlocked in this browser until ${day(2_000_000)}.`,
    );
    expect(signOutLine(localStorage, 2_000_000_000)).toBe(SIGN_OUT_LINE);
  });

  it('outlives what sign-out removes', () => {
    markDelegated(localStorage, 2_000_000);
    forgetWorkspaces(localStorage);
    expect(signOutLine(localStorage, 1000)).toContain('can stay unlocked');
  });
});

describe('the /tab/ path and the sign-in’s return', () => {
  it('names a t label only when it is exactly one', () => {
    expect(tabPathLabel(`/tab/${LABEL}`)).toBe(LABEL);
    for (const p of [
      `/tab/${LABEL}/`,
      `/tab/${LABEL}x`,
      `/tab/a${LABEL.slice(1)}`,
      `/tab/${LABEL.toUpperCase()}`,
      '/tab/',
      `/tabs/${LABEL}`,
    ])
      expect(tabPathLabel(p), p).toBeNull();
  });

  it('a sign-in on a /tab/ page returns to that page only, never to a path an attacker built', () => {
    expect(signInReturn(`/tab/${LABEL}`)).toBe(`/tab/${LABEL}`);
    for (const p of [
      '/tab//evil.test',
      '/tab/..%2F..%2F%2Fevil.test',
      `/tab/${LABEL}/..//evil.test`,
      '/tab/%5C%5Cevil.test',
      '/tab/x',
    ])
      expect(signInReturn(p), p).toBe('/');
    expect(signInReturn('/workspace')).toBe('/workspace');
  });
});

describe('the Workspace’s intent', () => {
  it('is used once, only within 60 s, only for its label and user, only with its w', () => {
    const now = 1_000_000;
    const w = writeIntent(localStorage, LABEL, 'u_1', now);
    expect(w).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
    if (w === null) return;
    expect(localStorage.getItem(INTENT_PREFIX + w)).not.toBeNull();
    expect(takeIntent(localStorage, w, LABEL, 'u_1', now + 1000)).toBe(true);
    expect(takeIntent(localStorage, w, LABEL, 'u_1', now + 1000)).toBe(false);
  });

  it('a stale, wrong-label, wrong-user or future intent skips nothing, and is removed anyway', () => {
    const now = 1_000_000;
    const cases: [string, string, number][] = [
      [LABEL, 'u_1', now + 60_001], // stale
      [OTHER, 'u_1', now + 1],
      [LABEL, 'u_2', now + 1],
      [LABEL, 'u_1', now - 1], // from the future
    ];
    for (const [label, user, at] of cases) {
      const w = writeIntent(localStorage, LABEL, 'u_1', now);
      if (w === null) throw new Error('no intent');
      expect(takeIntent(localStorage, w, label, user, at)).toBe(false);
      expect(localStorage.getItem(INTENT_PREFIX + w)).toBeNull();
    }
  });

  it('a w of any other syntax names no key; a value written by anything else is not an intent', () => {
    localStorage.setItem(`${INTENT_PREFIX}x`, JSON.stringify({ label: LABEL, user: 'u_1', at: 1 }));
    expect(takeIntent(localStorage, 'x', LABEL, 'u_1', 1)).toBe(false);
    expect(localStorage.getItem(`${INTENT_PREFIX}x`)).not.toBeNull();
    localStorage.setItem(INTENT_PREFIX + W, JSON.stringify({ label: LABEL, user: 'u_1', at: 1, extra: 1 }));
    expect(takeIntent(localStorage, W, LABEL, 'u_1', 2)).toBe(false);
    localStorage.setItem(INTENT_PREFIX + W, JSON.stringify({ label: LABEL, user: 'u_1', at: '1' }));
    expect(takeIntent(localStorage, W, LABEL, 'u_1', 2)).toBe(false);
    localStorage.setItem(INTENT_PREFIX + W, 'not json');
    expect(takeIntent(localStorage, W, LABEL, 'u_1', 2)).toBe(false);
  });

  it('keeps few: expired ones go, and the oldest past the bound', () => {
    for (let n = 0; n < 12; n++) writeIntent(localStorage, LABEL, 'u_1', 1_000_000 + n);
    const keys = () => Object.keys(localStorage).filter((k) => k.startsWith(INTENT_PREFIX));
    expect(keys().length).toBe(8);
    writeIntent(localStorage, LABEL, 'u_1', 1_000_000 + 120_000);
    expect(keys().length).toBe(1);
  });

  it('goes at sign-out, and a sign-in (another tab’s load) leaves this user’s', () => {
    writeIntent(localStorage, LABEL, 'u_1');
    localStorage.setItem(hintKey('u_1', 'app_1'), '1');
    forgetWorkspaces(localStorage, 'u_1');
    expect(Object.keys(localStorage).some((k) => k.startsWith(INTENT_PREFIX))).toBe(true);
    expect(localStorage.getItem(hintKey('u_1', 'app_1'))).toBe('1');
    forgetWorkspaces(localStorage);
    expect(Object.keys(localStorage).some((k) => k.startsWith(INTENT_PREFIX))).toBe(false);
    expect(localStorage.getItem(hintKey('u_1', 'app_1'))).toBeNull();
    writeIntent(localStorage, LABEL, 'u_1');
    forgetIntents(localStorage);
    expect(localStorage.length).toBe(0);
  });

  it('opens the shell’s start page with its w and the kept look, no opener, in the click', () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    savePrefs({ ...DEFAULT_PREFS, theme: 'solarized-light' });
    openOwnTab(localStorage, LABEL, 'u_1', { originSuffix: 'lemhost.test', originPort: '8443' }, 5);
    expect(open).toHaveBeenCalledTimes(1);
    const url = open.mock.calls[0]?.[0] ?? '';
    const m =
      /^https:\/\/tabcdefghijklmnopqrst\.lemhost\.test:8443\/__lem\/tab\/start#w=([A-Za-z0-9_-]{22})&look=([A-Za-z0-9_.-]+)$/.exec(
        url,
      );
    expect(m).not.toBeNull();
    expect(takeIntent(localStorage, m?.[1] ?? '', LABEL, 'u_1', 6)).toBe(true);
    expect(decodeLook(m?.[2] ?? '')?.theme).toBe('solarized-light');
  });

  it('an intent that moves a pane says so, and only as move: true', () => {
    const w = writeIntent(localStorage, LABEL, 'u_1', 5, true) ?? '';
    expect(takeIntentKind(localStorage, w, LABEL, 'u_1', 6)).toBe('move');
    const v = writeIntent(localStorage, LABEL, 'u_1', 5) ?? '';
    expect(takeIntentKind(localStorage, v, LABEL, 'u_1', 6)).toBe('open');
    expect(takeIntentKind(localStorage, W, LABEL, 'u_1', 6)).toBe('none');
    for (const move of [false, 'yes', 1, null]) {
      localStorage.setItem(INTENT_PREFIX + W, JSON.stringify({ label: LABEL, user: 'u_1', at: 5, move }));
      expect(takeIntentKind(localStorage, W, LABEL, 'u_1', 6)).toBe('none');
    }
    const s = writeIntent(localStorage, LABEL, 'u_1', 5, true) ?? '';
    expect(takeIntentKind(localStorage, s, LABEL, 'u_2', 6)).toBe('none');
  });

  it('a moved mark: only for a w of its syntax; one no page took goes with the next intent past its wait, and at sign-out', () => {
    const marks = () => Object.keys(localStorage).filter((k) => k.startsWith(MOVED_PREFIX));
    markMoved(localStorage, 'x/../y', 5);
    expect(marks()).toEqual([]);
    markMoved(localStorage, W, 1_000_000);
    expect(localStorage.getItem(MOVED_PREFIX + W)).toBe('1000000');
    writeIntent(localStorage, LABEL, 'u_1', 1_000_000 + MOVED_WATCH_MS);
    expect(marks()).toEqual([`${MOVED_PREFIX}${W}`]);
    writeIntent(localStorage, LABEL, 'u_1', 1_000_000 + MOVED_WATCH_MS + 1);
    expect(marks()).toEqual([]);
    markMoved(localStorage, W);
    forgetIntents(localStorage);
    expect(marks()).toEqual([]);
  });

  it('a move calls moved once for its own w, and stops: the window that never says so moves nothing', () => {
    vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    const say = (key: string, storageArea: Storage = localStorage) =>
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: '1', storageArea }));
    const moved = vi.fn();
    const stop = watchMoved(localStorage, W, moved);
    say(`${MOVED_PREFIX}${I}`);
    say(`${INTENT_PREFIX}${W}`);
    say(`${MOVED_PREFIX}${W}`, sessionStorage);
    window.dispatchEvent(
      new StorageEvent('storage', { key: `${MOVED_PREFIX}${W}`, newValue: null, storageArea: localStorage }),
    );
    expect(moved).not.toHaveBeenCalled();
    say(`${MOVED_PREFIX}${W}`);
    say(`${MOVED_PREFIX}${W}`);
    expect(moved).toHaveBeenCalledTimes(1);
    stop();
    const never = vi.fn();
    watchMoved(localStorage, W, never)();
    say(`${MOVED_PREFIX}${W}`);
    expect(never).not.toHaveBeenCalled();
  });

  it('opens with no w (the confirm page then) where storage refuses', () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    openOwnTab(null, LABEL, 'u_1', CFG);
    expect(open).toHaveBeenCalledWith(
      `https://${LABEL}.lemhost.test/__lem/tab/start#look=${encodeLook(savedPrefs())}`,
    );
  });

  it('the window is opened with noopener and noreferrer', () => {
    const win = vi.spyOn(window, 'open').mockImplementation(() => null);
    tabNav.open(startUrl(LABEL, CFG));
    expect(win).toHaveBeenCalledWith(
      `https://${LABEL}.lemhost.test/__lem/tab/start`,
      '_blank',
      'noopener,noreferrer',
    );
  });
});

describe('the land URL', () => {
  it('is navigated to only when it is exactly this label’s land page with this open’s i', () => {
    const ok = `https://${LABEL}.lemhost.test/__lem/tab/land#i=${I}&c=${CODE}`;
    expect(landUrlOk(ok, LABEL, CFG, I)).toBe(true);
    const bad = [
      `https://${OTHER}.lemhost.test/__lem/tab/land#i=${I}&c=${CODE}`,
      `https://${LABEL}.lemhost.test.evil.test/__lem/tab/land#i=${I}&c=${CODE}`,
      `https://${LABEL}.lemhost.test:444/__lem/tab/land#i=${I}&c=${CODE}`,
      `http://${LABEL}.lemhost.test/__lem/tab/land#i=${I}&c=${CODE}`,
      `https://${LABEL}.lemhost.test/__lem/tab/start#i=${I}&c=${CODE}`,
      `https://${LABEL}.lemhost.test/__lem/tab/land#i=${W}&c=${CODE}`,
      `https://${LABEL}.lemhost.test/__lem/tab/land#i=${I}&c=${CODE}&x=1`,
      `https://${LABEL}.lemhost.test/__lem/tab/land#i=${I}&c=`,
      `https://${LABEL}.lemhost.test/__lem/tab/land?i=${I}&c=${CODE}`,
      'javascript:alert(1)',
    ];
    for (const u of bad) expect(landUrlOk(u, LABEL, CFG, I), u).toBe(false);
    expect(() => tabOrigin('evil.test/x', CFG)).toThrow();
  });
});

describe('the t label', () => {
  it('is the frame’s core with the prefix t', async () => {
    const ids = {
      cpOrigin: 'https://app.lem.test',
      userId: 'u_1',
      machineId: 'm_1',
      resourceId: 'app_01J0000000000000000000000A',
    };
    expect(await tabLabelFor(ids)).toBe(`t${await originCore(ids)}`);
    expect(await tabLabelFor(ids)).toMatch(/^t[a-z2-7]{20}$/);
  });
});

describe('a restart with no fragment', () => {
  it('is sent once; a second for the label before the shell answered is a loop', () => {
    expect(mayRestart(sessionStorage, LABEL, 1000)).toBe(true);
    expect(mayRestart(sessionStorage, LABEL, 2000)).toBe(false);
    expect(mayRestart(sessionStorage, OTHER, 2000)).toBe(true);
    restartAnswered(sessionStorage);
    expect(mayRestart(sessionStorage, LABEL, 3000)).toBe(true);
    expect(mayRestart(sessionStorage, LABEL, 3000 + 15_000)).toBe(true);
  });
});

describe('Safari’s line', () => {
  it('is for WebKit only: Safari and every browser on iOS', () => {
    const safari =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
    const iosChrome =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1';
    const chrome =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
    const edge = `${chrome} Edg/130.0.0.0`;
    const firefox = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0';
    expect(isWebKit(safari)).toBe(true);
    expect(isWebKit(iosChrome)).toBe(true);
    expect(isWebKit(chrome)).toBe(false);
    expect(isWebKit(edge)).toBe(false);
    expect(isWebKit(firefox)).toBe(false);
  });
});
