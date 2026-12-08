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

/**
 * The focus guard (ADR-0015 §6, its first slice; the rule and its limits:
 * docs/adr/0015-implementation-notes.md §1). Every resource is a
 * cross-origin frame, and a frame can take the keys with no act of the
 * user's (ADR-0015 measurements, M-4): a frame focusing its own element,
 * shown or hidden, or one frame calling focus() on another's window. The
 * dashboard (D) is told of none of it when the keys go from frame to frame,
 * so it reads where they are (document.activeElement) every POLL_MS while a
 * frame has them or its window lacks the focus, and at every focus event it
 * does get.
 *
 * The user's act, and nothing else, chooses the frame that has the keys:
 *   - a press in D's own document, or a D element taking the keys within
 *     GIVE_MS of the user's press or key there (the keys are D's until a
 *     frame is chosen: a frame then taking them is taken to be the one
 *     chosen);
 *   - D's own focus call on a frame (markGiven: a pane's "Type in",
 *     full screen, the copy question's Allow), for GIVE_MS;
 *   - a press in a frame: the keys arrive in a frame the pointer is over.
 *     D sees the pointer enter and leave each frame's element
 *     (pointerover, pointerout), not the press itself. Where it has no
 *     knowledge of the pointer (no frame crossing seen yet, or the last
 *     press in D was a touch, which hovers nowhere), the arrival is taken
 *     to be the user's.
 * The keys found in a frame that is not shown, or in a shown frame other
 * than the one chosen without such an act, are a strike: D takes them back
 * at once, into its own document (the Workspace, or the D element the user
 * had them in), never into a frame, not even the one the user chose: on
 * Chromium and WebKit a frame's focus() can land after D's own focus() of
 * another frame, and D's activeElement then names that other frame while
 * the keys are in the thief (measured), a move no read can see. From D's
 * own document every move into a frame shows. A frame's third strike within
 * STRIKE_MS closes its tab (no fight is won by taking the keys back: a frame
 * that takes them again on its blur holds them between any two reads).
 *
 * No message to or from any frame: this reads D's own document only.
 */

/** How often D reads where the keys are, unless one of its own elements has
 * them in a focused window (M-4: every move was seen within one 20 ms read
 * on every engine). Not while the document is hidden. */
export const POLL_MS = 20;

/** After taking the keys back, D takes them again this long after, each
 * time, if its element still has them by its own account (ms): on
 * Chromium a frame's move can land after D's focus(), and D's document
 * then names D's element while the keys are in the frame, with no event
 * (measured: about 7 ms later). Taking the keys off D's element and on
 * again moves them back (measured); a focus() alone does nothing. */
export const RETAKE_AT = [POLL_MS, POLL_MS * 3, POLL_MS * 8] as const;

/** A focus D's own code gives a frame (markGiven) counts as the user's for
 * this long. */
export const GIVE_MS = 1000;
/** Pointer boundary events this soon after the shown frames moved are the
 * browser's own (a frame put under a still pointer): they do not show that
 * this browser reports the pointer crossing into frames. */
export const SETTLE_MS = 300;
/** Strikes against one frame within STRIKE_MS: the last one closes its tab. */
export const STRIKES = 3;
export const STRIKE_MS = 10_000;

/** D's own element, in `chosen` and `over`: no tab has an empty ID. */
const IN_D = '';

const given = new WeakMap<HTMLIFrameElement, number>();

/** D's own code gives `el` the keys (frame-host.ts focus): the user's act,
 * for GIVE_MS. */
export function markGiven(el: HTMLIFrameElement, at: number = performance.now()): void {
  given.set(el, at);
}

export interface GuardFrame {
  /** The tab's ID. */
  id: string;
  el: HTMLIFrameElement;
  /** On screen: in a shown pane of the shown workspace. */
  shown: boolean;
}

/** The keys found where the user did not put them, and taken back. */
export interface Strike {
  /** The tab whose frame had them. */
  frame: string;
  /** Strikes against it within STRIKE_MS, this one included. */
  count: number;
  /** The tab the user chose (to click back into); null: none, or D. */
  chosen: string | null;
  /** The STRIKES-th: its tab is to be closed. */
  closes: boolean;
}

export interface GuardHooks {
  onStrike(s: Strike): void;
  /** D's element for the keys when no frame is to have them (the
   * workspace, while shown); null: the frame is blurred. */
  home(): HTMLElement | null;
}

