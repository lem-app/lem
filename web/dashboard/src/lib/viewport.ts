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

import { useEffect, useState, useSyncExternalStore } from 'react';

export interface KeyboardViewport {
  /** The visible part of the page, from the layout viewport's top, in CSS pixels. */
  top: number;
  height: number;
}

/**
 * The part of the page a soft keyboard leaves visible, or null to use the
 * whole viewport (100dvh).
 *
 * Chrome on Android shrinks the layout viewport itself under the keyboard
 * (index.html's interactive-widget=resizes-content), so 100dvh is already
 * right there, and this is null. Safari on iOS ignores that setting: its
 * keyboard covers the page and only the visual viewport shrinks (and may
 * scroll), so the terminal's last rows, the prompt among them, would sit
 * under the keyboard. There the visual viewport is used. Pinch zoom (a scale
 * other than 1) also shrinks the visual viewport and is no keyboard: null.
 */
export function keyboardViewport(
  vv: Pick<VisualViewport, 'height' | 'offsetTop' | 'scale'> | null,
  innerHeight: number,
): KeyboardViewport | null {
  if (vv === null || Math.abs(vv.scale - 1) > 0.01) return null;
  if (vv.height >= innerHeight - 1) return null;
  return { top: Math.round(vv.offsetTop), height: Math.round(vv.height) };
}

function subscribe(fn: () => void): () => void {
  const vv = window.visualViewport;
  vv?.addEventListener('resize', fn);
  vv?.addEventListener('scroll', fn);
  window.addEventListener('resize', fn);
  return () => {
    vv?.removeEventListener('resize', fn);
    vv?.removeEventListener('scroll', fn);
    window.removeEventListener('resize', fn);
  };
}

let last: KeyboardViewport | null = null;
function snapshot(): KeyboardViewport | null {
  const now = keyboardViewport(window.visualViewport ?? null, window.innerHeight);
  // The same object while nothing changed, as useSyncExternalStore needs.
  if (now === null || last === null || now.top !== last.top || now.height !== last.height) last = now;
  return last;
}

export function useKeyboardViewport(): KeyboardViewport | null {
  return useSyncExternalStore(subscribe, snapshot);
}

/** Below Tailwind's md: one pane fits, the rail does not. */
export const NARROW_QUERY = '(max-width: 767.98px)';

function narrowQuery(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : null;
}

function subscribeNarrow(fn: () => void): () => void {
  const q = narrowQuery();
  q?.addEventListener('change', fn);
  return () => q?.removeEventListener('change', fn);
}

/** A narrow screen (a phone): the workspace shows one pane. */
export function useNarrow(): boolean {
  return useSyncExternalStore(subscribeNarrow, () => narrowQuery()?.matches === true);
}

/** A touch screen: a coarse primary pointer, where focusing a field raises
 * an on-screen keyboard. */
export const COARSE_QUERY = '(pointer: coarse)';

/** Whether the primary pointer is coarse now. */
export function coarseNow(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(COARSE_QUERY).matches;
}

/** A phone's width, or a phone's height (landscape, or Android's keyboard,
 * which shrinks the viewport itself). */
export const COMPACT_QUERY = '(max-width: 767.98px), (max-height: 499.98px)';

function compactQuery(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(COMPACT_QUERY) : null;
}

function subscribeCompact(fn: () => void): () => void {
  const q = compactQuery();
  q?.addEventListener('change', fn);
  const off = subscribe(fn);
  return () => {
    q?.removeEventListener('change', fn);
    off();
  };
}

/** Whether there is little room over a pane (useCompact), as a boolean:
 * a keyboard's every move (the visual viewport scrolls) changes nothing. */
export function compactNow(): boolean {
  if (compactQuery()?.matches === true) return true;
  return keyboardViewport(window.visualViewport ?? null, window.innerHeight) !== null;
}

/** Little room over a pane: a phone, a short viewport, or an on-screen
 * keyboard up (iOS's, which leaves the viewport as it is). What sits over
 * a pane goes on one line then. */
export function useCompact(): boolean {
  return useSyncExternalStore(subscribeCompact, compactNow);
}

/** The least an on-screen keyboard takes off the page's height, in CSS
 * pixels: the terminal frame's key bar has the same (KEYBAR.keyboard in
 * internal/control/web/keybar.js), so the two agree on whether one is up.
 * More than a browser's own bars coming and going, less than any phone's
 * keyboard. */
