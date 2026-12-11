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
// it sees, it sees by its reads every POLL_MS.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AWAY_POLL_MS,
  FocusGuard,
  GIVE_MS,
  HUSH_MS,
  HIDE_MS,
  LAND_MS,
  LEAVE_MS,
  keysBack,
  markGiven,
  POLL_MS,
  RETAKE_AT,
  STRIKE_MS,
  STRIKES,
  SWALLOW_MAX_MS,
  SWALLOW_MS,
  type GuardFrame,
  type Strike,
} from './focus-guard';

interface World {
  guard: FocusGuard;
  term: HTMLIFrameElement;
  app: HTMLIFrameElement;
  hiddenApp: HTMLIFrameElement;
  other: HTMLIFrameElement;
  button: HTMLButtonElement;
  field: HTMLInputElement;
  home: HTMLElement;
  strikes: Strike[];
  /** The frames D armed again (hooks.rearm). */
  rearms: string[];
  /** D's own gives the guard asked for (hooks.give). */
  gives: string[];
  /** The keys taken back as a shown frame stopped being shown (hooks.moved). */
  moves: [string, boolean][];
  /** How many times the user was seen going to a field of D's (hooks.userField). */
  fields: () => number;
  frames: GuardFrame[];
  stop: () => void;
}

let world: World | null = null;
let focused = true;

function frame(title: string): HTMLIFrameElement {
  const el = document.createElement('iframe');
  el.title = title;
  document.body.appendChild(el);
  return el;
}

/** Drawn, as far as the guard's check goes. */
function onScreen(el: HTMLElement): void {
  Object.defineProperty(el, 'getClientRects', { value: () => [{}], configurable: true });
}

/** lateLanding: the guard as on Chromium (LAND_MS). */
function setup(lateLanding = false): World {
  const term = frame('Terminal: shell');
  const app = frame('App: hostile');
  const other = frame('App: other');
  const hiddenApp = frame('App: hidden');
  const button = document.createElement('button');
  button.textContent = 'a D button';
  const field = document.createElement('input');
  field.setAttribute('aria-label', 'a D field');
  const home = document.createElement('section');
  home.tabIndex = -1;
  document.body.append(button, field, home);
  onScreen(button);
  onScreen(field);
  const strikes: Strike[] = [];
  const rearms: string[] = [];
  const gives: string[] = [];
  const moves: [string, boolean][] = [];
  let fields = 0;
  const guard = new FocusGuard(
    document,
    {
      onStrike: (s) => strikes.push(s),
      home: () => home,
      give: (id) => gives.push(id),
      rearm: (id) => rearms.push(id),
      userField: () => fields++,
      moved: (id, auto) => moves.push([id, auto]),
    },
    () => Date.now(),
    lateLanding,
  );
  const stop = guard.start();
  const frames: GuardFrame[] = [
    { id: 'term', el: term, kind: 'terminal', shown: true },
    { id: 'app', el: app, kind: 'app', shown: true },
    { id: 'other', el: other, kind: 'app', shown: true },
    { id: 'hidden', el: hiddenApp, kind: 'app', shown: false },
  ];
  guard.setFrames(frames);
  world = {
    guard,
    term,
    app,
    hiddenApp,
    other,
    button,
    field,
    home,
    strikes,
    rearms,
    gives,
    moves,
    fields: () => fields,
    frames,
    stop,
  };
  return world;
}

/** D's own focus call on a frame (FrameHost.focus): a press on its cover,
 * its Type in, a tab picked. */
function give(el: HTMLIFrameElement): void {
  markGiven(el, Date.now());
  el.focus();
  vi.advanceTimersByTime(POLL_MS);
}

/** A frame's own grab, or a push into it: no call of D's. */
function grab(el: HTMLIFrameElement): void {
  el.focus();
  vi.advanceTimersByTime(POLL_MS);
}

const key = (type: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  (document.activeElement ?? document.body).dispatchEvent(e);
  return e;
};

