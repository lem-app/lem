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

// The focus guard (ADR-0015 §6, docs/adr/0015-implementation-notes.md §1).
// In jsdom a frame's focus() fires no event the guard reads (no window blur
// for a frame), as a move from frame to frame does in a browser (M-4): what
// it sees, it sees by its reads every POLL_MS. Pointer events are plain
// MouseEvents here (jsdom has no PointerEvent): a mouse's.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FocusGuard,
  GIVE_MS,
  markGiven,
  POLL_MS,
  RETAKE_AT,
  SETTLE_MS,
  STRIKE_MS,
  type Strike,
} from './focus-guard';

interface World {
  guard: FocusGuard;
  term: HTMLIFrameElement;
  app: HTMLIFrameElement;
  hiddenApp: HTMLIFrameElement;
  other: HTMLIFrameElement;
  button: HTMLButtonElement;
  home: HTMLElement;
  strikes: Strike[];
  stop: () => void;
}

let world: World | null = null;

function frame(title: string): HTMLIFrameElement {
  const el = document.createElement('iframe');
  el.title = title;
  document.body.appendChild(el);
  return el;
}

/** Shown on screen, as far as homeElement's check goes. */
function onScreen(el: HTMLElement): void {
  Object.defineProperty(el, 'getClientRects', { value: () => [{}], configurable: true });
}

function setup({ arrangement = 'a' } = {}): World {
  const term = frame('Terminal: shell');
  const app = frame('App: hostile');
  const other = frame('App: other');
  const hiddenApp = frame('App: hidden');
  const button = document.createElement('button');
  button.textContent = 'a D button';
  document.body.appendChild(button);
  onScreen(button);
  const home = document.createElement('section');
  home.tabIndex = -1;
  document.body.appendChild(home);
  const strikes: Strike[] = [];
  const guard = new FocusGuard(document, { onStrike: (s) => strikes.push(s), home: () => home }, () =>
    Date.now(),
  );
  const stop = guard.start();
  guard.setFrames(
    [
      { id: 'term', el: term, shown: true },
      { id: 'app', el: app, shown: true },
      { id: 'other', el: other, shown: true },
      { id: 'hidden', el: hiddenApp, shown: false },
    ],
    arrangement,
  );
  world = { guard, term, app, hiddenApp, other, button, home, strikes, stop };
  return world;
}

const pointer = (type: string, el: Element, pointerType = 'mouse') => {
  const e = new MouseEvent(type, { bubbles: true });
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  el.dispatchEvent(e);
};

/** The user's click into a frame, as D sees it: the pointer crossing into
 * its element, then the keys there. */
function clickInto(el: HTMLIFrameElement): void {
  pointer('pointerover', el);
  el.focus();
  vi.advanceTimersByTime(POLL_MS);
}

/** The pointer leaves a frame for D's chrome (and rests there). */
function pointerToD(w: World, from: HTMLIFrameElement): void {
  pointer('pointerout', from);
  pointer('pointerover', w.button);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  // Past SETTLE_MS from setFrames, so pointer crossings count.
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  world?.stop();
  world = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTime(SETTLE_MS);

describe('a frame that is not shown', () => {
  it('[secure] taking the keys from D loses them at once, to the D element the user had', () => {
    const w = setup();
    settle();
    pointer('pointerdown', w.button);
    w.button.focus();
    w.hiddenApp.focus();
    expect(document.activeElement, 'before the read').toBe(w.hiddenApp);
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement, '[secure] the hidden frame kept the keys').toBe(w.button);
    expect(w.strikes).toEqual([{ frame: 'hidden', count: 1, chosen: null, closes: false }]);
  });

  it('[secure] taking them from the terminal the user types in: they go to the Workspace, never a D button', () => {
    const w = setup();
    settle();
    // A D button the user pressed before: the next Enter typed for the
    // terminal must not press it.
    pointer('pointerdown', w.button);
    w.button.focus();
    clickInto(w.term);
    w.hiddenApp.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement, '[secure] the hidden frame kept the keys, or a button has them').toBe(
      w.home,
    );
    expect(w.strikes).toEqual([{ frame: 'hidden', count: 1, chosen: 'term', closes: false }]);
  });

  it('[secure] is struck even when the pointer is over nothing known (a touch, or no crossing seen)', () => {
    const w = setup();
    w.term.focus();
    vi.advanceTimersByTime(POLL_MS);
    pointer('pointerdown', w.button, 'touch');
    w.hiddenApp.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement, '[secure] the hidden frame kept the keys').not.toBe(w.hiddenApp);
    expect(w.strikes.map((s) => s.frame)).toEqual(['hidden']);
  });

  it('D gives the keys nowhere it cannot: no D element, no home, the frame is blurred', () => {
    const w = setup();
    w.guard.hooks = { ...w.guard.hooks, home: () => null };
    w.hiddenApp.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement).not.toBe(w.hiddenApp);
  });

  it('[secure] with no Workspace drawn (another page) and a frame element whose blur() leaves it the keys (WebKit): D’s body has them, no strike', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    w.guard.hooks = { ...w.guard.hooks, home: () => null };
    vi.spyOn(w.term, 'blur').mockImplementation(() => {});
    w.guard.setFrames(
      [
        { id: 'term', el: w.term, shown: false },
        { id: 'app', el: w.app, shown: false },
      ],
      'away',
    );
    expect(document.activeElement, '[secure] the hidden terminal kept the keys').toBe(document.body);
    vi.advanceTimersByTime(POLL_MS * 5);
    expect(w.strikes, 'the user’s own leaving is no strike').toEqual([]);
  });

  it('[secure] the pane the user typed in, hidden by no act of theirs: the keys go to the Workspace, never a button; no strike', () => {
    const w = setup();
    settle();
    // The user pressed a D button before (Enter typed for the terminal
    // must not press it).
    pointer('pointerdown', w.button);
    w.button.focus();
    clickInto(w.term);
    w.guard.setFrames(
      [
        { id: 'term', el: w.term, shown: false },
        { id: 'app', el: w.app, shown: true },
      ],
      'b',
    );
    expect(document.activeElement).toBe(w.home);
    expect(w.strikes).toEqual([]);
  });
});

