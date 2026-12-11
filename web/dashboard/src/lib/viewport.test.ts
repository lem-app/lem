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
  keyboardState,
  keyboardUpNow,
  keyboardViewport,
  resetKeyboardState,
  takesText,
  useHeld,
  useKeyboardUp,
  useStillWhilePressed,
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
    press('pointerup');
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