beforeEach(() => {
  vi.useFakeTimers();
  focused = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  world?.stop();
  world = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the rule: a frame has the keys only by D’s call', () => {
  it('D’s own focus call gives the frame the keys: no strike, it is the one uncovered', () => {
    const w = setup();
    give(w.app);
    expect(document.activeElement).toBe(w.app);
    expect(w.guard.granted).toBe('app');
    expect(w.strikes).toEqual([]);
  });

  it('[secure] a shown frame taking the keys with no call of D’s is struck, wherever the pointer is', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    expect(document.activeElement, '[secure] the app kept the keys').toBe(w.home);
    expect(w.strikes).toEqual([{ frame: 'app', kind: 'app', count: 1, had: 'term', last: false }]);
    expect(w.guard.granted, 'the keys left the terminal: it is covered again').toBeNull();
  });

  it('[secure] a call older than GIVE_MS gives nothing', () => {
    const w = setup();
    markGiven(w.app, Date.now());
    vi.advanceTimersByTime(GIVE_MS);
    grab(w.app);
    expect(document.activeElement, '[secure] a stale call gave the keys').toBe(w.home);
    expect(w.strikes.map((s) => s.frame)).toEqual(['app']);
  });

  it('[secure] one call at a time: one the frame never answered ends at the next', () => {
    const w = setup();
    // An open's call the app's frame did not answer, then the user's press
    // on the terminal.
    markGiven(w.app, Date.now());
    give(w.term);
    grab(w.app);
    expect(document.activeElement, '[secure] the app took the keys on a call the user had moved past').toBe(
      w.home,
    );
    expect(w.strikes.map((s) => s.frame)).toEqual(['app']);
  });

  it('[secure] a call is used once: the frame’s late answer goes back where the user put the keys, with no strike; a second grab is struck', () => {
    const w = setup();
    give(w.app);
    // The user moves on to a D button before the frame's own answer to the
    // call (its focus message) lands: that answer is not the frame's grab.
    w.button.focus();
    vi.advanceTimersByTime(POLL_MS);
    grab(w.app);
    expect(document.activeElement, '[secure] the app took the keys back on the same call').toBe(w.button);
    expect(w.strikes, 'a frame doing what D asked, late, is struck').toEqual([]);
    expect(key('keydown', { key: 'Escape' }).defaultPrevented, 'a key swallowed with no strike').toBe(false);
    // Once: the next time is its own.
    grab(w.app);
    expect(document.activeElement, '[secure] the app kept the keys on its second grab').not.toBe(w.app);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] the second grab on one call is not struck',
    ).toEqual(['app']);
  });

  it('[secure] a late answer past GIVE_MS from the call is struck', () => {
    const w = setup();
    give(w.app);
    w.button.focus();
    vi.advanceTimersByTime(GIVE_MS);
    grab(w.app);
    expect(document.activeElement, '[secure] the app kept the keys').not.toBe(w.app);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] a grab past GIVE_MS was taken for an answer',
    ).toEqual(['app']);
  });

  it('[secure] a tab D has just hidden, found with the keys (Chromium’s late landing): no strike, once per hide within LAND_MS, the keys back to the tab given them', () => {
    const w = setup(true);
    give(w.app);
    // The user switches the pane to another tab: the app's frame is hidden,
    // the other's shown and given the keys.
    w.guard.setFrames(
      w.frames.map((f) => (f.id === 'app' || f.id === 'other' ? { ...f, shown: f.id === 'other' } : f)),
    );
    give(w.other);
    // D's give again (FrameHost.focus).
    const back = vi.fn((id: string) => {
      const f = w.frames.find((x) => x.id === id);
      if (f !== undefined) give(f.el);
    });
    w.guard.hooks = { ...w.guard.hooks, give: back };
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(back.mock.calls, 'the keys did not go back to the tab given them').toEqual([['other']]);
    expect(document.activeElement).toBe(w.other);
    expect(w.guard.granted).toBe('other');
    expect(w.strikes, 'Chromium’s late landing was struck').toEqual([]);
    // A second time, still within LAND_MS of the hide: the frame's own.
    grab(w.app);
    expect(document.activeElement, '[secure] the hidden app kept the keys at its second landing').not.toBe(
      w.app,
    );
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] a second landing within LAND_MS of one hide was not struck',
    ).toEqual(['app']);
  });

  it('[secure] a tab D has just hidden, its grab past LAND_MS: struck', () => {
    const w = setup(true);
    give(w.app);
    w.guard.setFrames(
      w.frames.map((f) => (f.id === 'app' || f.id === 'other' ? { ...f, shown: f.id === 'other' } : f)),
    );
    give(w.other);
    // Past LAND_MS from the hide: the frame's own act (WebKit allows a
    // hidden frame's focus()).
    vi.advanceTimersByTime(LAND_MS);
    grab(w.app);
    expect(document.activeElement, '[secure] the hidden app kept the keys past LAND_MS').not.toBe(w.app);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] the hidden app’s grab past LAND_MS is not struck',
    ).toEqual(['app']);
  });

  it('[secure] the page left: a hidden frame landing with the keys goes back to D, no strike', () => {
    const w = setup(true);
    give(w.app);
    w.button.focus();
    vi.advanceTimersByTime(GIVE_MS);
    w.guard.setFrames(w.frames.map((f) => ({ ...f, shown: false })));
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement, 'the keys stayed in the hidden frame').not.toBe(w.app);
    expect(w.strikes, 'Chromium’s late landing was struck').toEqual([]);
  });

  it('[secure] off Chromium nothing lands late: a frame D has just hidden, found with the keys, is struck', () => {
    const w = setup(false);
    give(w.app);
    w.guard.setFrames(
      w.frames.map((f) => (f.id === 'app' || f.id === 'other' ? { ...f, shown: f.id === 'other' } : f)),
    );
    give(w.other);
    grab(w.app);
    expect(document.activeElement, '[secure] the hidden app kept the keys').not.toBe(w.app);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] a just-hidden frame’s grab off Chromium was taken for a late landing',
    ).toEqual(['app']);
  });

  it('[secure] a frame hidden all along (never hidden by D here): its grab is struck', () => {
    const w = setup(true);
    grab(w.hiddenApp);
    expect(document.activeElement, '[secure] the hidden app kept the keys').not.toBe(w.hiddenApp);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] a grab by a frame D did not just hide was taken for a late landing',
    ).toEqual(['hidden']);
  });

  it('[secure] a late answer is the called frame’s only: another frame grabbing then is struck', () => {
    const w = setup();
    give(w.app);
    w.button.focus();
    vi.advanceTimersByTime(POLL_MS);
    grab(w.other);
    expect(document.activeElement, '[secure] the other app kept the keys').not.toBe(w.other);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] another frame’s grab was taken for the answer',
    ).toEqual(['other']);
  });

  it('[secure] after a strike, Tab to a D element, then a grab: struck again (S1-2)', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    w.field.focus();
    vi.advanceTimersByTime(POLL_MS);
    grab(w.app);
    expect(document.activeElement, '[secure] the app had the keys after the user’s Tab').toBe(w.field);
    expect(w.strikes.map((s) => s.count)).toEqual([1, 2]);
  });

  it('the given frame keeps the keys across its window’s blur and focus: no strike', () => {
    const w = setup();
    give(w.term);
    focused = false;
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(AWAY_POLL_MS * 3);
    focused = true;
    window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(POLL_MS * 3);
    expect(document.activeElement).toBe(w.term);
    expect(w.guard.granted).toBe('term');
    expect(w.strikes).toEqual([]);
  });

  it('[secure] a frame not shown is struck, even one D called', () => {
    const w = setup();
    give(w.hiddenApp);
    expect(document.activeElement, '[secure] the hidden frame kept the keys').toBe(w.home);
    expect(w.strikes.map((s) => s.frame)).toEqual(['hidden']);
  });

  it('[secure] the pane the user typed in, hidden by no act of theirs: the keys go to the Workspace; no strike', () => {
    const w = setup();
    give(w.term);
    w.guard.setFrames(w.frames.map((f) => (f.id === 'term' ? { ...f, shown: false } : f)));
    expect(document.activeElement, '[secure] the hidden terminal kept the keys').toBe(w.home);
    vi.advanceTimersByTime(POLL_MS * 5);
    expect(w.strikes).toEqual([]);
  });

  it('[secure] with no Workspace drawn and a frame element whose blur() leaves it the keys (WebKit): D’s body has them', () => {
    const w = setup();
    give(w.term);
    w.guard.hooks = { ...w.guard.hooks, home: () => null };
    vi.spyOn(w.term, 'blur').mockImplementation(() => {});
    w.guard.setFrames(w.frames.map((f) => ({ ...f, shown: false })));
    expect(document.activeElement, '[secure] the hidden terminal kept the keys').toBe(document.body);
    vi.advanceTimersByTime(POLL_MS * 5);
    expect(w.strikes, 'the user’s own leaving is no strike').toEqual([]);
  });

  it('[secure] a frame D does not hold taking the keys is taken back (S3-3)', () => {
    const w = setup();
    const stray = frame('not a tab');
    give(w.term);
    grab(stray);
    expect(document.activeElement, '[secure] an unknown frame kept the keys').toBe(w.home);
    expect(w.strikes, 'no tab to name').toEqual([]);
  });
});