describe('a shown frame', () => {
  it('[secure] taking the keys from the frame the user chose, the pointer not over it: D takes them', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    // The pointer rests over the terminal; the app takes the keys.
    w.app.focus();
    expect(w.guard.holder, 'the ring follows the keys').toBe('term');
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement, '[secure] the app kept the keys').toBe(w.home);
    expect(w.guard.holder).toBeNull();
    expect(w.strikes).toEqual([{ frame: 'app', count: 1, chosen: 'term', closes: false }]);
    // Still the user's choice: their click back into it is theirs.
    pointer('pointerout', w.app);
    clickInto(w.term);
    expect(document.activeElement).toBe(w.term);
    expect(w.strikes).toHaveLength(1);
  });

  it('[secure] with the pointer over D: into D, never into a frame', () => {
    const w = setup();
    settle();
    // The user types in the app (the second frame of three).
    clickInto(w.app);
    pointerToD(w, w.app);
    // A frame pushes the keys into another (top.frames[i].focus()).
    const focusApp = vi.spyOn(w.app, 'focus');
    const focusTerm = vi.spyOn(w.term, 'focus');
    w.other.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement, '[secure] the keys stayed in a frame').toBe(w.home);
    expect(focusApp, '[secure] D focused a frame').not.toHaveBeenCalled();
    expect(focusTerm, '[secure] D focused a frame').not.toHaveBeenCalled();
    expect(w.strikes[0]).toMatchObject({ frame: 'other', chosen: 'app' });
  });

  it('[secure] two steps (top.focus(), then its own focus) are one: struck', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    // top.focus(): the keys to D's body, no act of the user's in D.
    w.term.blur();
    vi.advanceTimersByTime(POLL_MS * 3);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement, '[secure] the app kept the keys').toBe(w.home);
    expect(w.strikes.map((s) => s.frame)).toEqual(['app']);
  });

  it('[secure] a D element taking the keys with no press or key in D chooses nothing (WebKit, on a frame’s focus())', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    pointerToD(w, w.term);
    // On the way into the app's frame, WebKit puts the keys on D's last
    // element first.
    vi.advanceTimersByTime(GIVE_MS);
    w.button.focus();
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement, '[secure] the app kept the keys').toBe(w.home);
    expect(w.strikes.map((s) => s.frame)).toEqual(['app']);
  });

  it('Tab in D to a D element, then into a frame: the user’s', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    pointerToD(w, w.term);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    w.button.focus();
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement).toBe(w.app);
    expect(w.strikes).toEqual([]);
  });

  it('a click into it (the pointer crossed into it) is the user’s: no strike', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    pointer('pointerout', w.term);
    clickInto(w.app);
    expect(document.activeElement).toBe(w.app);
    expect(w.guard.holder).toBe('app');
    expect(w.strikes).toEqual([]);
  });

  it('residual: a frame under a resting pointer that takes the keys looks like a click', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    pointer('pointerout', w.term);
    pointer('pointerover', w.app);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement).toBe(w.app);
    expect(w.strikes).toEqual([]);
  });

  it('D’s own focus call (markGiven) is the user’s act, for GIVE_MS', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    pointerToD(w, w.term);
    markGiven(w.app, Date.now());
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement).toBe(w.app);
    expect(w.strikes).toEqual([]);
    // Later, a give long past counts for nothing.
    clickInto(w.term);
    pointerToD(w, w.term);
    markGiven(w.other, Date.now() - GIVE_MS);
    w.other.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement).toBe(w.home);
  });

  it('with the keys D’s (a press in D), the frame that takes them is the one chosen', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    pointerToD(w, w.term);
    pointer('pointerdown', w.button);
    w.button.focus();
    // An app focusing its field as it loads.
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement).toBe(w.app);
    expect(w.strikes).toEqual([]);
  });

  it('pointer knowledge counts only once a crossing was seen, not one a layout change made', () => {
    const w = setup({ arrangement: 'x' });
    // Every crossing so far came within SETTLE_MS of the frames moving.
    pointer('pointerover', w.term);
    w.term.focus();
    vi.advanceTimersByTime(POLL_MS);
    pointer('pointerout', w.term);
    pointer('pointerover', w.button);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement, 'unproven: taken to be a click').toBe(w.app);
    expect(w.strikes).toEqual([]);
  });

  it('a touch press in D leaves the pointer unknown: a tap into a frame is not struck', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    pointerToD(w, w.term);
    pointer('pointerdown', w.button, 'touch');
    w.term.focus();
    vi.advanceTimersByTime(POLL_MS);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement).toBe(w.app);
    expect(w.strikes).toEqual([]);
  });
});

