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

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chromeAway,
  KEYBOARD_MIN,
  PRESS_MAX_MS,
  RELEASE_CLICK_MS,
  keyboardState,
  keyboardUpNow,
  keyboardViewport,
  resetKeyboardState,
  takesText,
  useHeld,
  useKeyboardUp,
  useStillWhilePressed,
  watchPress,
} from './viewport';

describe('keyboardViewport', () => {
  it('is null with no keyboard, or where the layout viewport shrinks itself (Chrome on Android)', () => {
    expect(keyboardViewport(null, 844)).toBeNull();
    expect(keyboardViewport({ height: 844, offsetTop: 0, scale: 1 }, 844)).toBeNull();
    expect(keyboardViewport({ height: 500, offsetTop: 0, scale: 1 }, 500)).toBeNull();
  });

  it("is the visible part of the page under Safari's keyboard", () => {
    expect(keyboardViewport({ height: 480.4, offsetTop: 120.2, scale: 1 }, 844)).toEqual({
      top: 120,
      height: 480,
    });
  });

  it('ignores pinch zoom, which is no keyboard', () => {
    expect(keyboardViewport({ height: 422, offsetTop: 100, scale: 2 }, 844)).toBeNull();
  });
});

describe('keyboardState', () => {
  it('is up once the focused page is KEYBOARD_MIN shorter than with no focus, at the same width', () => {
    const w = 390;
    let s = keyboardState(null, { width: w, height: 844, editing: false });
    expect(s.up).toBe(false);
    // Focus, no keyboard yet (or a hardware keyboard: no change).
    s = keyboardState(s, { width: w, height: 844, editing: true });
    expect(s.up).toBe(false);
    // A browser's bars, or iPadOS's shortcut bar: under the threshold.
    s = keyboardState(s, { width: w, height: 844 - (KEYBOARD_MIN - 1), editing: true });
    expect(s.up).toBe(false);
    s = keyboardState(s, { width: w, height: 544, editing: true });
    expect(s.up).toBe(true);
    // It goes down with the focus kept (Android's back key).
    s = keyboardState(s, { width: w, height: 844, editing: true });
    expect(s.up).toBe(false);
    // Up again, then the focus goes: down at once.
    s = keyboardState(s, { width: w, height: 544, editing: true });
    expect(s.up).toBe(true);
    // (The keyboard may stay up as the focus moves: the reference is kept.)
    s = keyboardState(s, { width: w, height: 544, editing: false });
    expect(s).toEqual({ width: w, ref: 844, low: 544, up: false });
  });

  it('a desktop window made shorter without the focus is no keyboard once a frame takes the focus (a fine pointer)', () => {
    const w = 700;
    let s = keyboardState(null, { width: w, height: 720, editing: false, touch: false });
    s = keyboardState(s, { width: w, height: 520, editing: false, touch: false });
    expect(s.ref).toBe(520);
    s = keyboardState(s, { width: w, height: 520, editing: true, touch: false });
    expect(s.up).toBe(false);
    // A touch screen: the same is a keyboard kept up as the focus moved.
    let t = keyboardState(null, { width: w, height: 720, editing: false });
    t = keyboardState(t, { width: w, height: 520, editing: false });
    t = keyboardState(t, { width: w, height: 520, editing: true });
    expect(t.up).toBe(true);
  });

  it('a rotation with the keyboard up keeps it up until the page grows by a keyboard', () => {
    let s = keyboardState(null, { width: 390, height: 844, editing: false });
    s = keyboardState(s, { width: 390, height: 544, editing: true });
    s = keyboardState(s, { width: 844, height: 190, editing: true });
    expect(s.up).toBe(true);
    expect(s.ref).toBeNull();
    s = keyboardState(s, { width: 844, height: 190 + KEYBOARD_MIN, editing: true });
    expect(s.up).toBe(false);
  });
});

describe('takesText', () => {
  it('a frame, a field or an editable element; not a button, a checkbox or a read-only field', () => {
    const make = <K extends keyof HTMLElementTagNameMap>(
      tag: K,
      set: (e: HTMLElementTagNameMap[K]) => void = () => {},
    ) => {
      const e = document.createElement(tag);
      set(e);
      return e;
    };
    expect(takesText(make('iframe'))).toBe(true);
    expect(takesText(make('textarea'))).toBe(true);
    expect(takesText(make('input'))).toBe(true);
    expect(takesText(make('input', (e) => (e.type = 'search')))).toBe(true);
    expect(takesText(make('input', (e) => (e.type = 'checkbox')))).toBe(false);
    expect(takesText(make('input', (e) => (e.readOnly = true)))).toBe(false);
    expect(takesText(make('button'))).toBe(false);
    expect(takesText(document.body)).toBe(false);
    expect(takesText(null)).toBe(false);
  });
});

