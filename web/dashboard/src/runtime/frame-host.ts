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
  private readonly listener: (e: MessageEvent) => void;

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
  }

  /**
   * The frame loaded again, in a new element: a new window, so nothing the
   * outgoing document posts (its `ready`, say, which app script in an app's
   * frame can forge) passes the source check above, and that document ends
   * at once, with its element.
   */
  reload(): void {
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

  focus(): void {
    this.el.focus();
  }

  unmount(): void {
    window.removeEventListener('message', this.listener);
    // about:blank first so the frame's PC and app script stop at once.
    this.el.src = 'about:blank';
    this.el.remove();
  }
}