export class FocusGuard {
  hooks: GuardHooks;
  private readonly doc: Document;
  private readonly now: () => number;
  private frames: readonly GuardFrame[] = [];
  /** The frame the user put the keys in (a tab ID), or IN_D. */
  private chosen = IN_D;
  /** The frame that has the keys and was judged to be allowed them. */
  private accepted: string | null = null;
  /** What the pointer is over: a tab ID, another frame ('?'), IN_D, or
   * null (not known: a touch, or before any report). */
  private over: string | null = null;
  /** A pointer crossing into or out of a frame was reported, not
   * synthesised for a layout change: pointer knowledge counts. */
  private proven = false;
  /** When the shown frames last moved (SETTLE_MS). */
  private movedAt = -Infinity;
  private arrangement = '';
  /** D's element that last had the keys by the user's act. */
  private lastD: HTMLElement | null = null;
  /** D's own focus call under way: its focusin is no act of the user's. */
  private reclaiming = false;
  /** When the user last pressed or typed in D's own document. */
  private actedAt = -Infinity;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly strikes = new Map<string, number[]>();
  private holderId: string | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(doc: Document, hooks: GuardHooks, now: () => number = () => performance.now()) {
    this.doc = doc;
    this.hooks = hooks;
    this.now = now;
  }