/** A visual viewport the test sizes, and the window's sizes with it. */
function fakeViewport(width: number, height: number) {
  const vv = Object.assign(new EventTarget(), { width, height, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', vv);
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
  return {
    vv,
    /** Android's Chrome: the layout viewport shrinks with the visual one. */
    android(h: number) {
      vv.height = h;
      vi.stubGlobal('innerHeight', h);
      vv.dispatchEvent(new Event('resize'));
    },
    /** Safari on iOS: only the visual viewport shrinks (and may scroll). */
    ios(h: number, top = 0) {
      vv.height = h;
      vv.offsetTop = top;
      vv.dispatchEvent(new Event('resize'));
    },
  };
}

describe('useKeyboardUp', () => {
  let frame: HTMLIFrameElement;
  beforeEach(() => {
    resetKeyboardState();
    frame = document.createElement('iframe');
    document.body.appendChild(frame);
  });
  afterEach(() => {
    cleanup();
    frame.remove();
    vi.unstubAllGlobals();
  });

  it("Android's Chrome: up while a frame has the focus and the page is a keyboard shorter; down with the keyboard", () => {
    const v = fakeViewport(390, 844);
    const { result } = renderHook(() => useKeyboardUp());
    expect(result.current).toBe(false);
    act(() => frame.focus());
    expect(document.activeElement).toBe(frame);
    act(() => v.android(544));
    expect(result.current).toBe(true);
    act(() => v.android(844));
    expect(result.current).toBe(false);
  });

  it('a shorter page with nothing focused (a split screen) is no keyboard', () => {
    const v = fakeViewport(390, 844);
    const { result } = renderHook(() => useKeyboardUp());
    act(() => v.android(544));
    expect(result.current).toBe(false);
  });

  it('Safari on iOS: the visual viewport a keyboard shorter than the layout viewport is up, with no reference needed', () => {
    const v = fakeViewport(390, 664);
    act(() => frame.focus());
    // First looked at with the keyboard already up: no height without it.
    v.ios(328, 120);
    const { result } = renderHook(() => useKeyboardUp());
    expect(result.current).toBe(true);
    act(() => v.ios(664));
    expect(result.current).toBe(false);
  });

  it('pinch zoom is no keyboard', () => {
    const v = fakeViewport(390, 664);
    act(() => frame.focus());
    v.vv.scale = 2;
    v.ios(332, 100);
    expect(keyboardUpNow()).toBe(false);
  });

  it('a boolean: the keyboard scrolling the page re-renders nothing', () => {
    const v = fakeViewport(390, 664);
    act(() => frame.focus());
    let renders = 0;
    renderHook(() => {
      renders++;
      return useKeyboardUp();
    });
    act(() => v.ios(328, 0));
    const after = renders;
    act(() => v.ios(328, 40));
    act(() => v.ios(328, 80));
    expect(renders).toBe(after);
  });
});

describe('chromeAway', () => {
  const on = { onWorkspace: true, full: false, compact: true, keyboard: true, terminal: true };
  it('only on a phone, the keyboard up, a terminal focused, on the workspace, out of full screen', () => {
    expect(chromeAway(on)).toBe(true);
    expect(chromeAway({ ...on, compact: false })).toBe(false);
    expect(chromeAway({ ...on, keyboard: false })).toBe(false);
    expect(chromeAway({ ...on, terminal: false })).toBe(false);
    expect(chromeAway({ ...on, full: true })).toBe(false);
    expect(chromeAway({ ...on, onWorkspace: false })).toBe(false);
  });
});

describe('useHeld', () => {
  afterEach(() => vi.useRealTimers());
  it('true once want has held for ms, false at once when it stops', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ want }) => useHeld(want, 200), {
      initialProps: { want: false },
    });
    expect(result.current).toBe(false);
    rerender({ want: true });
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(199));
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe(true);
    rerender({ want: false });
    expect(result.current).toBe(false);
    // Again: waits again.
    rerender({ want: true });
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(200));
    expect(result.current).toBe(true);
  });
});

