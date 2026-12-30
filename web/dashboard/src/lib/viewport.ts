// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useState, useSyncExternalStore } from 'react';

export interface KeyboardViewport {
  top: number;
  height: number;
}

// Safari on iOS ignores interactive-widget=resizes-content: its keyboard covers the page and only
// the visual viewport shrinks, so that is used. Chrome on Android shrinks the layout viewport:
// null.
// Pinch zoom (scale other than 1) also shrinks the visual viewport and is no keyboard.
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

// The layout viewport's height as the page is laid out, read from a fixed box as tall as it, as the
// shell is. Safari on an iPhone can read innerHeight as short as the visual viewport for a moment
// with its keyboard up and a frame's field in the focus, though nothing is laid out shorter, and
// tell no one when it reads the page's height again: by innerHeight the page was laid out without
// the keyboard and stayed so. jsdom lays out nothing: innerHeight there.
let probe: HTMLElement | null = null;
function layoutHeight(): number {
  if (probe === null || !probe.isConnected) {
    probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText =
      'position:fixed;top:0;bottom:0;left:0;width:0;visibility:hidden;pointer-events:none';
    document.body.append(probe);
  }
  return probe.offsetHeight || window.innerHeight;
}

let last: KeyboardViewport | null = null;
function snapshot(): KeyboardViewport | null {
  const now = keyboardViewport(window.visualViewport ?? null, layoutHeight());
  // The same object while nothing changed, as useSyncExternalStore needs.
  if (now === null || last === null || now.top !== last.top || now.height !== last.height) last = now;
  return last;
}

export function useKeyboardViewport(): KeyboardViewport | null {
  return useSyncExternalStore(subscribe, snapshot);
}

// Just below Tailwind's md breakpoint.
export const NARROW_QUERY = '(max-width: 767.98px)';

function narrowQuery(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : null;
}

function subscribeNarrow(fn: () => void): () => void {
  const q = narrowQuery();
  q?.addEventListener('change', fn);
  return () => q?.removeEventListener('change', fn);
}

export function useNarrow(): boolean {
  return useSyncExternalStore(subscribeNarrow, () => narrowQuery()?.matches === true);
}

export const COARSE_QUERY = '(pointer: coarse)';

export function coarseNow(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(COARSE_QUERY).matches;
}

function subscribeCoarse(fn: () => void): () => void {
  const q = typeof matchMedia === 'function' ? matchMedia(COARSE_QUERY) : null;
  q?.addEventListener('change', fn);
  return () => q?.removeEventListener('change', fn);
}

// How far a touch screen's page and the terminals at its end reach below the viewport. More than any
// toolbar is high. And more than 5 % of a screen's height: a fixed box no taller than that would be
// the one WebKit takes the colour under its toolbar from, and it keeps the first it took
// (LocalFrameView::fixedContainerEdges). ToolbarColour is the one it is to take.
const OVERHANG = 160;

export const overhangNow = (): number => (coarseNow() ? OVERHANG : 0);

export const onOverhangChange = subscribeCoarse;

export function useOverhang(): number {
  return useSyncExternalStore(subscribeCoarse, overhangNow);
}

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

export function compactNow(): boolean {
  if (compactQuery()?.matches === true) return true;
  return keyboardViewport(window.visualViewport ?? null, layoutHeight()) !== null;
}

export function useCompact(): boolean {
  return useSyncExternalStore(subscribeCompact, compactNow);
}

// More than browser bars coming and going, less than any phone keyboard. KEYBAR.keyboard in
// internal/control/web/keybar.js is the same, and less on a phone by the room the chrome gives a
// frame as it leaves.
export const KEYBOARD_MIN = 150;

export interface KeyboardState {
  width: number;
  ref: number | null;
  low: number;
  up: boolean;
}

// Only on a touch screen: a desktop window made shorter is no keyboard. A keyboard that stays up as
// the focus moves keeps ref; after a rotation with it up, ref is unknown until the page grows by
// min.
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

export function takesText(el: Element | null): boolean {
  if (el instanceof HTMLIFrameElement || el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !el.readOnly && !el.disabled && !NO_TEXT.has(el.type);
  // jsdom has no isContentEditable.
  return el instanceof HTMLElement && el.isContentEditable === true;
}

// focusout comes before the new element has the focus, and a frame taking it shows here only as
// the window's blur: read after the move settles.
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
  // Safari on iOS leaves the layout viewport as it is: the visual viewport alone says so.
  return kbState.up || window.innerHeight - height >= KEYBOARD_MIN;
}

export function resetKeyboardState(): void {
  kbState = null;
}

export function useKeyboardUp(): boolean {
  return useSyncExternalStore(subscribeFocus, keyboardUpNow);
}

export function useFocusedElement(): Element | null {
  return useSyncExternalStore(subscribeFocus, () => document.activeElement);
}

