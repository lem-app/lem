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
 * shown or hidden, `parent.focus()`, or one frame calling focus() on
 * another's window. The dashboard (D) is told of none of it when the keys go
 * from frame to frame, so it reads where they are (document.activeElement)
 * every POLL_MS while a frame or the body has them, and at every focus event
 * it does get.
 *
 * The rule: a frame has the keys only by D's own focus call (FrameHost.focus,
 * markGiven): a press on the pane's cover, its "Type in", a tab switch, full
 * screen, the copy question's Allow. Every frame without the keys that way
 * lies under a cover of D's (WorkspaceView), so a press meant for it is D's
 * to act on. The frame given the keys keeps them while D's document names
 * it (a window blur and refocus keep them there); once they leave it, it is
 * covered again. A frame found with the keys any other way is a strike,
 * whatever the pointer does: D takes the keys at once into its own document,
 * never into a frame (on Chromium and WebKit a frame's focus() can land
 * after D's own focus() of another frame, measured), and for a while
 * swallows what the user was typing (SWALLOW_MS).
 *
 * D's give is its focus() of the frame's window and the frame's own focus,
 * asked for by D (FrameHost.focus sends `focus`): after D's own
 * iframe.focus(), a sibling's grab is a move D's document never shows on
 * Chromium and WebKit (measured).
 *
 * An app found with the keys is hidden (display: none) for HIDE_MS while D
 * takes them back: on Chromium a frame that takes them again at once lands
 * after D's focus() unseen, and a hidden frame cannot focus itself there
 * (measured). Terminals run Lem's own code: one found with the keys is a
 * sibling's push, or the terminal focusing itself as it connects; it is never
 * blamed, hidden or closed. An app's STRIKES-th strike within STRIKE_MS is
 * its last (WorkspaceView closes its tab).
 */

/** How often D reads where the keys are while its window is focused and a
 * frame or the body has them (M-4: every move was seen within one 20 ms read
 * on every engine). Not while the document is hidden. */
export const POLL_MS = 20;
/** The same while the browser window is not focused and a frame has the
 * keys: no key can be typed then, but no event tells D when the window is
 * focused again with a frame holding the keys, so it still reads, slower. */
export const AWAY_POLL_MS = 100;

/** After taking the keys back to the Workspace, D takes them again this long
 * after, each time, if the Workspace still has them by its own account (ms):
 * on Chromium a frame's move can land after D's focus(), and D's document
 * then names D's element while the keys are in the frame, with no event
 * (measured: about 7 ms later). Taking the keys off the element and on again
 * moves them back (measured); a focus() alone does nothing. */
export const RETAKE_AT = [POLL_MS, POLL_MS * 3, POLL_MS * 8] as const;

/** D's own focus call on a frame (markGiven) gives it the keys if they
 * arrive within this long. Within it too, once the call is used, the
 * frame's own answer to it (its `focus` message: the grid, the app's content)
 * landing after the user moved the keys on is taken back with no strike
 * (answered). */
export const GIVE_MS = 1000;
/** A frame D has just hidden (its tab switched away, the Workspace's page
 * left), found with the keys within this long of it (ms): Chromium's late
 * landing, not its act (Chromium refuses a hidden frame's own focus()).
 * Measured: 23 to 55 ms after the hide, up to three times in a row, locally
 * and on CI. */
export const LAND_MS = 200;
/** The frame a give leaves, still found with the keys this long after the
 * give (ms), while they have been seen nowhere else since: the give landing
 * late (Chromium, WebKit: RETAKE_AT's last, 160 ms, and LAND_MS's 200 ms,
 * measured), not its act. Past it the keys are taken back to D, uncounted;
 * once they were elsewhere, the frame found with them took them back on its
 * own, and is struck (reviews of c7cac03d, R4-S2-1, and 48c7f94b, V5-S3-2). */
export const LEAVE_MS = 250;
/** An app found with the keys is hidden this long (ms): past the last
 * re-take (RETAKE_AT). */
export const HIDE_MS = 300;
/** An app's strikes within STRIKE_MS: the STRIKES-th is its last. */
export const STRIKES = 3;
export const STRIKE_MS = 10 * 60_000;
/** After a strike, keys in D are swallowed this long, and until every key
 * held then is released: typing meant for the frame must not press a
 * button, move by Tab or open a dialog (ADR §6.3 rule 3). */
export const SWALLOW_MS = 800;
/** A key whose release D never sees (let go in another window) holds the
 * swallow no longer than this past SWALLOW_MS. */
export const SWALLOW_MAX_MS = 5000;
/** After the frame with the keys stops being shown by no act of the user's
 * on this device (another device's document, an inventory read, a share's
 * end), Enter and Space do nothing in D's chrome this long (ADR-0015 §6.3
 * rule 3, as CopyAsk arms its buttons): `rm -rf bu`, Tab, Enter typed into a
 * terminal whose share ends after `bu` cannot press the next button, a
 * pane's Type in, and so hand the keys to another frame. */
export const HUSH_MS = 800;

/** D's last give, until used: one at a time, so a give the frame never
 * answered ends at the next. */
let given: { el: HTMLIFrameElement; at: number } | null = null;
/** When D last gave each frame the keys, used or not. */
const gaveAt = new WeakMap<HTMLIFrameElement, number>();

/** D's own code gives `el` the keys (frame-host.ts focus). The guard reads
 * on while the give is under way (FocusGuard.gave). */
export function markGiven(el: HTMLIFrameElement, at: number = performance.now()): void {
  given = { el, at };
  gaveAt.set(el, at);
  active?.gave();
}

/**
 * After a modal dialog of D's closed (Connection, opened from a pane's or
 * the tab's own status): the keys back to the frame that had them when it
 * was opened (the caller's reading, at the press that opened it, before the
 * press moved them), by D's own give, so typing goes on without a click.
 * Once the dialog has handed the focus back to its opener. Not if the user
 * put the keys in a field of D's meanwhile, nor to a frame no longer in the
 * page.
 */
export function keysBack(el: () => HTMLIFrameElement | null, give: () => void): void {
  setTimeout(() => {
    const f = el();
    if (f === null || !f.isConnected) return;
    const a = f.ownerDocument.activeElement;
    if (a instanceof HTMLElement && typable(a)) return;
    give();
  }, 0);
}

/** The guard started last (the Workspace's), until it stops. */
let active: FocusGuard | null = null;

/** The Workspace's guard reading, for a press on a pane's connection status
 * (V5-S3-1): whether the tab's frame has the keys by D's give (granted),
 * and if so its strikes so far; null: it has not. */
export function grantMark(id: string): number | null {
  return active !== null && active.granted === id ? active.struckTimes(id) : null;
}

/** Whether the tab's frame was struck since grantMark gave `mark`. */
export function struckSince(id: string, mark: number): boolean {
  return active === null || active.struckTimes(id) !== mark;
}

export interface GuardFrame {
  /** The tab's ID. */
  id: string;
  el: HTMLIFrameElement;
  kind: 'terminal' | 'app';
  /** On screen: in a shown pane of the shown workspace. */
  shown: boolean;
}

/** The keys found in a frame D did not give them to, and taken back. */
export interface Strike {
  /** The tab whose frame had them. */
  frame: string;
  kind: 'terminal' | 'app';
  /** An app's strikes within STRIKE_MS, this one included; 0 for a
   * terminal (never counted). */
  count: number;
  /** The tab whose frame had the keys by D's call just before: where the
   * user was typing (to click back into); null: none. */
  had: string | null;
  /** An app's STRIKES-th: its last. */
  last: boolean;
}

export interface GuardHooks {
  onStrike(s: Strike): void;
  /** D's element for the keys when no frame is to have them (the
   * workspace, while shown); null: D's body. */
  home(): HTMLElement | null;
  /** D's own give to the tab's frame (FrameHost.focus: its window, and its
   * `focus` message, so a terminal's grid has the keys again). */
  give(id: string): void;
  /** The tab's frame armed again by D's `focus` message alone
   * (FrameHost.rearm): it has the keys by D's give still (keys). */
  rearm(id: string): void;
  /** The user put the keys in a field of D's, or typed in one: a give D
   * still holds for later (a tab's frame not yet drawn, or not yet up) is
   * dropped, so it cannot pull the rest of the line out of the field into
   * that frame (review of f30f65a9, R3-S2-2). Not a menu handing the keys
   * back to its button: a button is no field. */
  userField(): void;
  /** The frame that had the keys by D's give stopped being shown (closed,
   * moved away, hidden, its share ended), and D took the keys back to its
   * own home (ADR-0015 §6.3 rule 3). auto: by no act of the user's on this
   * device, so Enter and Space are held back (HUSH_MS). For the keys line. */
  moved?(id: string, auto: boolean): void;
}

/** setFrames' options. */
export interface FramesChange {
  /** The change came by no act of the user's on this device (another
   * device's document, an inventory read, a share's end): a frame it stops
   * showing that has the keys is hushed (HUSH_MS). */
  auto?: boolean;
}

/** Where the keys were at the last read. */
type Seen = 'frame' | 'd' | 'none';

export class FocusGuard {
  hooks: GuardHooks;
  private readonly doc: Document;
  private readonly now: () => number;
  private frames: readonly GuardFrame[] = [];
  /** The frame D gave the keys to, while they are still there. */
  private grantedId: string | null = null;
  /** D's element that had the keys at the last read, if it is one to type
   * in (a field): the keys go back there after a strike. */
  private lastD: HTMLElement | null = null;
  /** D's element that had the keys at the last read, whatever it is. */
  private lastEl: HTMLElement | null = null;
  private seen: Seen = 'none';
  /** The give used last, for GIVE_MS from the call: its frame's own answer
   * may land after the user moved on (a click on a menu 13 ms after a tab
   * switch, CI's Chromium). Once. */
  private answered: { el: HTMLIFrameElement; at: number } | null = null;
  /** When D last hid each frame (shown, then not): found with the keys
   * within LAND_MS of it, it is Chromium's late landing (LAND_MS). */
  private readonly hiddenAt = new Map<HTMLIFrameElement, number>();
  /** D's own focus call under way: its focusin is not where the user was. */
  private reclaiming = false;
  /** The frame whose grant a give to another frame ended, and that give
   * (its time), while the keys have been read nowhere else since: they may
   * not have left it yet (judge). Ends once they are seen anywhere else. */
  private leaving: { el: HTMLIFrameElement; at: number } | null = null;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private timerMs = 0;
  /** One-off timers (later), cleared by the stop. */
  private readonly pending = new Set<ReturnType<typeof setTimeout>>();
  private readonly strikes = new Map<string, number[]>();
  /** Every strike of each tab's frame, terminals too: a dialog opened from
   * its pane gives it nothing back after one (struckTimes). */
  private readonly struck = new Map<string, number>();
  /** Apps hidden for HIDE_MS. */
  private readonly hidden = new Set<HTMLIFrameElement>();
  private holderId: string | null = null;
  private swallow: { until: number; held: Set<string> } | null = null;
  /** Frames an automatic change stopped showing (FramesChange.auto), until
   * shown again: their grant's end is hushed. */
  private readonly autoHidden = new Set<string>();
  /** Until when Enter and Space do nothing outside a field (HUSH_MS). */
  private hushUntil = -Infinity;
  /** Since the last hush began, the Enter and Space keys seen released:
   * until then, a key's repeats are held back (onKey). */
  private hushReleased: Set<string> | null = null;
  private readonly listeners = new Set<() => void>();

  /** Whether this browser lands a frame's focus late (LAND_MS): Chromium. */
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

  /** The tab whose frame has the keys now, as last read; null: none. */
  get holder(): string | null {
    return this.holderId;
  }

  /** How many times the tab's frame was struck since the guard started. */
  struckTimes(id: string): number {
    return this.struck.get(id) ?? 0;
  }

  /** The tab whose frame has the keys by D's call: the one not covered. */
  get granted(): string | null {
    return this.grantedId;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** The frames D holds, and whether each is shown; `change.auto`: the
   * change was made by no act of the user's on this device. */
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
      // Its frame left the page with the keys (closed, taken to its own tab,
      // its tab adopted away): they are nowhere, so to D's home, and, by no
      // act of the user's, hushed (§6.3 rule 3).
      const a = this.doc.activeElement;
      if (change.auto === true && (a === null || a === this.doc.body)) this.moved(gone, true);
    }
    this.check();
  }

  /** The keys taken back to D's home from the frame `id` had them by D's
   * give, as it stopped being shown (§6.3 rule 3): said, and hushed if auto. */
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

  /**
   * A frame's element replaced by a new one (FrameHost reload: the "Still
   * loading" Reload, a build mismatch at the open): the tab's frame is the
   * new element from now on, or the guard would take every give to it for
   * an unknown frame's grab. What the guard held of the old element goes:
   * its grant (a new document, given nothing yet), a give to it, its late
   * landing and its hide. The tab's strikes stay: they are the tab's.
   */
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

  /**
   * A terminal's keys message (ADR-0015 §6.6): its window took the keys
   * (has) or lost them. Either way read now, not at the next poll: a push
   * into it is taken back within a message's time. Took them: armed again
   * (hooks.rearm) only if, read now, it is the frame D gave the keys to
   * (shown, and named by D's document, or the read took that away): the
   * user back from another window. A push finds it not granted, and it
   * stays unarmed (its shell gets nothing).
   */
  keys(id: string, has: boolean): void {
    if (this.stopped) return;
    this.check();
    if (has && this.grantedId === id) this.hooks.rearm(id);
  }

  /** D gave a frame the keys (markGiven): the reads start again if they had
   * stopped (schedule: a give under way is read even with D's window
   * blurred). Nothing is judged here; the next read does that. */
  gave(): void {
    if (!this.stopped) this.schedule();
  }

  /** Listens; returns the stop. */
  start(): () => void {
    const doc = this.doc;
    const win = doc.defaultView;
    this.stopped = false;
    // Not an alias for this method's use: the started guard, read by a
    // press on a pane's connection status (grantMark).
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    active = this;
    // A frame's element: the next read judges it. D's own focus() while it
    // takes the keys back: read once that is done (reclaim).
    const onFocusIn = (e: Event) => {
      // Into a field, by the user (not D taking the keys back to it).
      if (!this.reclaiming && e.target instanceof HTMLElement && typable(e.target)) this.hooks.userField();
      // The keys reached another element (the frame given them, say), if
      // only for a moment no read saw: the frame left lost them.
      if (this.leaving !== null && e.target !== this.leaving.el) this.leaving = null;
      if (e.target instanceof HTMLIFrameElement || this.reclaiming) this.schedule();
      else this.check();
    };
    // Mid-move the body has the keys: the next read sees where they went
    // (a read now would blank the ring for a moment).
    const onFocusOut = () => this.schedule();
    const keys = ['keydown', 'keypress', 'keyup'] as const;
    doc.addEventListener('focusin', onFocusIn, true);
    doc.addEventListener('focusout', onFocusOut, true);
    doc.addEventListener('visibilitychange', this.check);
    for (const k of keys) win?.addEventListener(k, this.onKey, true);
    win?.addEventListener('blur', this.onBlur);
    win?.addEventListener('focus', this.check);
    this.check();
    return () => {
      this.stopped = true;
      if (active === this) active = null;
      doc.removeEventListener('focusin', onFocusIn, true);
      doc.removeEventListener('focusout', onFocusOut, true);
      doc.removeEventListener('visibilitychange', this.check);
      for (const k of keys) win?.removeEventListener(k, this.onKey, true);
      win?.removeEventListener('blur', this.onBlur);
      win?.removeEventListener('focus', this.check);
      this.stopTimer();
      for (const t of this.pending) clearTimeout(t);
      this.pending.clear();
      for (const el of this.hidden) el.hidden = false;
      this.hidden.clear();
    };
  }

  /** D's window lost the keys. Read once the move is done: a focus() of
   * D's own inside this event is undone by the move still under way, and
   * the keys land in the frame while D's document names its own element
   * (Chromium, WebKit: measured). */
  private readonly onBlur = (): void => {
    this.later(this.check, 0);
  };

  /** SWALLOW_MS: keys in D right after a strike go nowhere, and none held
   * from then (its repeats, or a modifier held for it) until released: the
   * first key pressed afresh after both is the user's. */
  private readonly onKey = (e: KeyboardEvent): void => {
    // Typing in a field that had the keys before any give was held.
    if (e.type === 'keydown' && e.target instanceof HTMLElement && typable(e.target)) this.hooks.userField();
    const t = this.now();
    const key = e.code !== '' ? e.code : e.key;
    // HUSH_MS: Enter and Space press nothing in D's chrome (a field takes
    // them: typing there is the user's own). Tab still moves.
    if (
      (e.key === 'Enter' ||
        e.key === ' ' ||
        e.code === 'Space' ||
        e.code === 'Enter' ||
        e.code === 'NumpadEnter') &&
      !(e.target instanceof HTMLElement && typable(e.target))
    ) {
      if (this.hushReleased !== null && t >= this.hushUntil + SWALLOW_MAX_MS) this.hushReleased = null;
      // Released, or pressed afresh past the hush: the user's own from then.
      if (e.type === 'keyup' || (e.type === 'keydown' && !e.repeat && t >= this.hushUntil))
        this.hushReleased?.add(key);
      // A key held across the change (pressed for the frame, or in the
      // hush): its repeats stay held back until it is released, at most
      // SWALLOW_MAX_MS past the hush (review of #302, S3-3).
      const heldOver =
        e.type !== 'keyup' && e.repeat && this.hushReleased !== null && !this.hushReleased.has(key);
      if (this.now() < this.hushUntil || heldOver) {
        // The take-back's record of held keys still sees the release: a
        // strike's swallow ends with it (review of #302, S3-1).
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

  /** Reads where the keys are and acts on it. */
  check = (): void => {
    if (this.stopped) return;
    const a = this.doc.activeElement;
    if (this.leaving !== null && a !== this.leaving.el) this.leaving = null;
    if (a instanceof HTMLIFrameElement) {
      const f = this.frames.find((x) => x.el === a);
      if (f === undefined) {
        // A frame D does not hold (sign-out's own, say): the keys come back.
        this.reclaim(a, null);
      } else {
        this.setHolder(f.id);
        this.judge(f);
      }
    } else {
      this.setHolder(null);
      this.setGranted(null);
      // The Workspace itself is nowhere to type: as the body.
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
        // The pane it was given in stopped being shown (the user went to
        // another page; another device's layout, a share's end): the keys
        // come back to D, and nothing is struck. Said in the keys line, and,
        // by no act of the user's here, Enter and Space held back (§6.3).
        this.reclaim(f.el, null);
        this.moved(f.id, this.autoHidden.has(f.id));
        return;
      }
      // D gave another frame the keys since (the user pressed its cover):
      // this frame's grant ended with that act, whether or not the keys
      // have left it yet. A frame given them that pushes them straight back
      // finds this one not granted, so not armed again by its keys message
      // (keys) (review of f30f65a9, R3-S2-1).
      this.setGranted(null);
      this.leaving = { el: f.el, at: given?.at ?? this.now() };
    }
    const l = this.leaving;
    if (l !== null && l.el === f.el) {
      // Read nowhere else since that give, still under way: it may land
      // late (LEAVE_MS). Tied to that give: a later one gives no new grace.
      if (given !== null && given.at === l.at && this.now() - l.at < LEAVE_MS) return;
      this.leaving = null;
      // Past it, the keys read nowhere else since the give: as D sees it,
      // the give did not land in time (a slow device, a busy main thread),
      // and the frame did nothing D can tell from that, terminal or app. The
      // keys come back to D at once, with no strike or note (reviews of
      // c7cac03d, R4-S3-2, and of 48c7f94b, V5-S3-2): an app that kept them
      // reads nothing typed after (R4-S2-1). Its own give's late answer no
      // longer excuses it: taking them again is struck (answered).
      if (this.answered?.el === f.el) this.answered = null;
      // The give the user made, still live, again (D's own, as LAND_MS's):
      // the keys go to the pane the user pressed, not the Workspace
      // (review of 5164667a, V6-S3-1). Then no re-takes of the Workspace
      // (RETAKE_AT): on Chromium D's document names it while that give
      // lands, and a re-take would undo the give (V7-S3-1).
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
      // The frame doing what D asked of it, late: the keys go back where
      // the user put them (a button too: the user chose it), no strike,
      // note or swallow. Once: a second time is the frame's own.
      this.answered = null;
      this.reclaim(f.el, this.seen === 'd' ? this.lastEl : null, true);
      return;
    }
    const hid = this.hiddenAt.get(f.el);
    if (this.lateLanding && !f.shown && hid !== undefined && this.now() - hid < LAND_MS) {
      // A frame D has just hidden (a tab switched away, the page left),
      // found with the keys: Chromium's late landing (LAND_MS), no strike.
      // The keys go back to the frame given them (D's own give again: the
      // window alone left a terminal's grid without them, CI's SA-07),
      // else where the user had them. Once per hide: a second time is the
      // frame's own. Not on Firefox or WebKit, which land nothing late
      // (WebKit lets a hidden frame focus itself: its grab is struck).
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
    // Back in the field the user was typing in, the keys typed next were
    // meant for it: nothing is swallowed. Anywhere else, the frame's.
    if (back === null || this.doc.activeElement !== back)
      this.swallow = { until: t + SWALLOW_MS, held: new Set() };
    // Once the keys are back: hidden while it held them, on Firefox the app
    // was struck again at the next reads and closed at its first grab
    // (measured).
    if (f.kind === 'app') this.hide(f.el);
    // A terminal is told too, wherever the keys were: it never takes them
    // itself (term.js gives its grid the keys only while its window has
    // them), so this is a push, and its shell got none of them (its gate).
    // Except from nowhere within GIVE_MS of a give of D's to it: its answer
    // to that give, landing after D moved the keys on.
    if (f.kind === 'terminal' && from === 'none' && t - (gaveAt.get(f.el) ?? -Infinity) < GIVE_MS) return;
    this.hooks.onStrike({ frame: f.id, kind: f.kind, count, had, last: count >= STRIKES });
  }

  /** Takes the keys from `el` into D's own document: to `back` (the field
   * the user was typing in), else to the Workspace (where a key does
   * nothing; never a button, which the next Enter typed for a terminal would
   * press, ADR §6.3 rule 3), else D's body: off the Workspace's page it is
   * not drawn, and WebKit leaves the keys in a frame whose element is
   * blurred (measured, CI's WebKit lanes). retakes: RETAKE_AT's on the
   * Workspace, unless D gives a frame the keys right after. */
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
      // Off and on again only on the Workspace: on a field it would cancel
      // an input method's composition.
      if (home !== null && retakes) for (const ms of RETAKE_AT) this.later(() => this.retake(home), ms);
    } finally {
      this.reclaiming = false;
    }
    this.setGranted(null);
    const now = this.doc.activeElement;
    // Where they went is read now; a frame still holding them (none known
    // to) on the next read.
    if (now instanceof HTMLIFrameElement) this.setHolder(this.frames.find((x) => x.el === now)?.id ?? null);
    else this.check();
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

  /** HIDE_MS: the app's frame out of the page while D takes the keys back. */
  private hide(el: HTMLIFrameElement): void {
    el.hidden = true;
    this.hidden.add(el);
    this.later(() => {
      el.hidden = false;
      this.hidden.delete(el);
    }, HIDE_MS);
  }

  /** RETAKE_AT: off and on again, if `to` has the keys by D's account. */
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

  /** A give of D's to another frame, not yet used, within GIVE_MS. */
  private givenElsewhere(el: HTMLIFrameElement): boolean {
    return given !== null && given.el !== el && this.now() - given.at < GIVE_MS;
  }

  /** Reads every POLL_MS while the document is shown and its window
   * focused, unless one of D's own elements has the keys (a frame taking
   * them from there blurs D's window, and that is read right after; Firefox's
   * blur comes before the frame is the active element: the body is no such
   * element). With the window unfocused: AWAY_POLL_MS while a frame has the
   * keys, else nothing (D's own window gets the focus event), except while
   * a give of D's is under way (GIVE_MS): POLL_MS until a frame is named.
   * A give can find D's window blurred already, its document naming its
   * body, and the frame's window then takes the keys with no event D gets
   * (Chromium, measured: a tab just opened, its give held for the frame's
   * init, whose own word that it has the keys comes before its init is
   * accepted, and is dropped). Unread, the frame stayed covered while it
   * had the keys, and the user's press on the cover was lost: D's window
   * focus at that press read the grant and took the cover away before the
   * press reached it, and the press put the keys on D's body. */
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

/** Chromium (Chrome, Edge, Opera...), by the browser's name string: the one engine
 * whose focus lands late (LAND_MS). */
function chromium(doc: Document): boolean {
  return /\bChrom(e|ium)\//.test(doc.defaultView?.navigator.userAgent ?? '');
}

/** A modifier set on a key event that is not that modifier's own press:
 * held from before (Ctrl held, then K). */
function heldModifier(e: KeyboardEvent): boolean {
  return (
    (e.ctrlKey && e.key !== 'Control') ||
    (e.metaKey && e.key !== 'Meta') ||
    (e.altKey && e.key !== 'Alt') ||
    (e.shiftKey && e.key !== 'Shift')
  );
}

/** A D element the keys may go back to: one to type in, not a button. */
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
