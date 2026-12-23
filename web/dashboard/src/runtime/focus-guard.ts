// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A cross-origin frame can take the keys with no act of the user's and the dashboard gets no event,
// so it polls document.activeElement. A frame holds the keys only by the dashboard's own give
// (markGiven); one found with them otherwise is struck. Terminals are never blamed, hidden or
// closed.

// Measured: every move was seen within one 20 ms read on every engine.
export const POLL_MS = 20;
// No event says the window regained focus with a frame holding the keys, so it still reads, slower.
export const AWAY_POLL_MS = 100;

// On Chromium a frame's move can land about 7 ms after the dashboard's focus() with no event.
// Taking the keys off the element and on again moves them back; focus() alone does nothing.
export const RETAKE_AT = [POLL_MS, POLL_MS * 3, POLL_MS * 8] as const;

export const GIVE_MS = 1000;
// Chromium lands focus late on a frame just hidden (measured 23 to 55 ms after the hide): not the
// frame's act.
export const LAND_MS = 200;
// Past RETAKE_AT's last (160 ms) and LAND_MS: a give landing late on Chromium and WebKit, not the
// left frame's act.
export const LEAVE_MS = 250;
// Past the last re-take.
export const HIDE_MS = 300;
export const STRIKES = 3;
export const STRIKE_MS = 10 * 60_000;
// Typing meant for the frame must not press a button, move by Tab or open a dialog.
export const SWALLOW_MS = 800;
// A key released in another window is never seen released.
export const SWALLOW_MAX_MS = 5000;
// Keys typed into a terminal whose share just ended (`rm -rf bu`, Tab, Enter) must not press the
// next button and hand the keys to another frame.
export const HUSH_MS = 800;

let given: { el: HTMLIFrameElement; at: number } | null = null;
const gaveAt = new WeakMap<HTMLIFrameElement, number>();

export function markGiven(el: HTMLIFrameElement, at: number = performance.now()): void {
  given = { el, at };
  gaveAt.set(el, at);
  active?.gave();
}

export function keysBack(el: () => HTMLIFrameElement | null, give: () => void): void {
  setTimeout(() => {
    const f = el();
    if (f === null || !f.isConnected) return;
    const a = f.ownerDocument.activeElement;
    if (a instanceof HTMLElement && typable(a)) return;
    give();
  }, 0);
}

let active: FocusGuard | null = null;

export function grantMark(id: string): number | null {
  return active !== null && active.granted === id ? active.struckTimes(id) : null;
}

export function struckSince(id: string, mark: number): boolean {
  return active === null || active.struckTimes(id) !== mark;
}

export interface GuardFrame {
  id: string;
  el: HTMLIFrameElement;
  kind: 'terminal' | 'app';
  shown: boolean;
}

export interface Strike {
  frame: string;
  kind: 'terminal' | 'app';
  count: number;
  had: string | null;
  last: boolean;
}

export interface GuardHooks {
  onStrike(s: Strike): void;
  home(): HTMLElement | null;
  give(id: string): void;
  rearm(id: string): void;
  // A held give is dropped so it cannot pull the rest of a typed line out of the field into that
  // frame.
  userField(): void;
  moved?(id: string, auto: boolean): void;
}

export interface FramesChange {
  auto?: boolean;
}

type Seen = 'frame' | 'd' | 'none';

export class FocusGuard {
  hooks: GuardHooks;
  private readonly doc: Document;
  private readonly now: () => number;
  private frames: readonly GuardFrame[] = [];
  private grantedId: string | null = null;
  private lastD: HTMLElement | null = null;
  private lastEl: HTMLElement | null = null;
  private seen: Seen = 'none';
  // The frame's own answer to the last give may land after the user moved on (13 ms seen on
  // Chromium);
  // excused once, within GIVE_MS.
  private answered: { el: HTMLIFrameElement; at: number } | null = null;
  private readonly hiddenAt = new Map<HTMLIFrameElement, number>();
  // D's own focus call under way: its focusin is not where the user was.
  private reclaiming = false;
  private leaving: { el: HTMLIFrameElement; at: number } | null = null;
  // The last give, if made while the window was without the focus (onFocus).
  private unfocused: { el: HTMLIFrameElement; at: number } | null = null;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private timerMs = 0;
  private readonly pending = new Set<ReturnType<typeof setTimeout>>();
  private readonly strikes = new Map<string, number[]>();
  private readonly struck = new Map<string, number>();
  private readonly hidden = new Set<HTMLIFrameElement>();
  private holderId: string | null = null;
  private swallow: { until: number; held: Set<string> } | null = null;
  private readonly autoHidden = new Set<string>();
  private hushUntil = -Infinity;
  private hushReleased: Set<string> | null = null;
  private readonly listeners = new Set<() => void>();

