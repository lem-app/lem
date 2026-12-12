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
 * One resource frame as the dashboard holds it: the iframe on the
 * resource's own origin (ADR-0003 §4), and the dashboard's listener for it.
 * The listener accepts a message only from exactly that iframe's window and
 * exactly that origin, with no ports, in the schema (acceptFrameEvent), and
 * only frame→D types. Sends name the exact target origin. The frame's title,
 * icon and location are never read: the dashboard draws the chrome. A
 * terminal's program title reaches it only as a title message, cleaned and
 * shown beside the dashboard's own names (terminal-signals.ts).
 */

import { acceptFrameEvent, WireError } from '@lem/runtime/lem-wire.js';
import type { FrameIn, FrameOut } from '@/api/types';
import { markGiven } from './focus-guard';
import { SIGNAL_TYPES, resetSignals, takeSignal, type SignalMessage } from './terminal-signals';

export type FrameKind = 'terminal' | 'app';

/** ADR-0003 §4: no allow-top-navigation for any frame. */
export const SANDBOX: Record<FrameKind, string> = {
  terminal: 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox',
  app: 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals',
};
export const ALLOW: Record<FrameKind, string> = {
  terminal: 'clipboard-write',
  app: 'clipboard-write; fullscreen',
};
export const ENTRY: Record<FrameKind, string> = { terminal: '/__bb/term', app: '/__bb/start' };

/** How long a give asked for before the frame's init stays good: a tab's
 * open (Workspace's KEYS_WAIT_MS). */
export const GIVE_WAIT_MS = 10_000;

/** The one give waiting for its frame's init: the last asked for. Any later
 * give, to whatever frame, ends it. */
let waiting: { host: FrameHost; at: number } | null = null;

/** The waiting give, if any, is dropped: the user has since put the keys in
 * a field of the dashboard's (focus guard's userField). */
export function dropWaitingGive(): void {
  waiting = null;
}

const F_TO_D = new Set([
  'ready',
  'fp',
  'answer',
  'ice',
  'state',
  'copy_ask',
  'copy_supported',
  'view_size',
  'stream_end',
  'content',
]);

/** What a connection needs of its frame; tests use a fake. */
export interface FrameHostLike {
  mount(parent: HTMLElement): void;
  post(msg: FrameOut): void;
  reload(): void;
  unmount(): void;
  /** Hands the keys to the frame (optional: tests' fakes). */
  focus?(): void;
  onMessage: ((m: FrameIn) => void) | null;
}

export class FrameHost implements FrameHostLike {
  readonly origin: string;
  readonly kind: FrameKind;
  /** The frame's element: a new one on each reload (reload). */
  private frameEl: HTMLIFrameElement;
  private readonly elementWatchers = new Set<(el: HTMLIFrameElement, was: HTMLIFrameElement) => void>();
  onMessage: ((m: FrameIn) => void) | null = null;
  /** A terminal's keys message (ADR-0015 §6.6): its window took the keys
   * (true) or lost them. The focus guard (the Workspace) or the tab shell
   * answers it; nothing else does. */
  onKeys: ((has: boolean) => void) | null = null;
  /** A terminal's focus_out (ADR-0015 §6.4): the user pressed the pane-mode
   * chord in it. Only the Workspaces view answers it (pane-mode.ts). */
  onFocusOut: (() => void) | null = null;
  private readonly listener: (e: MessageEvent) => void;
  /** Whether this document of the frame was sent its init. */
  private inited = false;

  /** The frame's accessible name: what it shows ("Terminal: shell"). */
  static title(kind: FrameKind, label: string): string {
    return `${kind === 'app' ? 'App' : 'Terminal'}: ${label}`;
  }

  constructor(kind: FrameKind, origin: string, title: string) {
    this.kind = kind;
    this.origin = origin;
    this.frameEl = this.make(title);
    this.listener = (e: MessageEvent) => {
      const w = this.el.contentWindow;
      if (w === null) return;
      let t: string;
      try {
        t = acceptFrameEvent(e, { source: w, origin: this.origin });
      } catch (err) {
        if (err instanceof WireError) return;
        throw err;
      }
      if (t === 'keys') {
        if (this.kind === 'terminal') this.onKeys?.((e.data as { has: boolean }).has);
        return;
      }
      // The pane-mode chord pressed in a terminal (ADR-0015 §6.4, §6.7): from
      // terminal frames only. An app frame's realm is app script's, so its
      // focus_out is dropped whatever it says. The Workspace takes it only
      // from the frame holding the keys by its give (pane-mode.ts).
      if (t === 'focus_out') {
        if (this.kind === 'terminal') this.onFocusOut?.();
        return;
      }
      // A terminal's title, status and bell, for its tab (ADR-0015 §6.7):
      // from terminal frames only, display only (terminal-signals.ts).
      if (SIGNAL_TYPES.has(t)) {
        if (this.kind === 'terminal') takeSignal(this, e.data as SignalMessage);
        return;
      }
      if (!F_TO_D.has(t)) return;
      this.onMessage?.(e.data as FrameIn);
    };
  }