export const KEYBOARD_MIN = 150;

/** keyboardState's memory: the visible height with no keyboard at this
 * width (ref; null when unknown), the least height seen since it was
 * unknown (low), and whether a keyboard is up. */
export interface KeyboardState {
  width: number;
  ref: number | null;
  low: number;
  up: boolean;
}

/**
 * Whether an on-screen keyboard is up, from the visible height and the
 * focus, as keybar.js's keyboardState decides it in the frame. Without the
 * focus in something that takes text no keyboard is up, so ref is the
 * height now, unless the page is a whole keyboard (min) shorter than ref:
 * a keyboard that stays up as the focus moves (a pane chosen while one is
 * up), so ref is kept; only on a touch screen (touch: a coarse primary
 * pointer), where a keyboard comes and goes: a desktop window made shorter
 * is not one. With it, the keyboard is up once the page is min px shorter
 * than ref at the same width: Chrome on Android shrinks the layout viewport
 * (index.html), Safari on iOS the visual viewport; either way the visible
 * height drops. A rotation with the keyboard up keeps it up, its ref
 * unknown until the page grows by min again (the keyboard went down:
 * Android's back key leaves the focus where it was).
 */
export function keyboardState(
  s: KeyboardState | null,
  {
    width,
    height,
    editing,
    touch = true,
  }: { width: number; height: number; editing: boolean; touch?: boolean },
  min = KEYBOARD_MIN,
): KeyboardState {
  if (!editing) {
    const kept =
      touch && s !== null && width === s.width && s.ref !== null && s.ref - height >= min ? s.ref : null;
    return { width, ref: kept ?? height, low: height, up: false };
  }
  if (s === null || width !== s.width) {
    return s !== null && s.up
      ? { width, ref: null, low: height, up: true }
      : { width, ref: height, low: height, up: false };
  }
  if (s.ref === null) {
    const low = Math.min(s.low, height);
    return height - low >= min
      ? { width, ref: height, low: height, up: false }
      : { width, ref: null, low, up: true };
  }
  return { width, ref: s.ref, low: Math.min(s.low, height), up: s.ref - height >= min };
}

const NO_TEXT = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

/** Whether the focus on el can raise a keyboard: a field, or a frame (what
 * has the focus inside a frame cannot be seen from here; a terminal's is
 * its input). */
export function takesText(el: Element | null): boolean {
  if (el instanceof HTMLIFrameElement || el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !el.readOnly && !el.disabled && !NO_TEXT.has(el.type);
  // (jsdom has no isContentEditable: undefined there.)
  return el instanceof HTMLElement && el.isContentEditable === true;
}

/** The viewport's and the focus's changes. A focus move settles before the
 * next look (focusout comes before the new element has the focus; a frame
 * taking it shows here as the window's blur). */
function subscribeFocus(fn: () => void): () => void {
  let queued = 0;
  const soon = () => {
    fn();
    if (queued === 0) {
      queued = window.setTimeout(() => {
        queued = 0;
        fn();
      }, 0);
    }
  };
  document.addEventListener('focusin', soon);
  document.addEventListener('focusout', soon);
  window.addEventListener('focus', soon);
  window.addEventListener('blur', soon);
  const off = subscribe(fn);
  return () => {
    document.removeEventListener('focusin', soon);
    document.removeEventListener('focusout', soon);
    window.removeEventListener('focus', soon);
    window.removeEventListener('blur', soon);
    window.clearTimeout(queued);
    off();
  };
}

let kbState: KeyboardState | null = null;

/** Whether an on-screen keyboard is up now (useKeyboardUp). Pinch zoom (a
 * scale other than 1) shrinks the visual viewport and is no keyboard. */
export function keyboardUpNow(): boolean {
  const vv = window.visualViewport ?? null;
  if (vv === null || Math.abs(vv.scale - 1) > 0.01) return false;
  const height = Math.round(vv.height);
  kbState = keyboardState(kbState, {
    width: window.innerWidth,
    height,
    editing: takesText(document.activeElement),
    touch: coarseNow(),
  });
  // Safari on iOS: its keyboard leaves the layout viewport as it is, so the
  // visual viewport alone says so, with no reference needed.
  return kbState.up || window.innerHeight - height >= KEYBOARD_MIN;
}

/** For tests: forget the reference height. */
export function resetKeyboardState(): void {
  kbState = null;
}

/** An on-screen keyboard is up, as a boolean: a keyboard's every move
 * re-renders nothing. */
export function useKeyboardUp(): boolean {
  return useSyncExternalStore(subscribeFocus, keyboardUpNow);
}

/** The element with the focus (a frame, while the focus is inside it). */
export function useFocusedElement(): Element | null {
  return useSyncExternalStore(subscribeFocus, () => document.activeElement);
}

/**
 * Whether the dashboard's chrome over the workspace (the top bar, the
 * machine notices, the tab strip, the status bar) steps aside: on the
 * workspace, out of full screen, where there is little room (useCompact),
 * with an on-screen keyboard up for a terminal that has the focus. The
 * pane head stays: what is in the pane, its connection, Full screen, and a
 * guest's line (whose terminal it is). The keyboard going down brings it
 * all back.
 */
export function chromeAway(s: {
  onWorkspace: boolean;
  full: boolean;
  compact: boolean;
  keyboard: boolean;
  terminal: boolean;
}): boolean {
  return s.onWorkspace && !s.full && s.compact && s.keyboard && s.terminal;
}

/** How long after a keyboard comes up the chrome steps aside: the frame
 * first sees itself shrink by the keyboard (its key bar shows), then grow
 * by the chrome (keybar.js keeps the bar while it stays shorter). */
export const CHROME_AWAY_AFTER = 200;

/** want, once it has held for ms; false as soon as it does not. */
export function useHeld(want: boolean, ms: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!want) return;
    const t = window.setTimeout(() => setHeld(true), ms);
    return () => {
      window.clearTimeout(t);
      setHeld(false);
    };
  }, [want, ms]);
  return want && held;
}