  private readonly lateLanding: boolean;

  constructor(
    doc: Document,
    hooks: GuardHooks,
    now: () => number = () => performance.now(),
    lateLanding: boolean = chromium(doc),
  ) {
    this.doc = doc;
    this.hooks = hooks;
    this.now = now;
    this.lateLanding = lateLanding;
  }

  get holder(): string | null {
    return this.holderId;
  }

  struckTimes(id: string): number {
    return this.struck.get(id) ?? 0;
  }

  get granted(): string | null {
    return this.grantedId;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  setFrames(frames: readonly GuardFrame[], change: FramesChange = {}): void {
    const t = this.now();
    const was = new Map(this.frames.map((f) => [f.el, f.shown]));
    for (const f of frames) {
      if (f.shown) {
        this.hiddenAt.delete(f.el);
        this.autoHidden.delete(f.id);
      } else if (was.get(f.el) === true) {
        this.hiddenAt.set(f.el, t);
        if (change.auto === true) this.autoHidden.add(f.id);
      }
    }
    for (const el of [...this.hiddenAt.keys()])
      if (!frames.some((f) => f.el === el)) this.hiddenAt.delete(el);
    for (const id of [...this.autoHidden]) if (!frames.some((f) => f.id === id)) this.autoHidden.delete(id);
    this.frames = frames;
    for (const id of [...this.strikes.keys()]) if (!frames.some((f) => f.id === id)) this.strikes.delete(id);
    const gone = this.grantedId;
    if (gone !== null && !frames.some((f) => f.id === gone)) {
      this.setGranted(null);
      const a = this.doc.activeElement;
      if (change.auto === true && (a === null || a === this.doc.body)) this.moved(gone, true);
    }
    this.check();
  }

  private moved(id: string, auto: boolean): void {
    if (auto) {
      this.hushUntil = this.now() + HUSH_MS;
      this.hushReleased = new Set();
      const home = this.hooks.home();
      const a = this.doc.activeElement;
      if (home !== null && (a === null || a === this.doc.body)) home.focus({ preventScroll: true });
    }
    this.autoHidden.delete(id);
    this.hooks.moved?.(id, auto);
  }

  // Otherwise every give to the new element would be taken for an unknown frame's grab. Strikes
  // stay:
  // they are the tab's.
  swap(was: HTMLIFrameElement, el: HTMLIFrameElement): void {
    if (this.stopped) return;
    const f = this.frames.find((x) => x.el === was);
    if (f === undefined) return;
    this.frames = this.frames.map((x) => (x.el === was ? { ...x, el } : x));
    if (this.grantedId === f.id) this.setGranted(null);
    if (given?.el === was) given = null;
    if (this.answered?.el === was) this.answered = null;
    if (this.leaving?.el === was) this.leaving = null;
    this.hiddenAt.delete(was);
    if (this.hidden.delete(was)) was.hidden = false;
    this.check();
  }

  // Read now, not at the next poll. Rearmed only if the read finds it the granted frame: a push
  // into
  // it stays unarmed.
  keys(id: string, has: boolean): void {
    if (this.stopped) return;
    this.check();
    if (has && this.grantedId === id) this.hooks.rearm(id);
  }

  gave(): void {
    if (this.stopped) return;
    this.unfocused = this.doc.hasFocus() ? null : given;
    this.schedule();
  }

  start(): () => void {
    const doc = this.doc;
    const win = doc.defaultView;
    this.stopped = false;
    // Not an alias: the started guard, read by grantMark.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    active = this;
    const onFocusIn = (e: Event) => {
      if (!this.reclaiming && e.target instanceof HTMLElement && typable(e.target)) this.hooks.userField();
      if (this.leaving !== null && e.target !== this.leaving.el) this.leaving = null;
      if (e.target instanceof HTMLIFrameElement || this.reclaiming) this.schedule();
      else this.check();
    };
    // Mid-move the body has the keys; a read now would blank the ring for a moment.
    const onFocusOut = () => this.schedule();
    // Chromium can hand a press inside a frame to the frame's element here instead, the frame
    // getting none of it. Its default moves the keys to this document and then back to the frame,
    // which the reads would take for the frame grabbing them: the user's click would lose them,
    // with a note blaming the terminal. The frame granted them keeps them.
    const onMouseDown = (e: MouseEvent) => {
      const g = this.grantedId;
      if (g !== null && e.target === this.frames.find((f) => f.id === g)?.el) e.preventDefault();
    };
    const keys = ['keydown', 'keypress', 'keyup'] as const;
    doc.addEventListener('focusin', onFocusIn, true);
    doc.addEventListener('focusout', onFocusOut, true);
    doc.addEventListener('mousedown', onMouseDown, true);
    doc.addEventListener('visibilitychange', this.check);
    for (const k of keys) win?.addEventListener(k, this.onKey, true);
    win?.addEventListener('blur', this.onBlur);
    win?.addEventListener('focus', this.onFocus);
    this.check();
    return () => {
      this.stopped = true;
      if (active === this) active = null;
      doc.removeEventListener('focusin', onFocusIn, true);
      doc.removeEventListener('focusout', onFocusOut, true);
      doc.removeEventListener('mousedown', onMouseDown, true);
      doc.removeEventListener('visibilitychange', this.check);
      for (const k of keys) win?.removeEventListener(k, this.onKey, true);
      win?.removeEventListener('blur', this.onBlur);
      win?.removeEventListener('focus', this.onFocus);
      this.stopTimer();
      for (const t of this.pending) clearTimeout(t);
      this.pending.clear();
      for (const el of this.hidden) el.hidden = false;
      this.hidden.clear();
    };
  }

  // A focus() inside this event is undone by the move still under way: the keys land in the frame
  // while the document names its own element (Chromium, WebKit).
  private readonly onBlur = (): void => {
    this.later(this.check, 0);
  };

  // A frame's new document takes the window's focus away for a moment on Chromium. A give made then
  // lands in the frame, and the window's focus, coming back after it, puts the document on its body:
  // the frame has the keys and stays covered. Give once more, after this event, unless another give
  // came or the window's focus went again meanwhile.
  private readonly onFocus = (): void => {
    const g = this.unfocused;
    this.check();
    if (g === null) return;
    if (!this.lateLanding || this.now() - g.at >= LAND_MS) {
      this.unfocused = null;
      return;
    }
    this.later(() => {
      if (this.unfocused !== g || !this.doc.hasFocus()) return;
      const f = this.frames.find((x) => x.el === g.el && x.shown);
      if (f !== undefined && this.doc.activeElement === this.doc.body) this.hooks.give(f.id);
      // After the give, which would name itself here: once is once.
      this.unfocused = null;
    }, 0);
  };

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.type === 'keydown' && e.target instanceof HTMLElement && typable(e.target)) this.hooks.userField();
    const t = this.now();
    const key = e.code !== '' ? e.code : e.key;
    if (
      (e.key === 'Enter' ||
        e.key === ' ' ||
        e.code === 'Space' ||
        e.code === 'Enter' ||
        e.code === 'NumpadEnter') &&
      !(e.target instanceof HTMLElement && typable(e.target))
    ) {
      if (this.hushReleased !== null && t >= this.hushUntil + SWALLOW_MAX_MS) this.hushReleased = null;
      if (e.type === 'keyup' || (e.type === 'keydown' && !e.repeat && t >= this.hushUntil))
        this.hushReleased?.add(key);
      const heldOver =
        e.type !== 'keyup' && e.repeat && this.hushReleased !== null && !this.hushReleased.has(key);
      if (this.now() < this.hushUntil || heldOver) {
        if (e.type === 'keyup') this.swallow?.held.delete(key);
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
    }
    const s = this.swallow;
    if (s === null) return;
    if (e.type === 'keydown') {
      const fresh = !e.repeat && !heldModifier(e);
      if (t >= s.until + SWALLOW_MAX_MS || (fresh && t >= s.until && s.held.size === 0)) {
        this.swallow = null;
        return;
      }
      s.held.add(key);
    } else if (e.type === 'keyup') s.held.delete(key);
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  check = (): void => {
    if (this.stopped) return;
    const a = this.doc.activeElement;
    if (this.leaving !== null && a !== this.leaving.el) this.leaving = null;
    if (a instanceof HTMLIFrameElement) {
      const f = this.frames.find((x) => x.el === a);
      if (f === undefined) {
        this.reclaim(a, null);
      } else {
        this.setHolder(f.id);
        this.judge(f);
      }
    } else {
      this.setHolder(null);
      this.setGranted(null);
      if (a instanceof HTMLElement && a !== this.doc.body && a !== this.hooks.home()) {
        this.lastD = typable(a) ? a : null;
        this.lastEl = a;
        this.seen = 'd';
      } else {
        this.lastD = null;
        this.lastEl = null;
        this.seen = 'none';
      }
    }
    this.schedule();
  };

  private judge(f: GuardFrame): void {
    if (this.grantedId === f.id) {
      if (f.shown && !this.givenElsewhere(f.el)) return;
      if (!f.shown) {
        this.reclaim(f.el, null);
        this.moved(f.id, this.autoHidden.has(f.id));
        return;
      }
      // This grant ended with the user's act even if the keys have not left yet: a frame that
      // pushes them
      // straight back finds it not granted.
      this.setGranted(null);
      this.leaving = { el: f.el, at: given?.at ?? this.now() };
    }
    const l = this.leaving;
    if (l !== null && l.el === f.el) {
      // Tied to that give: a later give grants no new grace.
      if (given !== null && given.at === l.at && this.now() - l.at < LEAVE_MS) return;
      this.leaving = null;
      // The give did not land in time: the keys come back with no strike, and the frame's late
      // answer no
      // longer excuses it.
      if (this.answered?.el === f.el) this.answered = null;
      // No re-takes: on Chromium the document names the Workspace while that give lands, and a
      // re-take
      // would undo it.
      const g = given;
      const pane = g === null ? undefined : this.frames.find((x) => x.el === g.el && x.shown);
      const again = g !== null && pane !== undefined && this.now() - g.at < GIVE_MS;
      this.reclaim(f.el, null, false, !again);
      if (again) {
        this.hooks.give(pane.id);
        this.schedule();
      }
      return;
    }
    if (f.shown && this.wasGiven(f.el)) {
      this.answered = { el: f.el, at: given?.at ?? this.now() };
      given = null;
      this.lastD = null;
      this.lastEl = null;
      this.seen = 'frame';
      this.setGranted(f.id);
      return;
    }
    const late = this.answered;
    if (late !== null && late.el === f.el && this.now() - late.at < GIVE_MS) {
      // Once: a second time is the frame's own.
      this.answered = null;
      this.reclaim(f.el, this.seen === 'd' ? this.lastEl : null, true);
      return;
    }
    const hid = this.hiddenAt.get(f.el);
    if (this.lateLanding && !f.shown && hid !== undefined && this.now() - hid < LAND_MS) {
      // Chromium's late landing on a frame just hidden: no strike, once per hide. Give again: the
      // window
      // alone left a terminal's grid without the keys. Firefox and WebKit land nothing late, and
      // WebKit
      // lets a hidden frame focus itself, so there it is struck.
      this.hiddenAt.delete(f.el);
      const to = this.frames.find((x) => x.id === this.grantedId && x.shown);
      if (to !== undefined) {
        this.hooks.give(to.id);
        this.schedule();
      } else this.reclaim(f.el, this.seen === 'd' ? this.lastEl : null, true);
      return;
    }
    this.strike(f);
  }

  private strike(f: GuardFrame): void {
    const t = this.now();
    this.struck.set(f.id, (this.struck.get(f.id) ?? 0) + 1);
    const had = this.grantedId !== null && this.grantedId !== f.id ? this.grantedId : null;
    const from = this.seen;
    let count = 0;
    if (f.kind === 'app') {
      const list = (this.strikes.get(f.id) ?? []).filter((x) => t - x < STRIKE_MS);
      list.push(t);
      this.strikes.set(f.id, list);
      count = list.length;
    }
    const back = from === 'd' ? this.lastD : null;
    this.reclaim(f.el, back);
    if (back === null || this.doc.activeElement !== back)
      this.swallow = { until: t + SWALLOW_MS, held: new Set() };
    // Not hidden while it held the keys, an app on Firefox was struck again at the next reads and
    // closed.
    if (f.kind === 'app') this.hide(f.el);
    // A terminal never takes the keys itself, so this is a push; except its late answer to a give
    // of
    // D's within GIVE_MS.
    if (f.kind === 'terminal' && from === 'none' && t - (gaveAt.get(f.el) ?? -Infinity) < GIVE_MS) return;
    this.hooks.onStrike({ frame: f.id, kind: f.kind, count, had, last: count >= STRIKES });
  }

  // Never into a button, which the next Enter typed for a terminal would press. Off the Workspace's
  // page, the body: WebKit leaves the keys in a frame whose element is blurred.
  private reclaim(el: HTMLIFrameElement, back: HTMLElement | null, any = false, retakes = true): void {
    this.reclaiming = true;
    try {
      const field =
        back !== null && back.isConnected && back.getClientRects().length > 0 && (any || typable(back))
          ? back
          : null;
      const home = field === null ? this.hooks.home() : null;
      (field ?? home)?.focus({ preventScroll: true });
      if (this.doc.activeElement === el) this.toBody();
      // Only on the Workspace: off and on again on a field would cancel an input method's
      // composition.
      if (home !== null && retakes) for (const ms of RETAKE_AT) this.later(() => this.retake(home), ms);
    } finally {
      this.reclaiming = false;
    }
    this.setGranted(null);
    const now = this.doc.activeElement;
    if (now instanceof HTMLIFrameElement) this.setHolder(this.frames.find((x) => x.el === now)?.id ?? null);
    else this.check();
  }

  // A frame element's blur() alone leaves the keys in the frame on WebKit.
  private toBody(): void {
    const sink = this.doc.createElement('span');
    sink.tabIndex = -1;
    sink.style.position = 'fixed';
    sink.style.top = '0';
    sink.style.left = '0';
    this.doc.body.append(sink);
    sink.focus({ preventScroll: true });
    sink.remove();
  }

  private hide(el: HTMLIFrameElement): void {
    el.hidden = true;
    this.hidden.add(el);
    this.later(() => {
      el.hidden = false;
      this.hidden.delete(el);
    }, HIDE_MS);
  }

  private retake(to: HTMLElement): void {
    if (this.stopped || this.doc.activeElement !== to) return;
    this.reclaiming = true;
    try {
      to.blur();
      to.focus({ preventScroll: true });
    } finally {
      this.reclaiming = false;
    }
  }

  private later(fn: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.pending.delete(t);
      fn();
    }, ms);
    this.pending.add(t);
  }

  private wasGiven(el: HTMLIFrameElement): boolean {
    return given !== null && given.el === el && this.now() - given.at < GIVE_MS;
  }

  private givenElsewhere(el: HTMLIFrameElement): boolean {
    return given !== null && given.el !== el && this.now() - given.at < GIVE_MS;
  }

  // Firefox's blur comes before the frame is the active element. While a give is under way, read at
  // POLL_MS even with the window blurred: on Chromium the frame can take the keys with no event,
  // and
  // the user's press on its cover was then lost.
  private schedule(): void {
    if (this.stopped) return;
    const a = this.doc.activeElement;
    const frame = a instanceof HTMLIFrameElement;
    const inD = !frame && a instanceof HTMLElement && a !== this.doc.body;
    const focused = this.doc.hasFocus();
    const giving = given !== null && this.now() - given.at < GIVE_MS;
    let ms = 0;
    if (this.doc.visibilityState === 'visible') {
      if (focused && !inD) ms = POLL_MS;
      else if (!focused && frame) ms = AWAY_POLL_MS;
      else if (!focused && giving) ms = POLL_MS;
    }
    if (ms === this.timerMs && (ms === 0) === (this.timer === null)) return;
    this.stopTimer();
    if (ms > 0) {
      this.timer = setInterval(this.check, ms);
      this.timerMs = ms;
    }
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.timerMs = 0;
  }

  private setHolder(id: string | null): void {
    if (id === this.holderId) return;
    this.holderId = id;
    this.notify();
  }

  private setGranted(id: string | null): void {
    if (id === this.grantedId) return;
    this.grantedId = id;
    this.notify();
  }

  private notify(): void {
    for (const fn of this.listeners) fn();
  }
}

export function chromium(doc: Document): boolean {
  return /\bChrom(e|ium)\//.test(doc.defaultView?.navigator.userAgent ?? '');
}

function heldModifier(e: KeyboardEvent): boolean {
  return (
    (e.ctrlKey && e.key !== 'Control') ||
    (e.metaKey && e.key !== 'Meta') ||
    (e.altKey && e.key !== 'Alt') ||
    (e.shiftKey && e.key !== 'Shift')
  );
}

export function typable(el: HTMLElement): boolean {
  if (el.isContentEditable || el instanceof HTMLTextAreaElement) return !el.matches(':disabled');
  if (!(el instanceof HTMLInputElement)) return false;
  const notText = [
    'button',
    'submit',
    'reset',
    'checkbox',
    'radio',
    'file',
    'image',
    'range',
    'color',
    'hidden',
  ];
  return !notText.includes(el.type) && !el.disabled;
}