describe('useStillWhilePressed', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });
  const press = (type: string, buttons = 0) =>
    act(() => {
      window.dispatchEvent(new MouseEvent(type, { buttons }));
    });

  it('follows v, but not between a press and the task after its release', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ v }) => useStillWhilePressed(v), {
      initialProps: { v: true },
    });
    expect(result.current).toBe(true);
    // The press takes the focus from the terminal: the chrome would come
    // back under the pointer, and the click land beside what was pressed.
    press('pointerdown', 1);
    rerender({ v: false });
    expect(result.current).toBe(true);
    // A mouse: its click in the task of its pointerup.
    press('pointerup');
    press('click');
    expect(result.current).toBe(true);
    act(() => vi.advanceTimersByTime(0));
    expect(result.current).toBe(false);
    // Nor the other way.
    press('pointerdown', 1);
    rerender({ v: true });
    expect(result.current).toBe(false);
    press('pointercancel');
    act(() => vi.advanceTimersByTime(0));
    expect(result.current).toBe(true);
  });

  it("a touch's tap ends in the task after its click, which comes after the lift in a task of its own", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ v }) => useStillWhilePressed(v), {
      initialProps: { v: true },
    });
    press('pointerdown', 1);
    press('pointerup');
    // The touch's implicit capture goes with its lift.
    press('lostpointercapture');
    // A timer runs before the gesture's mousedown moves the focus: the
    // chrome must not come back under the finger before the click.
    act(() => vi.advanceTimersByTime(0));
    rerender({ v: false });
    expect(result.current, 'the press ended between the lift and its click').toBe(true);
    press('click');
    expect(result.current).toBe(true);
    act(() => vi.advanceTimersByTime(0));
    expect(result.current).toBe(false);
  });

  it('a press released over a frame ends at the next move with no button down', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ v }) => useStillWhilePressed(v), {
      initialProps: { v: true },
    });
    press('pointerdown', 1);
    rerender({ v: false });
    press('pointermove', 1);
    act(() => vi.advanceTimersByTime(0));
    expect(result.current).toBe(true);
    press('pointermove');
    act(() => vi.advanceTimersByTime(0));
    expect(result.current).toBe(false);
  });

  // Review of 43d6a444, V7-S3-2: a press the dashboard never sees end
  // keeps nothing still for long.
  const held = () => {
    vi.useFakeTimers();
    const hook = renderHook(({ v }) => useStillWhilePressed(v), { initialProps: { v: true } });
    press('pointerdown', 1);
    hook.rerender({ v: false });
    expect(hook.result.current).toBe(true);
    return hook;
  };

  it('a press ends when its pointer capture is lost', () => {
    const { result } = held();
    press('lostpointercapture');
    act(() => vi.advanceTimersByTime(0));
    expect(result.current).toBe(false);
  });

  it("a press ends with the window's blur, not with an element's", () => {
    const { result } = held();
    const a = document.createElement('button');
    const b = document.createElement('button');
    document.body.append(a, b);
    a.focus();
    act(() => b.focus());
    expect(result.current, "an element's blur ended the press").toBe(true);
    act(() => {
      window.dispatchEvent(new FocusEvent('blur'));
    });
    expect(result.current).toBe(false);
    a.remove();
    b.remove();
  });

  it('a press ends when the page is hidden or left', () => {
    const { result, rerender } = held();
    const vis = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(result.current).toBe(false);
    vis.mockRestore();
    rerender({ v: true });
    press('pointerdown', 1);
    rerender({ v: false });
    expect(result.current).toBe(true);
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(result.current).toBe(false);
  });

  it('no press keeps the layout still past PRESS_MAX_MS', () => {
    const { result } = held();
    act(() => vi.advanceTimersByTime(PRESS_MAX_MS - 1));
    expect(result.current).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe(false);
  });
});