describe('a give with D’s window blurred (the reads while it is under way)', () => {
  /** D's window blurred with its body named, and no give under way: the
   * reads have stopped (D waits for its window's focus event). */
  function blurred(): World {
    const w = setup(true);
    // D's last give (module state, whatever an earlier test left) is stale.
    markGiven(document.createElement('iframe'), Date.now());
    vi.advanceTimersByTime(GIVE_MS);
    focused = false;
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(document.body);
    return w;
  }

  /** D's document names `el` from now on, with no event (Chromium: the
   * frame's window took the keys while D's was blurred). */
  function namedSilently(el: HTMLIFrameElement) {
    return vi.spyOn(document, 'activeElement', 'get').mockReturnValue(el);
  }

  it('a give at a frame’s init, D’s window blurred already: read on, and the frame is granted once D’s document names it (it is uncovered)', () => {
    const w = blurred();
    markGiven(w.term, Date.now());
    vi.advanceTimersByTime(100);
    namedSilently(w.term);
    vi.advanceTimersByTime(POLL_MS * 2);
    expect(w.guard.granted, 'the frame given the keys stayed covered').toBe('term');
    expect(w.strikes).toEqual([]);
  });

  it('[secure] no give under way: the reads stay stopped, and a frame named meanwhile is not granted', () => {
    const w = blurred();
    const read = namedSilently(w.app);
    read.mockClear();
    vi.advanceTimersByTime(AWAY_POLL_MS * 10);
    expect(read, '[secure] D read with no give under way').not.toHaveBeenCalled();
    expect(w.guard.granted).toBeNull();
  });

  it('[secure] a give older than GIVE_MS: the reads stop, and the frame named after is not granted', () => {
    const w = blurred();
    markGiven(w.term, Date.now());
    vi.advanceTimersByTime(GIVE_MS + POLL_MS * 2);
    const read = namedSilently(w.term);
    read.mockClear();
    vi.advanceTimersByTime(AWAY_POLL_MS * 10);
    expect(read, '[secure] D read on past GIVE_MS').not.toHaveBeenCalled();
    expect(w.guard.granted, '[secure] a stale give granted the keys').toBeNull();
  });

  it('[secure] the give under way is one frame’s: another frame named meanwhile is struck, not granted', () => {
    const w = blurred();
    markGiven(w.term, Date.now());
    vi.advanceTimersByTime(100);
    namedSilently(w.app);
    vi.advanceTimersByTime(POLL_MS * 2);
    expect(w.guard.granted, '[secure] the app was granted the terminal’s give').not.toBe('app');
    expect(w.strikes.map((s) => s.frame)).toContain('app');
  });
});

describe('where the keys go back', () => {
  it('[secure] taken from the field the user typed in: back to that field', () => {
    const w = setup();
    w.field.focus();
    grab(w.app);
    expect(document.activeElement).toBe(w.field);
  });

  it('[secure] taken from a D button: to the Workspace, never the button (an Enter would press it)', () => {
    const w = setup();
    w.button.focus();
    grab(w.app);
    expect(document.activeElement, '[secure] the keys went back to a button').toBe(w.home);
  });

  it('[secure] a field no longer there or not drawn: to the Workspace (S3-1)', () => {
    const w = setup();
    w.field.focus();
    vi.advanceTimersByTime(POLL_MS);
    w.field.remove();
    grab(w.app);
    expect(document.activeElement).toBe(w.home);
  });

  it('[secure] D’s window lost the keys: read after the blur, not inside it (a focus() there is undone)', () => {
    const w = setup();
    give(w.term);
    w.app.focus();
    const home = vi.spyOn(w.home, 'focus');
    window.dispatchEvent(new Event('blur'));
    expect(home, '[secure] D took the keys back inside the blur').not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(home).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(w.home);
  });

  it('[secure] after a strike, D takes the keys off the Workspace and on again, while it still names it', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    expect(document.activeElement).toBe(w.home);
    const blur = vi.spyOn(w.home, 'blur');
    const focus = vi.spyOn(w.home, 'focus');
    vi.advanceTimersByTime(Math.max(...RETAKE_AT));
    expect(blur, '[secure] D did not take the keys off its element').toHaveBeenCalledTimes(RETAKE_AT.length);
    expect(focus, '[secure] D did not take the keys again').toHaveBeenCalledTimes(RETAKE_AT.length);
    expect(w.strikes).toHaveLength(1);
  });

  it('the re-takes stop once the user moves the keys', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    give(w.term);
    const focus = vi.spyOn(w.home, 'focus');
    vi.advanceTimersByTime(Math.max(...RETAKE_AT));
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(w.term);
  });
});

