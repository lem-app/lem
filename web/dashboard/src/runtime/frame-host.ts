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
 * icon and location are never read: the dashboard draws the chrome.
 */

import { acceptFrameEvent, WireError } from '@lem/runtime/lem-wire.js';
import type { FrameIn, FrameOut } from '@/api/types';
import { markGiven } from './focus-guard';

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
  readonly el: HTMLIFrameElement;
  onMessage: ((m: FrameIn) => void) | null = null;
  private readonly listener: (e: MessageEvent) => void;

  /** The frame's accessible name: what it shows ("Terminal: shell"). */
  static title(kind: FrameKind, label: string): string {
    return `${kind === 'app' ? 'App' : 'Terminal'}: ${label}`;
  }

  constructor(kind: FrameKind, origin: string, title: string) {
    this.kind = kind;
    this.origin = origin;
    const el = document.createElement('iframe');
    el.setAttribute('sandbox', SANDBOX[kind]);
    el.setAttribute('allow', ALLOW[kind]);
    el.setAttribute('title', title);
    // Out of the sequential focus order (ADR-0015 §5.4): Tab never moves
    // the keys from one frame into the next, which the dashboard could not
    // tell from a frame taking them (runtime/focus-guard.ts). A pane head's
    // "Type in" gives a frame the keys from the keyboard.
    el.tabIndex = -1;
    el.className = 'h-full w-full border-0 bg-white';
    this.el = el;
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
      if (!F_TO_D.has(t)) return;
      this.onMessage?.(e.data as FrameIn);
    };
  }

  mount(parent: HTMLElement): void {
    if (this.el.parentElement === parent) return;
    window.addEventListener('message', this.listener);
    this.el.src = this.origin + ENTRY[this.kind];
    parent.appendChild(this.el);
  }

  post(msg: FrameOut): void {
    this.el.contentWindow?.postMessage(msg, this.origin);
  }

  reload(): void {
    this.el.src = this.origin + ENTRY[this.kind];
  }

  /** The dashboard's own act, which the focus guard takes as the user's. */
  focus(): void {
    markGiven(this.el);
    this.el.focus();
    // Firefox leaves the keys where they were on a cross-origin frame
    // element's focus() (measured): its window's focus() moves them.
    if (this.el.ownerDocument.activeElement !== this.el) this.el.contentWindow?.focus();
  }

  unmount(): void {
    window.removeEventListener('message', this.listener);
    // about:blank first so the frame's PC and app script stop at once.
    this.el.src = 'about:blank';
    this.el.remove();
  }
}