describe('watchPress: what another device may not change under a pointer (ADR-0015 §4.6, §5.2)', () => {
  let seen: boolean[] = [];
  let stop: () => void = () => {};
  beforeEach(() => {
    vi.useFakeTimers();
    seen = [];
    stop = watchPress((p) => seen.push(p));
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });
  const ev = (type: string, buttons = 0, pointerId?: number) => {
    const e = new MouseEvent(type, { buttons });
    if (pointerId !== undefined) Object.defineProperty(e, 'pointerId', { value: pointerId });
    window.dispatchEvent(e);
  };
  const tick = (ms = 0) => vi.advanceTimersByTime(ms);
  /** A touch's press and lift, its click not come yet. */
  const lifted = () => {
    ev('pointerdown', 1);
    ev('pointerup');
    ev('lostpointercapture');
    tick(0);
    expect(seen, 'the hold ended between the lift and its click').toEqual([true]);
  };

  it('[secure] nothing is let through between a lift and its click, however late the click; the task after it, it is', () => {
    lifted();
    tick(RELEASE_CLICK_MS - 1);
    expect(seen).toEqual([true]);
    ev('click');
    expect(seen, 'the click must land on the layout that was pressed').toEqual([true]);
    tick(0);
    expect(seen).toEqual([true, false]);
  });

  it('a click that never comes (a long press, one the page cancelled) holds nothing past RELEASE_CLICK_MS', () => {
    lifted();
    tick(RELEASE_CLICK_MS - 1);
    expect(seen).toEqual([true]);
    tick(1);
    expect(seen).toEqual([true, false]);
    // A click long after is no press's.
    ev('click');
    tick(RELEASE_CLICK_MS);
    expect(seen).toEqual([true, false]);
  });

  it('a cancel (a scroll, a system gesture) ends the hold at once, not at the bound', () => {
    lifted();
    ev('pointercancel');
    tick(0);
    expect(seen).toEqual([true, false]);
    // Or during the press.
    ev('pointerdown', 1);
    ev('pointercancel');
    tick(0);
    expect(seen).toEqual([true, false, true, false]);
  });

  it("[secure] a pen's hover between its lift and its click ends nothing", () => {
    lifted();
    ev('pointermove');
    tick(0);
    expect(seen, "the pen's hover let a change through before its click").toEqual([true]);
    ev('click');
    tick(0);
    expect(seen).toEqual([true, false]);
  });

  it("[secure] a give at the lift (tapGive: the keys into a frame, the window's blur) ends nothing before the click", () => {
    ev('pointerdown', 1);
    ev('pointerup');
    // giveTab's host.focus() in the pointerup's task: the top window blurs.
    window.dispatchEvent(new FocusEvent('blur'));
    tick(0);
    expect(seen, "the window's blur at the give let a change through before the click").toEqual([true]);
    ev('click');
    tick(0);
    expect(seen).toEqual([true, false]);
    // Before the release, the window's blur still ends a press at once.
    ev('pointerdown', 1);
    window.dispatchEvent(new FocusEvent('blur'));
    expect(seen).toEqual([true, false, true, false]);
  });

  it('[secure] two fingers: the first lift waits for nothing while the second is down; its bound ends nothing', () => {
    ev('pointerdown', 1, 1);
    ev('pointerdown', 1, 2);
    ev('pointerup', 0, 1);
    ev('lostpointercapture', 0, 1);
    tick(RELEASE_CLICK_MS + 10);
    expect(seen, 'the first lift ended the press with the second finger down').toEqual([true]);
    // Its late click, or any click, is no end while a finger is down.
    ev('click');
    tick(0);
    expect(seen).toEqual([true]);
    ev('pointerup', 0, 2);
    ev('click');
    tick(0);
    expect(seen).toEqual([true, false]);
  });

  it("a second touch during the wait is a press of its own: the first's bound does not end it", () => {
    lifted();
    ev('pointerdown', 1);
    tick(RELEASE_CLICK_MS + 10);
    expect(seen, "the first lift's bound ended the second press").toEqual([true]);
    ev('pointerup');
    ev('click');
    tick(0);
    expect(seen).toEqual([true, false]);
  });

  it('a capture taken away before the release ends the press; a click with no release (a key) ends nothing', () => {
    ev('pointerdown', 1);
    ev('lostpointercapture');
    tick(0);
    expect(seen).toEqual([true, false]);
    ev('click');
    tick(RELEASE_CLICK_MS);
    expect(seen).toEqual([true, false]);
  });

  it("a mouse drag with no click ends at the bound (the one rule's cost: half a second)", () => {
    ev('pointerdown', 1);
    ev('pointerup');
    tick(RELEASE_CLICK_MS - 1);
    expect(seen).toEqual([true]);
    tick(1);
    expect(seen).toEqual([true, false]);
  });

  it('the last watcher gone mid-wait: no timer left, no listener; a new watcher starts clean', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const n = (spy: typeof add, type: string) => spy.mock.calls.filter((c) => c[0] === type).length;
    lifted();
    stop();
    expect(seen).toEqual([true, false]);
    expect(vi.getTimerCount(), 'a timer outlived the watchers').toBe(0);
    const types = [
      'pointerdown',
      'pointerup',
      'click',
      'auxclick',
      'pointercancel',
      'lostpointercapture',
      'pointermove',
    ];
    for (const t of types) expect(n(remove, t), t).toBe(1);
    // Again: each listener once, one press at a time.
    seen = [];
    stop = watchPress((p) => seen.push(p));
    for (const t of ['pointerdown', 'pointerup', 'click']) expect(n(add, t), t).toBe(1);
    ev('pointerdown', 1);
    ev('pointerup');
    ev('pointerup');
    ev('click');
    tick(0);
    expect(seen).toEqual([true, false]);
    expect(vi.getTimerCount()).toBe(0);
    add.mockRestore();
    remove.mockRestore();
  });
});