describe('strikes', () => {
  it('[secure] an app’s STRIKES-th within STRIKE_MS (10 minutes) is its last, however paced', () => {
    const w = setup();
    for (let i = 0; i < STRIKES; i++) {
      give(w.term);
      grab(w.app);
      expect(document.activeElement).toBe(w.home);
      vi.advanceTimersByTime(60_000);
    }
    expect(w.strikes.map((s) => [s.count, s.last])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
  });

  it('strikes older than STRIKE_MS are forgotten', () => {
    const w = setup();
    grab(w.app);
    grab(w.app);
    vi.advanceTimersByTime(STRIKE_MS);
    grab(w.app);
    expect(w.strikes.map((s) => s.count)).toEqual([1, 2, 1]);
  });

  it('[secure] an app found with the keys is out of the page for HIDE_MS (it cannot take them again there); a terminal never', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    expect(w.app.hidden, '[secure] the app stayed drawn while D took the keys back').toBe(true);
    vi.advanceTimersByTime(HIDE_MS - POLL_MS - 1);
    expect(w.app.hidden).toBe(true);
    vi.advanceTimersByTime(POLL_MS + 1);
    expect(w.app.hidden).toBe(false);
    give(w.app);
    grab(w.term);
    expect(w.term.hidden).toBe(false);
  });

  it('[secure] the stop draws a hidden app again', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    expect(w.app.hidden).toBe(true);
    w.stop();
    world = null;
    expect(w.app.hidden, '[secure] the app stayed out of the page after the stop').toBe(false);
  });

  it('[secure] a terminal is never counted and never last; pushed into from nowhere, still told', () => {
    const w = setup();
    grab(w.term);
    expect(document.activeElement).toBe(w.home);
    // A terminal never takes the keys itself (term.js), so this is a push:
    // the note names its pane even when the keys were on no element (and no
    // give of D's to it is within GIVE_MS).
    expect(w.strikes, '[secure] a push into a terminal from nowhere was not told').toEqual([
      { frame: 'term', kind: 'terminal', count: 0, had: null, last: false },
    ]);
    for (let i = 0; i < STRIKES + 1; i++) {
      give(w.app);
      grab(w.term);
    }
    expect(w.strikes.every((s) => s.kind === 'terminal' && s.count === 0 && !s.last)).toBe(true);
    expect(w.strikes).toHaveLength(STRIKES + 2);
  });
});

describe("a terminal's keys message (ADR-0015 §6.6)", () => {
  it('[secure] took the keys: armed again only as the frame D gave them to, shown, still named', () => {
    const w = setup();
    give(w.term);
    // Back from another window: D's document named the terminal throughout.
    w.guard.keys('term', true);
    expect(w.rearms).toEqual(['term']);
    // Pushed into, the keys on an app D gave them to: struck, not armed.
    give(w.app);
    w.term.focus();
    w.guard.keys('term', true);
    expect(w.rearms, '[secure] a terminal pushed into was armed').toEqual(['term']);
    expect(w.strikes.map((s) => s.frame)).toEqual(['term']);
    // Given, then hidden by D: not armed.
    give(w.term);
    w.guard.setFrames(w.frames.map((f) => (f.id === 'term' ? { ...f, shown: false } : f)));
    w.term.focus();
    w.guard.keys('term', true);
    expect(w.rearms, '[secure] a terminal not shown was armed').toEqual(['term']);
  });

  it('[secure] either way D reads at once: a move out of the terminal is acted on before the next poll', () => {
    const w = setup();
    give(w.term);
    // The app takes the keys; no event of D's tells it (jsdom, as a browser).
    w.app.focus();
    expect(w.strikes).toEqual([]);
    w.guard.keys('term', false);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] the move was read only at the poll',
    ).toEqual(['app']);
    expect(document.activeElement).toBe(w.home);
  });
});

