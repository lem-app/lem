// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  KEYBOARD_GOING,
  KEYBOARD_MIN,
  KEYBOARD_QUIET,
  PRESS_MAX_MS,
  RELEASE_CLICK_MS,
  keyboardState,
  keyboardUpNow,
  keyboardViewport,
  resetKeyboardState,
  takesText,
  useKeyboardLayout,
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
    s = keyboardState(s, { width: w, height: 844, editing: true });
    expect(s.up).toBe(false);
    // A browser's bars or iPadOS's shortcut bar stay under the threshold.
    s = keyboardState(s, { width: w, height: 844 - (KEYBOARD_MIN - 1), editing: true });
    expect(s.up).toBe(false);
    s = keyboardState(s, { width: w, height: 544, editing: true });
    expect(s.up).toBe(true);
    // Android's back key lowers it with the focus kept.
    s = keyboardState(s, { width: w, height: 844, editing: true });
    expect(s.up).toBe(false);
    s = keyboardState(s, { width: w, height: 544, editing: true });
    expect(s.up).toBe(true);
    // The keyboard may stay up as the focus moves, so the reference is kept.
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
    // On a touch screen the same sequence is a keyboard kept up as focus moved.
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
    /** Safari on iOS: only the visual viewport shrinks, and it may scroll. */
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
    // The keyboard is already up at first look, so there is no reference height.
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

