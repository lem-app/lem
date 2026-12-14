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

// Only the dashboard's own element goes fullscreen, never a frame: frames need no fullscreen
// permission and nothing they send can start or end it.

// Chromium's Keyboard Lock (navigator.keyboard), absent from lib.dom.
export interface KeyboardLock {
  lock(keys?: string[]): Promise<void>;
  unlock(): void;
}

export interface FullscreenDoc {
  readonly fullscreenEnabled: boolean;
  readonly fullscreenElement: Element | null;
  exitFullscreen(): Promise<void>;
  addEventListener(type: 'fullscreenchange', fn: () => void): void;
  removeEventListener(type: 'fullscreenchange', fn: () => void): void;
}

// Brave defines navigator.keyboard as null. This runs as the workspace mounts, and a throw there
// blanks the dashboard.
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

  get supported(): boolean {
    return this.doc.fullscreenEnabled;
  }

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

  // Call it in the click's task: the browser wants a user activation.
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