describe('strikes', () => {
  it('[secure] the third within STRIKE_MS closes the tab; never a fight', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    for (let i = 0; i < 3; i++) {
      w.app.focus();
      vi.advanceTimersByTime(POLL_MS);
      expect(document.activeElement).toBe(w.home);
    }
    expect(w.strikes.map((s) => [s.count, s.closes])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
  });

  it('[secure] a frame taking the keys from D: read after the blur, not inside it (a focus() there is undone)', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    w.app.focus();
    const home = vi.spyOn(w.home, 'focus');
    window.dispatchEvent(new Event('blur'));
    expect(home, '[secure] D took the keys back inside the blur').not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(home).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(w.home);
  });

  it('[secure] after a strike, D takes the keys off its element and on again, while it still names it', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement).toBe(w.home);
    // The app's move lands after D's focus() (Chromium): D's document
    // still names the Workspace, and a focus() of it would do nothing.
    const blur = vi.spyOn(w.home, 'blur');
    const focus = vi.spyOn(w.home, 'focus');
    vi.advanceTimersByTime(Math.max(...RETAKE_AT));
    expect(blur, '[secure] D did not take the keys off its element').toHaveBeenCalledTimes(RETAKE_AT.length);
    expect(focus, '[secure] D did not take the keys again').toHaveBeenCalledTimes(RETAKE_AT.length);
    expect(document.activeElement).toBe(w.home);
    expect(w.strikes, 'no act of the user’s, no strike').toHaveLength(1);
  });

  it('the re-takes stop once the user moves the keys', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    pointer('pointerout', w.app);
    clickInto(w.term);
    const focus = vi.spyOn(w.home, 'focus');
    vi.advanceTimersByTime(Math.max(...RETAKE_AT));
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(w.term);
  });

  it('strikes older than STRIKE_MS are forgotten', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    vi.advanceTimersByTime(STRIKE_MS);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(w.strikes.map((s) => s.count)).toEqual([1, 2, 1]);
  });
});

describe('the reads', () => {
  it('[secure] a move from frame to frame is read within POLL_MS, with no event at all', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS - 1);
    expect(document.activeElement).toBe(w.app);
    vi.advanceTimersByTime(1);
    expect(document.activeElement).toBe(w.home);
  });

  it('stop while the document is hidden, and read again as it shows', () => {
    const w = setup();
    settle();
    clickInto(w.term);
    const vis = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS * 10);
    expect(document.activeElement, 'not read while hidden').toBe(w.app);
    vis.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(document.activeElement).toBe(w.home);
  });

  it('stop while a D element has the keys in a focused window; its blur reads at once', () => {
    const w = setup();
    pointer('pointerdown', w.button);
    w.button.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(vi.getTimerCount(), 'no reads while D has the keys').toBe(0);
    w.hiddenApp.focus();
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(w.button);
    expect(w.strikes.map((s) => s.frame)).toEqual(['hidden']);
  });

  it('the holder follows the keys: the ring', () => {
    const w = setup();
    settle();
    const seen: (string | null)[] = [];
    w.guard.subscribe(() => seen.push(w.guard.holder));
    clickInto(w.term);
    pointer('pointerout', w.term);
    clickInto(w.app);
    w.button.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(seen).toEqual(['term', 'app', null]);
  });
});