describe('a give to another frame ends the grant (review of f30f65a9, R3-S2-1)', () => {
  it('[secure] the user presses the app’s cover, and the app pushes the keys straight back into the terminal before D reads: the terminal is not armed again, and the keys come back to D', () => {
    const w = setup();
    give(w.term);
    // D's give to the app (its cover pressed); the app's push lands the keys
    // back in the terminal before D's first read: D finds them where they were.
    markGiven(w.app, Date.now());
    w.guard.keys('term', true);
    expect(
      w.rearms,
      '[secure] the terminal left was armed again: the typing meant for the app goes to its shell',
    ).toEqual([]);
    expect(w.guard.granted, '[secure] the terminal left is still the one uncovered').toBeNull();
    // Not taken while the give is under way (Chromium lands it late)...
    expect(w.strikes).toEqual([]);
    expect(document.activeElement).toBe(w.term);
    // ...then, read nowhere else since, the keys come back to D: as D sees
    // it, a give that never landed (R4-S3-2), so the terminal is not named.
    vi.advanceTimersByTime(LEAVE_MS + POLL_MS);
    expect(document.activeElement, '[secure] the terminal left kept the keys past the give').toBe(w.home);
    expect(w.strikes).toEqual([]);
    w.guard.keys('term', true);
    expect(w.rearms).toEqual([]);
  });

  it('the keys reaching the frame given them, late: granted there, and the frame left is neither struck nor armed', () => {
    const w = setup();
    give(w.term);
    markGiven(w.app, Date.now());
    // The terminal's window lost them (its keys message), D reads before they land.
    w.guard.keys('term', false);
    expect(w.strikes).toEqual([]);
    vi.advanceTimersByTime(POLL_MS);
    expect(w.strikes, 'a give under way was struck').toEqual([]);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(w.guard.granted).toBe('app');
    vi.advanceTimersByTime(GIVE_MS);
    expect(w.strikes).toEqual([]);
    expect(w.rearms).toEqual([]);
  });

  it('[secure] an app that keeps the keys through the user’s press on another cover loses them at LEAVE_MS, so it has none to hand on at 500 ms; taking them again is struck (reviews of c7cac03d, R4-S2-1, and 48c7f94b, V5-S3-2)', () => {
    const w = setup();
    give(w.app);
    // Past its own give's late answer (answered).
    vi.advanceTimersByTime(GIVE_MS);
    expect(w.guard.granted).toBe('app');
    // The user presses the terminal's cover; the app holds on to the keys,
    // reading what the user types for the terminal...
    markGiven(w.term, Date.now());
    vi.advanceTimersByTime(POLL_MS);
    expect(w.guard.granted).toBeNull();
    expect(document.activeElement).toBe(w.app);
    // ...for LEAVE_MS at most: then the keys are D's, uncounted (as D sees
    // it, a give that never landed).
    vi.advanceTimersByTime(LEAVE_MS);
    expect(
      document.activeElement,
      '[secure] an app kept the keys meant for the frame the user pressed past LEAVE_MS',
    ).toBe(w.home);
    expect(w.strikes).toEqual([]);
    vi.advanceTimersByTime(500 - LEAVE_MS - POLL_MS);
    expect(document.activeElement).toBe(w.home);
    // Taking them again to hand them on is its own act: struck.
    grab(w.app);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] the app took the keys back from D, unstruck',
    ).toEqual(['app']);
    // The terminal has them by the user's give, landing late.
    w.term.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(w.guard.granted).toBe('term');
  });

  it('[secure] an app the keys were taken back from at LEAVE_MS, right after its own give, is not excused by that give’s late answer: taking them again is struck (V5-S3-2)', () => {
    const w = setup();
    give(w.app);
    markGiven(w.term, Date.now());
    vi.advanceTimersByTime(LEAVE_MS + POLL_MS);
    expect(document.activeElement).toBe(w.home);
    expect(w.strikes).toEqual([]);
    grab(w.app);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] its own give excused the app taking the keys again',
    ).toEqual(['app']);
  });

  it('[secure] the keys reaching the frame given them, if only between two reads, end the grace: the frame left that takes them back is struck at once (R4-S2-1)', () => {
    const w = setup();
    give(w.app);
    // Past its own give's late answer (answered).
    vi.advanceTimersByTime(GIVE_MS);
    markGiven(w.term, Date.now());
    vi.advanceTimersByTime(POLL_MS);
    expect(w.guard.granted).toBeNull();
    // The give lands; the app takes the keys back before the next read.
    w.term.focus();
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] the app took the keys back from the frame the user gave them to, unstruck',
    ).toEqual(['app']);
  });

  it('[secure] the grace is the give’s that ended the grant: a later give to another frame gives the frame left none (R4-S3-1)', () => {
    const w = setup();
    give(w.app);
    // Past its own give's late answer (answered).
    vi.advanceTimersByTime(GIVE_MS);
    markGiven(w.term, Date.now());
    vi.advanceTimersByTime(POLL_MS);
    expect(w.guard.granted).toBeNull();
    // The user presses the other app's cover too; the app left still holds
    // the keys at the next read: taken back at once, not at LEAVE_MS.
    markGiven(w.other, Date.now());
    vi.advanceTimersByTime(POLL_MS);
    expect(document.activeElement, '[secure] a give the app had no part in excused it').toBe(w.home);
  });

  it('[secure] the keys read anywhere else end the grace: in D’s body, then back in the app left within LEAVE_MS, struck (R4-S3-1)', () => {
    const w = setup();
    give(w.app);
    // Past its own give's late answer (answered).
    vi.advanceTimersByTime(GIVE_MS);
    markGiven(w.term, Date.now());
    vi.advanceTimersByTime(POLL_MS);
    expect(w.guard.granted).toBeNull();
    // The keys leave the app for D's body (no element of D's has them, so no
    // focusin), are read there, and the app takes them again.
    w.app.blur();
    vi.advanceTimersByTime(POLL_MS);
    grab(w.app);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] the app took the keys back from D, unstruck',
    ).toEqual(['app']);
  });

  it('a give that does not land within LEAVE_MS (a slow device) takes the keys back from the frame left, terminal or app, with no strike or note; the give landing later is granted (R4-S3-2, V5-S3-2)', () => {
    const w = setup();
    give(w.term);
    markGiven(w.app, Date.now());
    vi.advanceTimersByTime(LEAVE_MS + POLL_MS);
    expect(w.strikes).toEqual([]);
    expect(document.activeElement).toBe(w.home);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(w.guard.granted).toBe('app');
    // The same with the app left behind.
    vi.advanceTimersByTime(GIVE_MS);
    markGiven(w.term, Date.now());
    vi.advanceTimersByTime(LEAVE_MS + POLL_MS);
    expect(document.activeElement).toBe(w.home);
    expect(w.strikes, 'an app that never let go was struck').toEqual([]);
    // The user's give, still live, made again: the keys go to the pane
    // pressed, not the Workspace (review of 5164667a, V6-S3-1).
    expect(w.gives).toEqual(['app', 'term']);
    w.term.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(w.guard.granted).toBe('term');
    expect(w.strikes).toEqual([]);
  });

  it('the take-back that gives the pressed pane the keys again makes no re-take of the Workspace after it: on Chromium one would undo that give, landing late (V7-S3-1)', () => {
    const w = setup();
    give(w.app);
    markGiven(w.term, Date.now());
    const blur = vi.spyOn(w.home, 'blur');
    vi.advanceTimersByTime(LEAVE_MS + POLL_MS);
    expect(w.gives).toEqual(['term']);
    // The give not landed yet: D's document names the Workspace (Chromium).
    expect(document.activeElement).toBe(w.home);
    vi.advanceTimersByTime(Math.max(...RETAKE_AT));
    expect(blur, 'a re-take of the Workspace would undo the give').not.toHaveBeenCalled();
    // A take-back with no give after it still re-takes.
    vi.advanceTimersByTime(GIVE_MS);
    give(w.term);
    grab(w.app);
    vi.advanceTimersByTime(Math.max(...RETAKE_AT));
    expect(blur).toHaveBeenCalledTimes(RETAKE_AT.length);
  });

  it('a give to the frame that has the keys (full screen, its own pane again) keeps its grant', () => {
    const w = setup();
    give(w.term);
    markGiven(w.term, Date.now());
    w.guard.keys('term', true);
    expect(w.guard.granted).toBe('term');
    expect(w.rearms).toEqual(['term']);
  });
});

