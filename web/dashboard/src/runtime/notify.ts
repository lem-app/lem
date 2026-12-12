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
 * Notifications for terminals that need the user (ADR-0015 §10): off
 * unless the user turned them on with the Notifications control, in this
 * browser (per user, in localStorage under lem.workspace, so removed at
 * sign-out). The browser's permission is asked only in that click
 * (turnOn), never on load or on a terminal's word. A notification is raised
 * for a new activity item (activity.ts onNew), only while the user is away
 * (the page hidden, or its window without the focus): a terminal of the
 * user's own (never a shared one: terminal-signals.ts), an invitation
 * waiting, someone who accepted one of theirs, a machine approved or
 * re-keyed. At most one per tab (or item)
 * every NOTIFY_RATE.perTab and NOTIFY_RATE.max in any NOTIFY_RATE.per in
 * all. Its words are the dashboard's: "Lem", then for a terminal the tab's
 * label and machine name (the dashboard's own, never the program's title)
 * and a fixed word for why; for the others fixed words only. Nothing of a
 * terminal's output is in it.
 */

function pageStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

export const NOTIFY_KEY = 'lem.workspace.notify.v1.';

export const notifyKey = (userId: string): string => NOTIFY_KEY + userId;

export type Attention = 'bell' | 'blocked' | 'done' | 'error';

/** The fixed word for why (ADR-0015 §10's chip words, and the bell). */
export const ATTENTION_WORD: Record<Attention, string> = {
  bell: 'Bell',
  blocked: 'Needs you',
  done: 'Done',
  error: 'Failed',
};

export const NOTIFY_RATE = Object.freeze({ perTab: 30_000, max: 3, per: 60_000 });

/** The browser's Notification, or a test's stand-in. */
export interface NotificationApi {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  new (title: string, options?: NotificationOptions): { onclick: unknown; close(): void };
}

export type NotifyState = 'unsupported' | 'off' | 'on' | 'blocked';

/** Who a notification is about: the tab's own label and machine name. */
export interface NotifyAbout {
  tabId: string;
  label: string;
  machine: string;
}

/** A notification's text: fixed words and the dashboard's own names. */
export function notificationText(about: NotifyAbout, why: Attention): { title: string; body: string } {
  return { title: 'Lem', body: `${about.label} on ${about.machine}: ${ATTENTION_WORD[why]}` };
}

function browserApi(): NotificationApi | null {
  return typeof window !== 'undefined' && 'Notification' in window
    ? (window.Notification as unknown as NotificationApi)
    : null;
}

export class Notifier {
  private readonly userId: string;
  private readonly storage: Storage | null;
  private readonly api: NotificationApi | null;
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();
  /** Where storage is refused: this page's choice. */
  private memo = false;
  private readonly lastFor = new Map<string, number>();
  private readonly shownAt: number[] = [];

  constructor(
    userId: string,
    storage: Storage | null = pageStorage(),
    api: NotificationApi | null = browserApi(),
    now: () => number = () => performance.now(),
  ) {
    this.userId = userId;
    this.storage = storage;
    this.api = api;
    this.now = now;
  }

  private chosen(): boolean {
    try {
      return this.storage === null ? this.memo : this.storage.getItem(notifyKey(this.userId)) === 'on';
    } catch {
      return this.memo;
    }
  }

  private keep(on: boolean): void {
    this.memo = on;
    try {
      if (on) this.storage?.setItem(notifyKey(this.userId), 'on');
      else this.storage?.removeItem(notifyKey(this.userId));
    } catch {
      // Not kept; this page still follows it.
    }
  }

  /** On only with both the user's choice here and the browser's grant. */
  get state(): NotifyState {
    if (this.api === null) return 'unsupported';
    if (this.api.permission === 'denied') return 'blocked';
    return this.chosen() && this.api.permission === 'granted' ? 'on' : 'off';
  }

  snapshot = (): NotifyState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private changed(): void {
    for (const fn of this.listeners) fn();
  }

  /** The user's click on Notifications: the browser is asked here, in the
   * click, and only here. */
  async turnOn(): Promise<NotifyState> {
    if (this.api === null) return 'unsupported';
    let p = this.api.permission;
    if (p === 'default') {
      try {
        p = await this.api.requestPermission();
      } catch {
        p = 'denied';
      }
    }
    this.keep(p === 'granted');
    this.changed();
    return this.state;
  }

  turnOff(): void {
    this.keep(false);
    this.changed();
  }

  /** A terminal of the user's needs them: a notification if they turned
   * them on, the user is away, and the rate allows. */
  show(about: NotifyAbout, why: Attention): boolean {
    return this.raise(`term:${about.tabId}`, notificationText(about, why), `lem-${about.tabId}`, () =>
      keysToTab(about.tabId),
    );
  }