// A press in the dashboard's document: from its first pointer's pointerdown
// until the task after the click its last pointer's release makes, so that
// click lands on what was pressed. One rule for every pointer: a mouse's
// click comes in the task of its pointerup, so it ends a task later, as it
// always did; a touch's or a pen's tap sends its mousedown (which moves the
// focus) and its click in a task of their own after the pointerup
// (Chromium's gesture tap: a timer ran between, the chrome came back under
// the finger, and the click landed beside the button; iOS's Safari sends
// them later still). Once that release is seen, only its click, a cancel,
// the page hidden or left, a new press, or RELEASE_CLICK_MS after it (a long
// press, a click the page cancelled, one a browser sends none for) end the
// press: not a pen's hover, nor the window's blur as a give at the lift
// puts the keys in a frame (tapGive). Bounded (review of 43d6a444,
// V7-S3-2): a press the dashboard never sees released (its pointerup over a
// frame) ends at a move with no button down or the window's blur, a capture
// lost before the release or a cancel ends it, and none lasts past
// PRESS_MAX_MS from its first pointerdown (which can cut the wait short).
let pressUnderWay = false;
let pressCap: number | null = null;
// The pointers down in this press, by pointerId.
const pointersDown = new Set<number>();
// The last release waiting for its click: the bound's timer, or 0.
let releaseWait = 0;
// Which press this is: an end meant for one never ends the next.
let pressSeq = 0;
const pressWatchers = new Set<() => void>();

/** The longest a press keeps the layout still (ms). */
export const PRESS_MAX_MS = 3000;

/** The longest a release waits for its click (ms). */
export const RELEASE_CLICK_MS = 500;

const pointerOf = (e: Event): number => (e as Partial<PointerEvent>).pointerId ?? -1;

function stopReleaseWait(): void {
  window.clearTimeout(releaseWait);
  releaseWait = 0;
}

function setPressed(v: boolean): void {
  if (pressCap !== null) {
    window.clearTimeout(pressCap);
    pressCap = null;
  }
  stopReleaseWait();
  if (v) {
    pressSeq++;
    pressCap = window.setTimeout(() => setPressed(false), PRESS_MAX_MS);
  } else pointersDown.clear();
  if (pressUnderWay === v) return;
  pressUnderWay = v;
  for (const fn of pressWatchers) fn();
}

/** The press ends in the task after this one: what is dispatched now first. */
function endSoon(): void {
  stopReleaseWait();
  const seq = pressSeq;
  window.setTimeout(() => {
    if (pressUnderWay && seq === pressSeq) setPressed(false);
  }, 0);
}