describe('the user going to a field of D’s (review of f30f65a9, R3-S2-2)', () => {
  it('[secure] the keys moved into a field, or a key typed in one, is told (a held give is dropped); a menu handing the keys back to its button is not', () => {
    const w = setup();
    // A menu's item chosen: the menu hands the keys back to its trigger.
    w.button.focus();
    expect(w.fields(), 'a button is no field: the give a menu asked for was dropped').toBe(0);
    w.field.focus();
    expect(w.fields(), '[secure] a field the user went to left a held give in place').toBe(1);
    // Typing in a field that had the keys from before.
    key('keydown', { key: 'a' });
    expect(w.fields(), '[secure] typing in a field left a held give in place').toBe(2);
    const edit = document.createElement('div');
    edit.tabIndex = 0;
    Object.defineProperty(edit, 'isContentEditable', { value: true });
    document.body.append(edit);
    edit.focus();
    expect(w.fields(), '[secure] an editable element the user went to left a held give in place').toBe(3);
    // A key on a button tells nothing.
    w.button.focus();
    key('keydown', { key: 'Enter' });
    expect(w.fields()).toBe(3);
  });

  it('D taking the keys back to the field the user was in, after a strike, is not the user going there', () => {
    const w = setup();
    w.field.focus();
    const before = w.fields();
    grab(w.app);
    expect(document.activeElement).toBe(w.field);
    expect(w.fields()).toBe(before);
  });
});

describe('a terminal found with the keys from nowhere', () => {
  it("within GIVE_MS of a give of D's to it: its late answer, taken back with no note", () => {
    const w = setup();
    markGiven(w.term, Date.now());
    // D moved the keys on (another give, used) before the answer landed.
    give(w.app);
    w.app.blur();
    vi.advanceTimersByTime(POLL_MS);
    grab(w.term);
    expect(document.activeElement).not.toBe(w.term);
    expect(w.strikes.filter((s) => s.frame === 'term')).toEqual([]);
    // Past GIVE_MS from that give: told.
    vi.advanceTimersByTime(GIVE_MS);
    grab(w.term);
    expect(
      w.strikes.map((s) => s.frame),
      '[secure] a push into a terminal from nowhere was not told',
    ).toEqual(['term']);
  });
});

