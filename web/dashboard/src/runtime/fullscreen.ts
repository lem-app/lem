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
 * Browser fullscreen for the workspace, a layer over the workspace's own
 * full-screen pane (Workspace.maximize; docs/adr/0003-implementation-notes.md
 * §G). The dashboard puts its own workspace element in fullscreen, never a
 * frame: the frames need no `fullscreen` permission for it, and nothing a
 * frame sends can start or end it (there is no message for it).
 *
 * While fullscreen, Escape is locked to the page where the browser can
 * (Chromium's Keyboard Lock: a press reaches the terminal, holding it leaves
 * fullscreen), so vim and other TUIs keep their Escape. Elsewhere Escape
 * leaves browser fullscreen, as the browser decides; the pane stays full in
 * the page.
 */

/** Chromium's Keyboard Lock (navigator.keyboard), absent from lib.dom. */
export interface KeyboardLock {
  lock(keys?: string[]): Promise<void>;
  unlock(): void;
}

/** What the layer needs of the document; tests use a fake. */
export interface FullscreenDoc {
  readonly fullscreenEnabled: boolean;
  readonly fullscreenElement: Element | null;
  exitFullscreen(): Promise<void>;
  addEventListener(type: 'fullscreenchange', fn: () => void): void;
  removeEventListener(type: 'fullscreenchange', fn: () => void): void;
}

/**
 * navigator.keyboard where it has lock(), else null (Firefox, Safari, Chrome
 * on Android). Some browsers define navigator.keyboard as null rather than
 * leaving it out (Brave does), so both are checked: this runs as the
 * workspace mounts, and a throw there blanks the dashboard.
 */
export function keyboardLockOf(nav: Navigator): KeyboardLock | null {
  const k = (nav as Navigator & { keyboard?: Partial<KeyboardLock> | null }).keyboard;
  return k != null && typeof k.lock === 'function' && typeof k.unlock === 'function'
    ? (k as KeyboardLock)
    : null;
}

export class FullscreenLayer {
  private readonly doc: FullscreenDoc;
  private readonly keyboard: KeyboardLock | null;
  private el: Element | null = null;
  private locked = false;
  private readonly listeners = new Set<() => void>();
  private readonly onChange = () => {
    if (!this.active) this.release();
    for (const fn of this.listeners) fn();
  };

  constructor(doc: FullscreenDoc, keyboard: KeyboardLock | null) {
    this.doc = doc;
    this.keyboard = keyboard;
  }

  /** Element fullscreen is offered: not on iPhone Safari, nor where a policy denies it. */
  get supported(): boolean {
    return this.doc.fullscreenEnabled;
  }

  /** The workspace element is the browser's fullscreen element. */
  get active(): boolean {
    return this.el !== null && this.doc.fullscreenElement === this.el;
  }

  subscribe = (fn: () => void): (() => void) => {
    if (this.listeners.size === 0) this.doc.addEventListener('fullscreenchange', this.onChange);
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size === 0) this.doc.removeEventListener('fullscreenchange', this.onChange);
    };
  };

  /**
   * Puts el in browser fullscreen, then locks Escape where the browser can.
   * Call it in the click's task: the browser wants a user activation.
   * Resolves false when the browser refused (no activation, a policy, an
   * unsupported browser); the caller's in-page full screen stands either way.
   */
  async enter(el: HTMLElement): Promise<boolean> {
    if (!this.supported) return false;
    this.el = el;
    try {
      await el.requestFullscreen({ navigationUI: 'hide' });
    } catch {
      this.el = null;
      return false;
    }
    if (this.keyboard !== null && this.active) {
      try {
        await this.keyboard.lock(['Escape']);
        this.locked = true;
      } catch {
        // Not in fullscreen any more, or refused: Escape stays the browser's.
      }
    }
    return true;
  }

  /** Leaves browser fullscreen if the workspace holds it; else nothing. */
  async exit(): Promise<void> {
    if (!this.active) {
      this.release();
      return;
    }
    this.release();
    try {
      await this.doc.exitFullscreen();
    } catch {
      // Already left (the user held Escape meanwhile).
    }
  }

  private release(): void {
    if (this.locked) this.keyboard?.unlock();
    this.locked = false;
    if (this.doc.fullscreenElement !== this.el) this.el = null;
  }
}