  /**
   * A new activity item (activity.ts onNew): a terminal's as show; an
   * invitation waiting, an acceptance, a machine approved or re-keyed, or a
   * new sign-in, in fixed words
   * (accountText), its click bringing the dashboard forward with the keys
   * off whatever had them, and the Activity dialog opened (`open`). Nothing
   * for any other kind.
   */
  notify(item: NotifyItem, open: () => void): boolean {
    if (item.about !== undefined && item.why !== undefined) return this.show(item.about, item.why);
    const text = accountText(item.kind);
    if (text === null) return false;
    return this.raise(item.id, text, `lem-${item.id}`, () => {
      keysToTab('');
      open();
    });
  }

  /** A notification, if they are on, the user is away (the page hidden, or
   * its window without the focus), and the rate allows: at most one per
   * `key` every NOTIFY_RATE.perTab, NOTIFY_RATE.max in any NOTIFY_RATE.per
   * in all. */
  private raise(
    key: string,
    text: { title: string; body: string },
    tag: string,
    onClick: () => void,
  ): boolean {
    if (this.state !== 'on' || this.api === null) return false;
    if (!away()) return false;
    const now = this.now();
    const last = this.lastFor.get(key);
    if (last !== undefined && now - last < NOTIFY_RATE.perTab) return false;
    while (this.shownAt.length > 0 && now - (this.shownAt[0] ?? 0) >= NOTIFY_RATE.per) this.shownAt.shift();
    if (this.shownAt.length >= NOTIFY_RATE.max) return false;
    this.lastFor.set(key, now);
    this.shownAt.push(now);
    try {
      const n = new this.api(text.title, { body: text.body, tag });
      n.onclick = () => {
        // The keys to the dashboard first, never back to a frame: the window
        // coming back would return them to whichever terminal had them, and
        // the user's next keys (a "y" and Enter for the one this names)
        // would land there. For a terminal the named tab's own button takes
        // them; a click or Enter on it shows the tab and gives that
        // terminal the keys.
        onClick();
        window.focus();
        onClick();
        n.close();
      };
    } catch {
      // A browser that shows them only from a service worker (Chrome on
      // Android): none.
      return false;
    }
    return true;
  }
}

/** The user is away from the page: it is hidden, or its window does not
 * have the focus. */
function away(): boolean {
  if (typeof document === 'undefined') return true;
  return document.visibilityState === 'hidden' || !document.hasFocus();
}

/** What notify needs of an activity item (activity.ts ActivityItem). */
export interface NotifyItem {
  id: string;
  kind: string;
  about?: NotifyAbout;
  why?: Attention;
}

/** The fixed words of an account notification; null: none for the kind.
 * No name, label or other text of anyone's is in them. */
export function accountText(kind: string): { title: string; body: string } | null {
  switch (kind) {
    case 'invited':
      return { title: 'Lem', body: 'You have a new invitation' };
    case 'accepted':
      return { title: 'Lem', body: 'Someone accepted your invitation' };
    case 'machine-added':
      return { title: 'Lem', body: 'A machine was approved on your account' };
    case 'machine-rekeyed':
      return { title: 'Lem', body: "A machine's key was replaced on your account" };
    case 'signed-in':
      return { title: 'Lem', body: 'New sign-in to your account' };
    default:
      return null;
  }
}

/**
 * After a notification's click: the keys in the dashboard, on the named
 * tab's own button (data-tab-select: its tab in the tab strip, or with
 * LEM_PANES on its pane's name in the pane's header; a pane's slot carries
 * data-tab too, and its buttons type into the terminal) if it is in the
 * page, else off whatever had them (a frame included). Never in a frame.
 * Enter on that button is the user's own act, and the focus guard's hush
 * applies to it as to any other. The tiling's settle is about the pointer
 * and does not need to: that Enter is bound to the button's own tab, not to
 * a place on the screen.
 */
export function keysToTab(tabId: string): void {
  if (typeof document === 'undefined') return;
  for (const b of document.querySelectorAll<HTMLElement>('button[data-tab-select]')) {
    if (b.getAttribute('data-tab-select') !== tabId) continue;
    b.focus();
    if (document.activeElement === b) return;
    break;
  }
  const a = document.activeElement;
  if (a instanceof HTMLElement) a.blur();
}

const notifiers = new Map<string, Notifier>();

/** This page's notifier for the user. */
export function notifierFor(userId: string): Notifier {
  let n = notifiers.get(userId);
  if (n === undefined) {
    n = new Notifier(userId);
    notifiers.set(userId, n);
  }
  return n;
}