describe('the keys typed after a strike', () => {
  it('[secure] are swallowed in D for SWALLOW_MS: no Tab, Enter or shortcut lands', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    const seen: string[] = [];
    document.addEventListener('keydown', (e) => seen.push(e.key));
    const tab = key('keydown', { key: 'Tab', code: 'Tab' });
    key('keyup', { key: 'Tab', code: 'Tab' });
    const k = key('keydown', { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(tab.defaultPrevented, '[secure] a Tab typed for the frame moved in D').toBe(true);
    expect(k.defaultPrevented).toBe(true);
    expect(seen, '[secure] D’s handlers heard the keys').toEqual([]);
  });

  it('[secure] a key held from then is swallowed until released, past SWALLOW_MS', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    key('keydown', { key: 'Enter', code: 'Enter' });
    vi.advanceTimersByTime(SWALLOW_MS);
    expect(key('keydown', { key: 'Enter', code: 'Enter', repeat: true }).defaultPrevented).toBe(true);
    expect(
      key('keydown', { key: 'a', code: 'KeyA' }).defaultPrevented,
      '[secure] a key held let another through',
    ).toBe(true);
    key('keyup', { key: 'a', code: 'KeyA' });
    key('keyup', { key: 'Enter', code: 'Enter' });
    expect(key('keydown', { key: 'b', code: 'KeyB' }).defaultPrevented, 'a fresh key after').toBe(false);
  });

  it('[secure] a modifier held from then: Ctrl+K is swallowed until Ctrl is released', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    vi.advanceTimersByTime(SWALLOW_MS);
    expect(key('keydown', { key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    key('keyup', { key: 'k', code: 'KeyK', ctrlKey: true });
    key('keyup', { key: 'Control', code: 'ControlLeft' });
    expect(key('keydown', { key: 'Control', code: 'ControlLeft', ctrlKey: true }).defaultPrevented).toBe(
      false,
    );
  });

  it('never for longer than SWALLOW_MAX_MS past SWALLOW_MS (a release D never saw)', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    key('keydown', { key: 'a', code: 'KeyA' });
    vi.advanceTimersByTime(SWALLOW_MS + SWALLOW_MAX_MS);
    expect(key('keydown', { key: 'b', code: 'KeyB' }).defaultPrevented).toBe(false);
  });

  it('nothing is swallowed when the keys go back to the field the user was typing in', () => {
    const w = setup();
    w.field.focus();
    vi.advanceTimersByTime(POLL_MS);
    grab(w.app);
    expect(document.activeElement).toBe(w.field);
    expect(
      key('keydown', { key: 'a', code: 'KeyA' }).defaultPrevented,
      'the next key typed in the field',
    ).toBe(false);
  });

  it('nothing is swallowed with no strike', () => {
    const w = setup();
    w.field.focus();
    expect(key('keydown', { key: 'Tab', code: 'Tab' }).defaultPrevented).toBe(false);
  });
});

describe('the reads', () => {
  it('[secure] a move from frame to frame is read within POLL_MS, with no event at all', () => {
    const w = setup();
    give(w.term);
    w.app.focus();
    vi.advanceTimersByTime(POLL_MS - 1);
    expect(document.activeElement).toBe(w.app);
    vi.advanceTimersByTime(1);
    expect(document.activeElement).toBe(w.home);
  });

  it('stop while the document is hidden, and read again as it shows', () => {
    const w = setup();
    give(w.term);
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
    w.field.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(vi.getTimerCount(), 'no reads while D has the keys').toBe(0);
    w.hiddenApp.focus();
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(w.field);
    expect(w.strikes.map((s) => s.frame)).toEqual(['hidden']);
  });

  it('[secure] S3-5: with the window unfocused, no reads unless a frame has the keys, and those slower', () => {
    const w = setup();
    w.field.focus();
    focused = false;
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(0);
    expect(vi.getTimerCount(), 'reads while away with D’s element').toBe(0);
    focused = true;
    give(w.term);
    focused = false;
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(0);
    // A frame moving the keys while away is read within AWAY_POLL_MS: no
    // event comes as the window is focused again with a frame's keys.
    w.app.focus();
    vi.advanceTimersByTime(AWAY_POLL_MS - 1);
    expect(document.activeElement).toBe(w.app);
    vi.advanceTimersByTime(1);
    expect(document.activeElement, '[secure] a frame took the keys while the window was away').toBe(w.home);
  });

  it('[secure] S3-2: no timer of the guard’s runs after the stop', () => {
    const w = setup();
    give(w.term);
    const before = vi.getTimerCount();
    grab(w.app);
    window.dispatchEvent(new Event('blur'));
    // Its re-takes (RETAKE_AT) and the read after the blur are pending.
    expect(vi.getTimerCount()).toBeGreaterThan(before);
    w.stop();
    world = null;
    expect(document.activeElement).toBe(w.home);
    const blur = vi.spyOn(w.home, 'blur');
    const focus = vi.spyOn(w.home, 'focus');
    vi.advanceTimersByTime(1000);
    expect(blur, '[secure] a re-take ran after the stop').not.toHaveBeenCalled();
    expect(focus, '[secure] a re-take ran after the stop').not.toHaveBeenCalled();
  });

  it('the holder and the uncovered frame follow the keys', () => {
    const w = setup();
    const seen: [string | null, string | null][] = [];
    w.guard.subscribe(() => seen.push([w.guard.holder, w.guard.granted]));
    give(w.term);
    give(w.app);
    w.field.focus();
    vi.advanceTimersByTime(POLL_MS);
    expect(seen.at(-1)).toEqual([null, null]);
    expect(seen).toContainEqual(['term', 'term']);
    expect(seen).toContainEqual(['app', 'app']);
  });
});

describe('a frame reloaded in a new element (FrameHost reload, #273)', () => {
  /** The app's frame replaced by a new element in its place, as FrameHost
   * reload does, and the guard told (swap). */
  function reload(w: World): HTMLIFrameElement {
    const fresh = document.createElement('iframe');
    fresh.title = w.app.title;
    w.app.replaceWith(fresh);
    w.guard.swap(w.app, fresh);
    return fresh;
  }

  it('[secure] the new element is the tab’s frame: D’s give to it is granted, not taken for an unknown frame’s grab', () => {
    const w = setup();
    give(w.term);
    const fresh = reload(w);
    give(fresh);
    expect(document.activeElement, '[secure] the reloaded frame lost the keys D gave it').toBe(fresh);
    expect(w.guard.granted).toBe('app');
    expect(w.strikes).toEqual([]);
  });

  it('[secure] its grant does not carry over (a new document, given nothing): the new element taking the keys itself is struck', () => {
    const w = setup();
    give(w.app);
    expect(w.guard.granted).toBe('app');
    const fresh = reload(w);
    expect(w.guard.granted, '[secure] the reloaded frame kept the grant').toBeNull();
    // Past the old element's give (answered).
    vi.advanceTimersByTime(GIVE_MS);
    grab(fresh);
    expect(w.strikes.map((x) => x.frame)).toEqual(['app']);
  });

  it('[secure] the tab’s strikes carry over: a reload does not wipe them', () => {
    const w = setup();
    give(w.term);
    grab(w.app);
    vi.advanceTimersByTime(HIDE_MS);
    const fresh = reload(w);
    give(w.term);
    grab(fresh);
    vi.advanceTimersByTime(HIDE_MS);
    give(w.term);
    grab(fresh);
    expect(w.strikes.map((x) => x.count)).toEqual([1, 2, 3]);
    expect(w.strikes.at(-1)?.last, '[secure] a reload reset the strikes').toBe(true);
  });
});

describe('the keys back after a modal dialog of D’s (keysBack, #272)', () => {
  it('[secure] gives once the dialog has handed the focus back, to a frame still in the page; not if the user is in a field, nor to a frame gone', () => {
    const w = setup();
    const give = vi.fn();
    keysBack(() => w.term, give);
    expect(give, 'given before the dialog closed').not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(give).toHaveBeenCalledTimes(1);
    keysBack(() => w.term, give);
    w.field.focus();
    vi.advanceTimersByTime(0);
    expect(give, 'the keys pulled out of a field the user went to').toHaveBeenCalledTimes(1);
    w.button.focus();
    keysBack(() => null, give);
    const gone = document.createElement('iframe');
    keysBack(() => gone, give);
    vi.advanceTimersByTime(0);
    expect(give).toHaveBeenCalledTimes(1);
  });
});

describe('the keys after a change of no act of the user’s (ADR-0015 §6.3 rule 3)', () => {
  /** Tab to a D button, then Enter and Space on it: what got through. */
  function pressAfter(w: World): { enter: KeyboardEvent; space: KeyboardEvent; seen: string[] } {
    const seen: string[] = [];
    const down = (e: KeyboardEvent) => seen.push(`down ${e.code}`);
    const up = (e: KeyboardEvent) => seen.push(`up ${e.code}`);
    w.button.addEventListener('keydown', down);
    w.button.addEventListener('keyup', up);
    w.button.focus();
    const enter = key('keydown', { key: 'Enter', code: 'Enter' });
    key('keyup', { key: 'Enter', code: 'Enter' });
    key('keydown', { key: ' ', code: 'Space' });
    const space = key('keyup', { key: ' ', code: 'Space' });
    w.button.removeEventListener('keydown', down);
    w.button.removeEventListener('keyup', up);
    return { enter, space, seen };
  }

  it('[secure] the pane with the keys hidden by another device’s document: the keys to the Workspace, said, and for HUSH_MS Enter and Space press nothing', () => {
    const w = setup();
    give(w.term);
    w.guard.setFrames(
      w.frames.map((f) => (f.id === 'term' ? { ...f, shown: false } : f)),
      { auto: true },
    );
    expect(document.activeElement).toBe(w.home);
    expect(w.moves).toEqual([['term', true]]);
    expect(w.strikes).toEqual([]);
    const p = pressAfter(w);
    expect(p.enter.defaultPrevented, '[secure] an Enter typed for the terminal pressed a D button').toBe(
      true,
    );
    expect(p.space.defaultPrevented, '[secure] a Space typed for the terminal pressed a D button').toBe(true);
    expect(p.seen).toEqual([]);
    // Typing in a field is the user's own: never held back.
    w.field.focus();
    expect(key('keydown', { key: 'Enter', code: 'Enter' }).defaultPrevented).toBe(false);
    // Tab still moves.
    w.button.focus();
    expect(key('keydown', { key: 'Tab', code: 'Tab' }).defaultPrevented).toBe(false);
    vi.advanceTimersByTime(HUSH_MS);
    expect(pressAfter(w).enter.defaultPrevented, 'past HUSH_MS').toBe(false);
  });

  it('[secure] the frame with the keys removed by such a change (its pane closed elsewhere): the keys to the Workspace, hushed', () => {
    const w = setup();
    give(w.term);
    w.term.remove();
    w.guard.setFrames(
      w.frames.filter((f) => f.id !== 'term'),
      { auto: true },
    );
    expect(document.activeElement).toBe(w.home);
    expect(w.moves).toEqual([['term', true]]);
    expect(pressAfter(w).enter.defaultPrevented, '[secure] an Enter pressed a D button').toBe(true);
  });

  it('the user’s own change (a tab picked, another page): the keys to the Workspace, nothing held back', () => {
    const w = setup();
    give(w.term);
    w.guard.setFrames(w.frames.map((f) => (f.id === 'term' ? { ...f, shown: false } : f)));
    expect(document.activeElement).toBe(w.home);
    expect(w.moves).toEqual([['term', false]]);
    const p = pressAfter(w);
    expect(p.enter.defaultPrevented).toBe(false);
    expect(p.seen).toEqual(['down Enter', 'up Enter', 'down Space', 'up Space']);
  });

  it('[secure] a key held across the change: its repeats press nothing past HUSH_MS until it is released (review of #302, S3-3)', () => {
    const w = setup();
    give(w.term);
    w.guard.setFrames(
      w.frames.map((f) => (f.id === 'term' ? { ...f, shown: false } : f)),
      { auto: true },
    );
    w.button.focus();
    // Enter went down in the terminal; D sees only its repeats.
    vi.advanceTimersByTime(HUSH_MS);
    expect(
      key('keydown', { key: 'Enter', code: 'Enter', repeat: true }).defaultPrevented,
      '[secure] a repeat of the Enter held for the terminal pressed a D button',
    ).toBe(true);
    key('keyup', { key: 'Enter', code: 'Enter' });
    // Released: a fresh press, and its own repeats, are the user's.
    expect(key('keydown', { key: 'Enter', code: 'Enter' }).defaultPrevented).toBe(false);
    expect(key('keydown', { key: 'Enter', code: 'Enter', repeat: true }).defaultPrevented).toBe(false);
    // Space, pressed afresh past the hush, held: its repeats are the user's too.
    expect(key('keydown', { key: ' ', code: 'Space' }).defaultPrevented).toBe(false);
    expect(key('keydown', { key: ' ', code: 'Space', repeat: true }).defaultPrevented).toBe(false);
  });

  it('[secure] a release in the hush still ends a strike’s swallow: the dashboard does not eat keys for seconds (review of #302, S3-1)', () => {
    const w = setup();
    give(w.other);
    grab(w.app);
    expect(w.strikes).toHaveLength(1);
    // Enter held as the take-back's swallow starts.
    key('keydown', { key: 'Enter', code: 'Enter' });
    give(w.term);
    w.guard.setFrames(
      w.frames.map((f) => (f.id === 'term' ? { ...f, shown: false } : f)),
      { auto: true },
    );
    key('keyup', { key: 'Enter', code: 'Enter' });
    vi.advanceTimersByTime(Math.max(SWALLOW_MS, HUSH_MS));
    expect(
      key('keydown', { key: 'b', code: 'KeyB' }).defaultPrevented,
      'the swallow never saw Enter released',
    ).toBe(false);
  });

  it('such a change hiding a frame without the keys holds nothing back', () => {
    const w = setup();
    w.field.focus();
    vi.advanceTimersByTime(POLL_MS);
    w.guard.setFrames(
      w.frames.map((f) => (f.id === 'term' ? { ...f, shown: false } : f)),
      { auto: true },
    );
    expect(w.moves).toEqual([]);
    expect(pressAfter(w).enter.defaultPrevented).toBe(false);
  });
});