  /** The tab whose frame has the keys now, as last read; null: none. */
  get holder(): string | null {
    return this.holderId;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** The frames D holds, and whether each is shown; `arrangement` changes
   * whenever where they are drawn does. */
  setFrames(frames: readonly GuardFrame[], arrangement: string): void {
    this.frames = frames;
    if (arrangement !== this.arrangement) {
      this.arrangement = arrangement;
      this.movedAt = this.now();
    }
    for (const id of [...this.strikes.keys()]) if (!frames.some((f) => f.id === id)) this.strikes.delete(id);
    this.check();
  }

  /** Listens; returns the stop. */
  start(): () => void {
    const doc = this.doc;
    const win = doc.defaultView;
    const onOver = (e: Event) => {
      const t = e.target;
      if (t instanceof HTMLIFrameElement) {
        this.over = this.idOf(t) ?? '?';
        this.crossed();
      } else this.over = pointerType(e) === 'touch' ? null : IN_D;
    };
    const onOut = (e: Event) => {
      if (!(e.target instanceof HTMLIFrameElement)) return;
      // Out of the frame: into D, or into another frame, whose pointerover
      // comes next.
      this.over = IN_D;
      this.crossed();
    };
    // A press in D's own document (one over a frame goes to the frame).
    const onDown = (e: Event) => {
      this.chosen = IN_D;
      this.actedAt = this.now();
      if (pointerType(e) === 'touch') this.over = null;
    };
    // A key in D's own document: the user's, but it chooses nothing by
    // itself (after a frame's top.focus() the keys are on D's body, and the
    // user's next letter lands there); a D element it puts the keys in does.
    const onKey = () => {
      this.actedAt = this.now();
    };
    // D's own element takes the keys right after the user's press or key in
    // D (a click, Tab, a dialog it opens): D's is the choice. Not otherwise:
    // WebKit puts the keys on D's last element on the way from one frame to
    // another (a frame's focus() of a window). A frame's element is D's to
    // read.
    const onFocusIn = (e: Event) => {
      const t = e.target;
      if (t instanceof HTMLIFrameElement) {
        this.schedule();
        return;
      }
      if (
        !this.reclaiming &&
        t instanceof HTMLElement &&
        t !== doc.body &&
        this.now() - this.actedAt < GIVE_MS
      ) {
        this.lastD = t;
        this.chosen = IN_D;
      }
      this.check();
    };
    const onMoved = () => {
      this.movedAt = this.now();
    };
    // Mid-move the body has the keys: the next read sees where they went
    // (a read now would blank the ring for a moment).
    const onFocusOut = () => this.schedule();
    doc.addEventListener('pointerover', onOver, true);
    doc.addEventListener('pointerout', onOut, true);
    doc.addEventListener('pointerdown', onDown, true);
    doc.addEventListener('keydown', onKey, true);
    doc.addEventListener('focusin', onFocusIn, true);
    doc.addEventListener('focusout', onFocusOut, true);
    doc.addEventListener('visibilitychange', this.check);
    win?.addEventListener('blur', this.onBlur);
    win?.addEventListener('focus', this.check);
    win?.addEventListener('resize', onMoved);
    this.check();
    return () => {
      doc.removeEventListener('pointerover', onOver, true);
      doc.removeEventListener('pointerout', onOut, true);
      doc.removeEventListener('pointerdown', onDown, true);
      doc.removeEventListener('keydown', onKey, true);
      doc.removeEventListener('focusin', onFocusIn, true);
      doc.removeEventListener('focusout', onFocusOut, true);
      doc.removeEventListener('visibilitychange', this.check);
      win?.removeEventListener('blur', this.onBlur);
      win?.removeEventListener('focus', this.check);
      win?.removeEventListener('resize', onMoved);
      if (this.timer !== null) clearInterval(this.timer);
      this.timer = null;
    };
  }

  /** D's window lost the keys. Read once the move is done: a focus() of
   * D's own inside this event is undone by the move still under way, and
   * the keys land in the frame while D's document names its own element
   * (Chromium, WebKit: measured). */
  private readonly onBlur = (): void => {
    setTimeout(this.check, 0);
  };

  /** Reads where the keys are and acts on it. */
  check = (): void => {
    const f = this.frameWithKeys();
    if (f === undefined) {
      this.accepted = null;
      this.setHolder(null);
    } else {
      this.setHolder(f.id);
      if (this.accepted !== f.id || !f.shown) this.judge(f);
    }
    this.schedule();
  };

  private frameWithKeys(): GuardFrame | undefined {
    const a = this.doc.activeElement;
    return a instanceof HTMLIFrameElement ? this.frames.find((x) => x.el === a) : undefined;
  }

  private idOf(el: HTMLIFrameElement): string | undefined {
    return this.frames.find((f) => f.el === el)?.id;
  }

  private crossed(): void {
    if (this.now() - this.movedAt >= SETTLE_MS) this.proven = true;
  }

  private wasGiven(el: HTMLIFrameElement): boolean {
    const at = given.get(el);
    return at !== undefined && this.now() - at < GIVE_MS;
  }

  /** The pointer may be over the frame: over it, or not known. */
  private mayBeOver(id: string): boolean {
    return !this.proven || this.over === null || this.over === id;
  }

  private judge(f: GuardFrame): void {
    if (!f.shown) {
      if (this.chosen === f.id) {
        // The pane the user typed in stopped being shown, by no act of
        // theirs here (another device's layout, say): the keys come back
        // to D, and nothing is struck. Not to D's last element, a button
        // the next Enter typed for the terminal would press (ADR §6.3
        // rule 3): to the Workspace itself, where a key does nothing.
        this.reclaim(f);
        this.chosen = IN_D;
        return;
      }
      this.strike(f);
      return;
    }
    if (this.chosen === f.id || this.chosen === IN_D || this.wasGiven(f.el) || this.mayBeOver(f.id)) {
      this.chosen = f.id;
      this.accepted = f.id;
      return;
    }
    this.strike(f);
  }

  private strike(f: GuardFrame): void {
    const t = this.now();
    const list = (this.strikes.get(f.id) ?? []).filter((x) => t - x < STRIKE_MS);
    list.push(t);
    this.strikes.set(f.id, list);
    const chosen = this.frames.find((x) => x.id === this.chosen && x.id !== f.id && x.shown)?.id ?? null;
    this.reclaim(f);
    this.hooks.onStrike({ frame: f.id, count: list.length, chosen, closes: list.length >= STRIKES });
  }

  /** Takes the keys from f into D's own document: to the D element the
   * user had them in if D was their choice, else to the Workspace (a
   * button there would take the next Enter typed for a terminal, ADR §6.3
   * rule 3), else D's body: off another page, the Workspace is not drawn,
   * and WebKit leaves the keys in a frame whose element is blurred (CI's
   * WebKit lanes: the tab was closed on its third read). */
  private reclaim(f: GuardFrame): void {
    this.reclaiming = true;
    try {
      const to = this.chosen === IN_D ? this.homeElement() : this.hooks.home();
      to?.focus({ preventScroll: true });
      if (this.doc.activeElement === f.el) this.toBody();
      if (to !== null) for (const ms of RETAKE_AT) setTimeout(() => this.retake(to), ms);
    } finally {
      this.reclaiming = false;
    }
    this.accepted = null;
    this.setHolder(this.frameWithKeys()?.id ?? null);
  }

  /** The keys to D's body: through an element of D's own, focused and
   * removed (a frame element's blur() alone leaves them in the frame on
   * WebKit). */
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

  /** RETAKE_AT: off and on again, if `to` has the keys by D's account. */
  private retake(to: HTMLElement): void {
    if (this.doc.activeElement !== to) return;
    this.reclaiming = true;
    try {
      to.blur();
      to.focus({ preventScroll: true });
    } finally {
      this.reclaiming = false;
    }
  }

  private homeElement(): HTMLElement | null {
    const d = this.lastD;
    if (d !== null && d.isConnected && d.getClientRects().length > 0 && !d.matches(':disabled')) return d;
    return this.hooks.home();
  }

  /** Reads every POLL_MS while the document is shown, unless one of D's own
   * elements has the keys in a focused window: a frame taking them from
   * there blurs D's window, and that is read right after. (Firefox's blur comes
   * before the frame is the active element: the body is no such element.) */
  private schedule(): void {
    const a = this.doc.activeElement;
    const inD = a instanceof HTMLElement && !(a instanceof HTMLIFrameElement) && a !== this.doc.body;
    const want = this.doc.visibilityState === 'visible' && !(inD && this.doc.hasFocus());
    if (want && this.timer === null) this.timer = setInterval(this.check, POLL_MS);
    else if (!want && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private setHolder(id: string | null): void {
    if (id === this.holderId) return;
    this.holderId = id;
    for (const fn of this.listeners) fn();
  }
}

/** A pointer event's pointerType; '' for one without (jsdom's MouseEvent). */
function pointerType(e: Event): string {
  return 'pointerType' in e && typeof e.pointerType === 'string' ? e.pointerType : '';
}
