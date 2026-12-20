// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The permission is asked only in the user's click (turnOn), never on load or on a terminal's word.
// Words are the dashboard's own names and fixed words, never a program's title or output.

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

export const ATTENTION_WORD: Record<Attention, string> = {
  bell: 'Bell',
  blocked: 'Needs you',
  done: 'Done',
  error: 'Failed',
};

export const NOTIFY_RATE = Object.freeze({ perTab: 30_000, max: 3, per: 60_000 });

export interface NotificationApi {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  new (title: string, options?: NotificationOptions): { onclick: unknown; close(): void };
}

export type NotifyState = 'unsupported' | 'off' | 'on' | 'blocked';

export interface NotifyAbout {
  tabId: string;
  label: string;
  machine: string;
}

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
  private memo = false;
  private readonly lastFor = new Map<string, number>();
  private readonly shownAt: number[] = [];
  private readonly later: (fn: () => void, ms: number) => unknown;
  private readonly waiting = new Set<string>();
  private era = 0;

  constructor(
    userId: string,
    storage: Storage | null = pageStorage(),
    api: NotificationApi | null = browserApi(),
    now: () => number = () => performance.now(),
    later: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms),
  ) {
    this.userId = userId;
    this.storage = storage;
    this.api = api;
    this.now = now;
    this.later = later;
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

  // go takes the user to the terminal; the keys then go to its tab's button, never into its frame.
  // still: for a terminal that waits on the user and came within the rate of its last one. It is
  // asked once, when the rate allows, and the notification is shown then if it still waits: a
  // second question soon after the first must not go unsaid.
  show(about: NotifyAbout, why: Attention, go?: (tabId: string) => void, still?: () => boolean): boolean {
    const key = `term:${about.tabId}`;
    const raise = () =>
      this.raise(
        key,
        notificationText(about, why),
        `lem-${about.tabId}`,
        () => keysToTab(about.tabId),
        () => go?.(about.tabId),
      );
    if (raise()) return true;
    const wait = this.heldFor(key);
    if (why === 'blocked' && still !== undefined && wait > 0 && !this.waiting.has(key)) {
      this.waiting.add(key);
      const era = this.era;
      this.later(() => {
        if (era !== this.era) return;
        this.waiting.delete(key);
        if (still()) raise();
      }, wait);
    }
    return false;
  }

  // The user is signing out: what waits on the rate names their terminal, and is never shown.
  forget(): void {
    this.era++;
    this.waiting.clear();
  }

  // How long this key's own rate still holds a notification back; 0 when it does not.
  private heldFor(key: string): number {
    const last = this.lastFor.get(key);
    if (this.state !== 'on' || last === undefined) return 0;
    return Math.max(0, last + NOTIFY_RATE.perTab - this.now());
  }

  notify(item: NotifyItem, open: () => void, go?: (tabId: string) => void, still?: () => boolean): boolean {
    if (item.about !== undefined && item.why !== undefined) return this.show(item.about, item.why, go, still);
    const text = accountText(item.kind);
    if (text === null) return false;
    return this.raise(item.id, text, `lem-${item.id}`, () => {
      keysToTab('');
      open();
    });
  }

  private raise(
    key: string,
    text: { title: string; body: string },
    tag: string,
    onClick: () => void,
    go?: () => void,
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
        // Keys to the dashboard first, never back to a frame: the returning window would hand them
        // to the
        // terminal that had them, and the user's next "y" and Enter would land there.
        // Where the press leads is done once; only the keys are placed again, after the window has
        // them.
        go?.();
        onClick();
        window.focus();
        onClick();
        n.close();
      };
    } catch {
      // Chrome on Android shows notifications only from a service worker.
      return false;
    }
    return true;
  }
}

function away(): boolean {
  if (typeof document === 'undefined') return true;
  return document.visibilityState === 'hidden' || !document.hasFocus();
}

export interface NotifyItem {
  id: string;
  kind: string;
  about?: NotifyAbout;
  why?: Attention;
}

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

// Never into a frame. A pane's slot carries data-tab too and its buttons type into the terminal,
// hence data-tab-select.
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

export function forgetNotifications(): void {
  for (const n of notifiers.values()) n.forget();
}

export function notifierFor(userId: string): Notifier {
  let n = notifiers.get(userId);
  if (n === undefined) {
    n = new Notifier(userId);
    notifiers.set(userId, n);
  }
  return n;
}