const onPressDown = (e: Event): void => {
  setPressed(true);
  pointersDown.add(pointerOf(e));
};
// The last pointer up: its click awaited.
const onPressRelease = (e: Event): void => {
  pointersDown.delete(pointerOf(e));
  if (!pressUnderWay || pointersDown.size > 0) return;
  stopReleaseWait();
  releaseWait = window.setTimeout(() => setPressed(false), RELEASE_CLICK_MS);
};
// The release's click (or a mouse's other button's): the end.
const onPressClick = (): void => {
  if (releaseWait !== 0) endSoon();
};
const onPressCancel = (e: Event): void => {
  pointersDown.delete(pointerOf(e));
  if (pressUnderWay && pointersDown.size === 0) endSoon();
};
// The capture a touch holds is lost with its release: no end of its own
// then. Lost before the release (taken away), it ends that pointer's part.
const onPressLost = (e: Event): void => {
  if (releaseWait !== 0 || !pointersDown.has(pointerOf(e))) return;
  onPressCancel(e);
};
// Released over a frame, the dashboard never sees the pointerup: its next
// move with no button down ends the press. Not once the release is seen (a
// pen hovering between its lift and its click).
const onPressMove = (e: PointerEvent): void => {
  if (pressUnderWay && releaseWait === 0 && e.buttons === 0) endSoon();
};
const onPressGone = (): void => {
  if (pressUnderWay) setPressed(false);
};
// The window's own blur, not an element's (captured here too: the press
// itself moves the focus, and that must not end it); not once the release
// is seen (a give at the lift puts the keys in a frame: tapGive).
const onPressBlur = (e: Event): void => {
  if (!(e.target instanceof Node) && releaseWait === 0) onPressGone();
};
const onPressHidden = (): void => {
  if (document.visibilityState === 'hidden') onPressGone();
};

const PRESS_ENDS: [string, EventListener][] = [
  ['pointerup', onPressRelease],
  ['click', onPressClick],
  ['auxclick', onPressClick],
  ['pointercancel', onPressCancel],
  ['lostpointercapture', onPressLost],
  ['pointermove', onPressMove as EventListener],
  ['pagehide', onPressGone],
  ['blur', onPressBlur],
];

function subscribePress(fn: () => void): () => void {
  if (pressWatchers.size === 0) {
    window.addEventListener('pointerdown', onPressDown, true);
    for (const [type, l] of PRESS_ENDS) window.addEventListener(type, l, true);
    document.addEventListener('visibilitychange', onPressHidden);
  }
  pressWatchers.add(fn);
  return () => {
    pressWatchers.delete(fn);
    if (pressWatchers.size > 0) return;
    window.removeEventListener('pointerdown', onPressDown, true);
    for (const [type, l] of PRESS_ENDS) window.removeEventListener(type, l, true);
    document.removeEventListener('visibilitychange', onPressHidden);
    if (pressCap !== null) window.clearTimeout(pressCap);
    pressCap = null;
    stopReleaseWait();
    pointersDown.clear();
    pressUnderWay = false;
  };
}

/**
 * Told at once when a press in the dashboard begins (true) and ends (false),
 * as useStillWhilePressed reads it: what may not change under a pointer
 * (another device's layout, ADR-0015 §4.6, §5.2) waits for the release.
 * Returns the stop.
 */
export function watchPress(fn: (pressing: boolean) => void): () => void {
  let was = pressUnderWay;
  const tell = () => {
    if (pressUnderWay === was) return;
    was = pressUnderWay;
    fn(was);
  };
  const stop = subscribePress(tell);
  return () => {
    stop();
    if (was) fn(false);
  };
}

/**
 * v, but unchanged while a press is under way in the dashboard: the layout
 * does not move under a pointer between its press and its release. The
 * chrome came back at a press's pointerdown (the frame loses the focus) and
 * moved the pressed button away, so its click was lost: Full screen, pressed
 * in the pane head with the chrome away (guest-phone.spec, WebKit).
 */
export function useStillWhilePressed(v: boolean): boolean {
  const pressing = useSyncExternalStore(subscribePress, () => pressUnderWay);
  const [kept, setKept] = useState(v);
  const out = pressing ? kept : v;
  if (out !== kept) setKept(out);
  return out;
}