  get el(): HTMLIFrameElement {
    return this.frameEl;
  }

  private make(title: string): HTMLIFrameElement {
    const el = document.createElement('iframe');
    el.setAttribute('sandbox', SANDBOX[this.kind]);
    el.setAttribute('allow', ALLOW[this.kind]);
    el.setAttribute('title', title);
    // Out of the sequential focus order (ADR-0015 §5.4): Tab never moves
    // the keys from one frame into the next, which the dashboard could not
    // tell from a frame taking them (runtime/focus-guard.ts). A pane head's
    // "Type in" gives a frame the keys from the keyboard.
    el.tabIndex = -1;
    el.className = 'h-full w-full border-0 bg-white';
    return el;
  }

  mount(parent: HTMLElement): void {
    if (this.el.parentElement === parent) return;
    window.addEventListener('message', this.listener);
    this.el.src = this.origin + ENTRY[this.kind];
    parent.appendChild(this.el);
  }

  post(msg: FrameOut): void {
    this.el.contentWindow?.postMessage(msg, this.origin);
    if (msg.t !== 'init') return;
    this.inited = true;
    if (waiting?.host !== this) return;
    const ok = performance.now() - waiting.at < GIVE_WAIT_MS;
    waiting = null;
    if (ok) this.give();
  }

  /**
   * The frame loaded again, in a new element: a new window, so nothing the
   * outgoing document posts (its `ready`, say, which app script in an app's
   * frame can forge) passes the source check above, and that document ends
   * at once, with its element.
   */
  reload(): void {
    // A new document: a give waits for its init (focus), and what the old
    // one said of its program is gone.
    this.inited = false;
    resetSignals(this);
    const old = this.frameEl;
    // Not in the page: no document to replace, and an element swapped here
    // would read as never mounted (start() would run again). Its src only.
    if (old.parentElement === null) {
      old.src = this.origin + ENTRY[this.kind];
      return;
    }
    const fresh = this.make(old.getAttribute('title') ?? '');
    this.frameEl = fresh;
    fresh.src = this.origin + ENTRY[this.kind];
    old.replaceWith(fresh);
    for (const fn of [...this.elementWatchers]) fn(fresh, old);
  }

  /**
   * Told when the frame's element is replaced (reload): what tracks frames
   * by element (focus) follows it. Returns the unsubscribe.
   */
  onElement(fn: (el: HTMLIFrameElement, was: HTMLIFrameElement) => void): () => void {
    this.elementWatchers.add(fn);
    return () => this.elementWatchers.delete(fn);
  }

  /**
   * The dashboard's own act, which the focus guard takes as the user's
   * (ADR-0015 §6): it marks the give, focuses the frame's window, and asks
   * the frame to focus its own element (focus). Measured on all three
   * engines:
   * - Not this.el.focus(): on Chromium and WebKit the keys it moves into a
   *   frame can then be taken by a sibling frame while the dashboard's
   *   document still names this one, a move no read can see.
   * - The window's focus(): on Chromium, more than 5 s after the user's last
   *   press in the frame's pane, a frame's own focus() does nothing; the
   *   dashboard's focus() of its window, made in the user's act, lets it.
   *   A sibling's grab after it is seen.
   * - The message: WebKit moves no keys by the window's focus() alone.
   * Before the frame's init (a tab just opened) the window is focused at
   * once and the message waits for the init, for GIVE_WAIT_MS, unless
   * another give is asked for meanwhile.
   */
  focus(): void {
    // Before its init the frame drops every message (lem-frame.js): the
    // message waits for it (a tab just opened). The window is focused now,
    // in the user's act: on WebKit a frame up seconds later can no longer
    // take the keys by its own focus() alone (measured).
    waiting = this.inited ? null : { host: this, at: performance.now() };
    this.give(this.inited);
  }

  /** Arms the frame that has the keys by an earlier give again: its focus
   * message alone, no new give (a terminal back from the browser window
   * losing them, its keys message). Nothing before its init. */
  rearm(): void {
    if (this.inited) this.post({ v: 1, t: 'focus' });
  }

  private give(andMessage = true): void {
    markGiven(this.el);
    this.el.contentWindow?.focus();
    if (andMessage) this.post({ v: 1, t: 'focus' });
  }

  unmount(): void {
    if (waiting?.host === this) waiting = null;
    window.removeEventListener('message', this.listener);
    // about:blank first so the frame's PC and app script stop at once.
    this.el.src = 'about:blank';
    this.el.remove();
  }
}