export function chromeAway(s: {
  onWorkspace: boolean;
  full: boolean;
  compact: boolean;
  keyboard: boolean;
  terminal: boolean;
}): boolean {
  return s.onWorkspace && !s.full && s.compact && s.keyboard && s.terminal;
}

export interface KeyboardLayout {
  kb: KeyboardViewport | null;
  // The chrome is out of the way of the typing.
  away: boolean;
  // The page's width when the layout last came to rest. A rotation changes it, and is followed
  // step by step until it stops: the page turns at once, whatever the layout waits for.
  width: number;
}

// Safari's keyboard moves the visual viewport in steps. The layout waits until they stop, so a
// terminal takes one new size; the keyboard covers the old layout meanwhile. In drawn frames too: a
// step comes with a frame, and a slow phone draws few in that time.
export const KEYBOARD_QUIET = 100;
const QUIET_FRAMES = 4;

// The visible part growing by more than the keyboard's suggestions row: the keyboard is going.
export const KEYBOARD_GOING = 60;

// What is laid out now: live, laid (the layout waits for the steps to stop), or the layout without
// a keyboard as soon as it starts to go, so the steps uncover a layout already in place.
export function keyboardLayout(laid: KeyboardLayout, live: KeyboardLayout): KeyboardLayout {
  if (live.width !== laid.width) {
    const still = live.kb?.top === laid.kb?.top && live.kb?.height === laid.kb?.height;
    return still && live.away === laid.away ? laid : { ...live, width: laid.width };
  }
  if (live.kb === null) return laid.kb === null && laid.away === live.away ? laid : live;
  if (laid.kb === null) return laid;
  const going = live.kb.height - laid.kb.height >= KEYBOARD_GOING;
  if (going) return { kb: null, away: false, width: live.width };
  if (live.kb.height !== laid.kb.height || live.away !== laid.away) return laid;
  // Moved and not resized: followed at once.
  return live.kb.top === laid.kb.top ? laid : live;
}

// The keyboard's room and the chrome's leaving in one pass.
export function useKeyboardLayout(away = false): KeyboardLayout {
  const kb = useKeyboardViewport();
  const width = useSyncExternalStore(subscribe, () => window.innerWidth);
  const [laid, setLaid] = useState<KeyboardLayout>({ kb, away, width });
  const now = keyboardLayout(laid, { kb, away, width });
  if (now !== laid) setLaid(now);
  const waits = now.away !== away || now.kb?.height !== kb?.height || now.width !== width;
  useEffect(() => {
    if (!waits) return;
    const from = performance.now();
    let frames = 0;
    const look = () => {
      frames++;
      const quiet = frames >= QUIET_FRAMES && performance.now() - from >= KEYBOARD_QUIET;
      if (quiet) setLaid({ kb, away, width });
      else raf = requestAnimationFrame(look);
    };
    let raf = requestAnimationFrame(look);
    return () => cancelAnimationFrame(raf);
  }, [waits, kb, away, width]);
  return now;
}

// A touch or pen tap sends its mousedown and click in a later task than its pointerup, so the press
// lasts until the task after its click: the layout must not move between press and click. Bounded:
// a release over a frame is never seen, so a buttonless move, the window's blur or PRESS_MAX_MS
// ends it.
let pressUnderWay = false;
let pressCap: number | null = null;
const pointersDown = new Set<number>();
let releaseWait = 0;
// An end meant for one press never ends the next.
let pressSeq = 0;
const pressWatchers = new Set<() => void>();

export const PRESS_MAX_MS = 3000;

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
const onPressRelease = (e: Event): void => {
  pointersDown.delete(pointerOf(e));
  if (!pressUnderWay || pointersDown.size > 0) return;
  stopReleaseWait();
  releaseWait = window.setTimeout(() => setPressed(false), RELEASE_CLICK_MS);
};
const onPressClick = (): void => {
  if (releaseWait !== 0) endSoon();
};
const onPressCancel = (e: Event): void => {
  pointersDown.delete(pointerOf(e));
  if (pressUnderWay && pointersDown.size === 0) endSoon();
};
// The capture a touch holds is lost with its release: that is no end of its own.
const onPressLost = (e: Event): void => {
  if (releaseWait !== 0 || !pointersDown.has(pointerOf(e))) return;
  onPressCancel(e);
};
// Released over a frame, the dashboard never sees the pointerup.
const onPressMove = (e: PointerEvent): void => {
  if (pressUnderWay && releaseWait === 0 && e.buttons === 0) endSoon();
};
const onPressGone = (): void => {
  if (pressUnderWay) setPressed(false);
};
// Not an element's blur: the press itself moves the focus. Not once released: a give at the lift
// puts the keys in a frame (tapGive).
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

// The chrome coming back at a pointerdown moved the pressed button away and its click was lost
// (WebKit).
export function useStillWhilePressed<T>(v: T): T {
  const pressing = useSyncExternalStore(subscribePress, () => pressUnderWay);
  const [kept, setKept] = useState(v);
  const out = pressing ? kept : v;
  if (out !== kept) setKept(out);
  return out;
}