describe('useKeyboardLayout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // Every layout the hook gave, as it changed.
  function layouts(away = false) {
    const seen: string[] = [];
    const hook = renderHook(
      ({ away }) => {
        const l = useKeyboardLayout(away);
        const s = `${l.kb === null ? 'none' : `${String(l.kb.top)}+${String(l.kb.height)}`}${l.away ? ' away' : ''}`;
        if (seen[seen.length - 1] !== s) seen.push(s);
        return l;
      },
      { initialProps: { away } },
    );
    return { seen, set: (away: boolean) => hook.rerender({ away }) };
  }

  it('Safari: the steps of an opening keyboard and the chrome leaving are one layout, once they stop', () => {
    const v = fakeViewport(390, 664);
    const l = layouts();
    for (const h of [600, 500, 400]) {
      act(() => v.ios(h));
      act(() => vi.advanceTimersByTime(KEYBOARD_QUIET - 20));
    }
    act(() => l.set(true));
    act(() => v.ios(328));
    expect(l.seen).toEqual(['none']);
    act(() => vi.advanceTimersByTime(KEYBOARD_QUIET + 20));
    expect(l.seen).toEqual(['none', '0+328 away']);
  });

  it('Safari: a closing keyboard gives the whole page back as it starts to go, once', () => {
    const v = fakeViewport(390, 664);
    v.ios(328);
    const l = layouts(true);
    act(() => v.ios(328 + KEYBOARD_GOING - 1));
    expect(l.seen).toEqual(['0+328 away']);
    act(() => v.ios(328 + KEYBOARD_GOING));
    expect(l.seen).toEqual(['0+328 away', 'none']);
    act(() => l.set(false));
    act(() => v.ios(550));
    act(() => v.ios(664));
    act(() => vi.advanceTimersByTime(1000));
    expect(l.seen).toEqual(['0+328 away', 'none']);
  });

  it('the focus leaving the terminal brings the chrome back in one layout, the keyboard still up', () => {
    const v = fakeViewport(390, 664);
    v.ios(328);
    const l = layouts(true);
    act(() => l.set(false));
    expect(l.seen).toEqual(['0+328 away']);
    act(() => vi.advanceTimersByTime(KEYBOARD_QUIET + 20));
    expect(l.seen).toEqual(['0+328 away', '0+328']);
  });

  it('a rotation with the keyboard up is laid out at once', () => {
    const v = fakeViewport(390, 664);
    v.ios(328);
    const l = layouts(true);
    act(() => {
      vi.stubGlobal('innerWidth', 664);
      vi.stubGlobal('innerHeight', 390);
      v.ios(190);
    });
    expect(l.seen).toEqual(['0+328 away', '0+190 away']);
  });

  it('the suggestions row going is one layout, with the chrome still away', () => {
    const v = fakeViewport(390, 664);
    v.ios(328);
    const l = layouts(true);
    act(() => v.ios(350));
    act(() => v.ios(372));
    act(() => vi.advanceTimersByTime(KEYBOARD_QUIET + 20));
    expect(l.seen).toEqual(['0+328 away', '0+372 away']);
  });

  it('Safari panning the page under its keyboard is followed at once', () => {
    const v = fakeViewport(390, 664);
    v.ios(328);
    const l = layouts(true);
    act(() => v.ios(328, 40));
    expect(l.seen).toEqual(['0+328 away', '40+328 away']);
  });

  it('Chrome on Android, whose layout viewport shrinks itself: the chrome leaves and returns at once', () => {
    const v = fakeViewport(390, 664);
    const l = layouts();
    act(() => {
      v.android(328);
      l.set(true);
    });
    expect(l.seen).toEqual(['none', 'none away']);
    act(() => {
      v.android(664);
      l.set(false);
    });
    expect(l.seen).toEqual(['none', 'none away', 'none']);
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
    // The press takes focus from the terminal; if the chrome came back now,
    // the click would land beside what was pressed.
    press('pointerdown', 1);
    rerender({ v: false });
    expect(result.current).toBe(true);
    press('pointerup');
    press('click');
    expect(result.current).toBe(true);
    act(() => vi.advanceTimersByTime(0));
    expect(result.current).toBe(false);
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
    // A touch's implicit pointer capture is lost at its lift.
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

describe('watchPress: what another device may not change under a pointer', () => {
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
  const lifted = () => {
    ev('pointerdown', 1);
    ev('pointerup');
    ev('lostpointercapture');
    tick(0);
    expect(seen, 'the hold ended between the lift and its click').toEqual([true]);
  };

  it('nothing is let through between a lift and its click, however late the click; the task after it, it is', () => {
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
    ev('click');
    tick(RELEASE_CLICK_MS);
    expect(seen).toEqual([true, false]);
  });

  it('a cancel (a scroll, a system gesture) ends the hold at once, not at the bound', () => {
    lifted();
    ev('pointercancel');
    tick(0);
    expect(seen).toEqual([true, false]);
    ev('pointerdown', 1);
    ev('pointercancel');
    tick(0);
    expect(seen).toEqual([true, false, true, false]);
  });

  it("a pen's hover between its lift and its click ends nothing", () => {
    lifted();
    ev('pointermove');
    tick(0);
    expect(seen, "the pen's hover let a change through before its click").toEqual([true]);
    ev('click');
    tick(0);
    expect(seen).toEqual([true, false]);
  });

  it("a give at the lift (tapGive: the keys into a frame, the window's blur) ends nothing before the click", () => {
    ev('pointerdown', 1);
    ev('pointerup');
    // giveTab's host.focus() in the pointerup's task blurs the top window.
    window.dispatchEvent(new FocusEvent('blur'));
    tick(0);
    expect(seen, "the window's blur at the give let a change through before the click").toEqual([true]);
    ev('click');
    tick(0);
    expect(seen).toEqual([true, false]);
    // Before the release, a window blur still ends the press at once.
    ev('pointerdown', 1);
    window.dispatchEvent(new FocusEvent('blur'));
    expect(seen).toEqual([true, false, true, false]);
  });

  it('two fingers: the first lift waits for nothing while the second is down; its bound ends nothing', () => {
    ev('pointerdown', 1, 1);
    ev('pointerdown', 1, 2);
    ev('pointerup', 0, 1);
    ev('lostpointercapture', 0, 1);
    tick(RELEASE_CLICK_MS + 10);
    expect(seen, 'the first lift ended the press with the second finger down').toEqual([true]);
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
