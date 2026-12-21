// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Push notifications with Lem closed. The machine sends them, so this page gives the user's own
// machines what a sender needs: the browser's push subscription and the private key it was made
// for. The key is made here, one for this browser, and goes to a machine only through the frame
// of a terminal the user owns, inside that terminal's connection. The control plane has no part
// in it: nothing of this is sent to it or kept by it.

import { endPush, setPush, type PushSub } from './frame-host';

export type { PushSub };

// 'homescreen': an iPhone or iPad in Safari, where a site has push only once it is on the Home
// Screen.
export type PushState = 'unsupported' | 'homescreen' | 'off' | 'on' | 'blocked';

export interface PushSubscriptionLike {
  endpoint: string;
  options?: { applicationServerKey?: ArrayBuffer | null };
  getKey(name: 'p256dh' | 'auth'): ArrayBuffer | null;
  unsubscribe(): Promise<boolean>;
}

export interface PushManagerLike {
  getSubscription(): Promise<PushSubscriptionLike | null>;
  subscribe(o: { userVisibleOnly: true; applicationServerKey: Uint8Array }): Promise<PushSubscriptionLike>;
}

// What is kept of the key: whose it is, its private scalar and its public point, base64url.
export interface PushKey {
  user_id: string;
  d: string;
  pub: string;
}

export interface PushKeyStore {
  get(): Promise<PushKey | null>;
  put(k: PushKey): Promise<void>;
  clear(): Promise<void>;
}

export interface PushDeps {
  manager: PushManagerLike | null;
  notification: {
    permission: NotificationPermission;
    requestPermission(): Promise<NotificationPermission>;
  } | null;
  subtle: SubtleCrypto | null;
  store: PushKeyStore;
  // navigator.standalone, which only iOS has: false in Safari, true from the Home Screen.
  standalone: boolean | undefined;
  give: (sub: PushSub) => void;
  end: (endpoint: string) => void;
  // Tells this browser's other tabs that what is on changed, and hears them say so: a tab that
  // went on handing over a subscription another tab ended would give machines a dead one.
  nudge: () => void;
  onNudge: (fn: () => void) => void;
}

// The one push service the machines send to.
const ENDPOINT = /^https:\/\/web\.push\.apple\.com\/[\x21\x22\x24-\x3e\x41-\x5b\x5d-\x7e]{1,485}$/;

const b64url = (b: ArrayBuffer | Uint8Array): string => {
  let s = '';
  for (const n of b instanceof Uint8Array ? b : new Uint8Array(b)) s += String.fromCharCode(n);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const bytes = (s: string): Uint8Array => {
  const raw = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

// A new signing key (RFC 8292): the private scalar, and the public point as a subscription names
// it.
export async function makeKey(subtle: SubtleCrypto): Promise<{ d: string; pub: string }> {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const jwk = await subtle.exportKey('jwk', pair.privateKey);
  if (typeof jwk.d !== 'string' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string')
    throw new Error('no key');
  const pub = new Uint8Array(65);
  pub[0] = 4;
  pub.set(bytes(jwk.x), 1);
  pub.set(bytes(jwk.y), 33);
  return { d: jwk.d, pub: b64url(pub) };
}

// What a machine is given, or null where the browser's subscription is not one a machine may
// send to.
function whole(s: PushSubscriptionLike, d: string): PushSub | null {
  const p256dh = s.getKey('p256dh');
  const auth = s.getKey('auth');
  if (p256dh === null || auth === null || !ENDPOINT.test(s.endpoint) || s.endpoint.length > 512) return null;
  const sub = { endpoint: s.endpoint, p256dh: b64url(p256dh), auth: b64url(auth), key: d };
  return /^B[A-Za-z0-9_-]{86}$/.test(sub.p256dh) &&
    /^[A-Za-z0-9_-]{22}$/.test(sub.auth) &&
    /^[A-Za-z0-9_-]{43}$/.test(d)
    ? sub
    : null;
}

export class Pusher {
  private readonly userId: string;
  private readonly d: PushDeps;
  private readonly listeners = new Set<() => void>();
  private on: PushSub | null = null;
  private busy = false;

  constructor(userId: string, deps: PushDeps) {
    this.userId = userId;
    this.d = deps;
    deps.onNudge(() => void this.start());
  }

  get state(): PushState {
    if (this.d.manager === null || this.d.notification === null || this.d.subtle === null)
      return this.d.standalone === false ? 'homescreen' : 'unsupported';
    if (this.d.notification.permission === 'denied') return 'blocked';
    return this.on !== null ? 'on' : 'off';
  }

  snapshot = (): PushState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(sub: PushSub | null): void {
    this.on = sub;
    for (const fn of this.listeners) fn();
  }

  // As the page loads signed in: what this user turned on here before is handed to their
  // terminals again; anything else found (another user's, a key that is gone) is ended.
  async start(): Promise<void> {
    const m = this.d.manager;
    if (m === null || this.busy) return;
    this.busy = true;
    try {
      const [sub, key] = await Promise.all([m.getSubscription(), this.d.store.get()]);
      const made = sub?.options?.applicationServerKey;
      const mine =
        sub !== null &&
        key !== null &&
        key.user_id === this.userId &&
        this.d.notification?.permission === 'granted' &&
        made !== null &&
        made !== undefined &&
        b64url(made) === key.pub
          ? whole(sub, key.d)
          : null;
      if (mine === null) {
        // Ended elsewhere: this page's frames forget it too.
        if (this.on !== null) {
          this.d.end(this.on.endpoint);
          this.set(null);
        }
        if (sub !== null || key !== null) await drop(this.d);
        return;
      }
      if (this.on?.endpoint === mine.endpoint && this.on.key === mine.key) return;
      this.set(mine);
      this.d.give(mine);
    } catch {
      // Not read: off until the user turns it on.
    } finally {
      this.busy = false;
    }
  }

  // Only from the user's press: the browser asks them here, and nowhere else.
  async turnOn(): Promise<PushState> {
    const { manager, notification, subtle } = this.d;
    if (manager === null || notification === null || subtle === null || this.busy) return this.state;
    this.busy = true;
    try {
      // First, while the press still counts as the user's.
      const asked = notification.permission === 'default' ? notification.requestPermission() : null;
      if ((asked === null ? notification.permission : await asked) !== 'granted') return this.state;
      // A key of this browser's own, for this one subscription.
      await drop(this.d);
      const key = await makeKey(subtle);
      const sub = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key.pub) });
      const mine = whole(sub, key.d);
      if (mine === null) {
        await sub.unsubscribe();
        return this.state;
      }
      await this.d.store.put({ user_id: this.userId, d: key.d, pub: key.pub });
      this.set(mine);
      this.d.give(mine);
      this.d.nudge();
    } catch {
      await drop(this.d).catch(() => {});
      this.set(null);
    } finally {
      this.busy = false;
      for (const fn of this.listeners) fn();
    }
    return this.state;
  }

  // Off, or signing out: the machines that can be told are told now, while their frames are
  // there; the browser ends the subscription, so the push service tells the rest; the key goes.
  turnOff(): Promise<void> {
    const was = this.on;
    if (was !== null) this.d.end(was.endpoint);
    this.set(null);
    return drop(this.d)
      .catch(() => {})
      .then(() => this.d.nudge());
  }
}

// Ends whatever subscription this browser has for Lem and deletes the key: what a page does when
// it finds itself signed out, with no frame to tell a machine through.
export async function drop(d: Pick<PushDeps, 'manager' | 'store'>): Promise<void> {
  try {
    const sub = (await d.manager?.getSubscription()) ?? null;
    if (sub !== null) await sub.unsubscribe();
  } finally {
    await d.store.clear();
  }
}

const DB = 'lem-push';
const KEYS = 'key';

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

// One record, in this origin's IndexedDB: this browser's key.
export class IdbPushKeyStore implements PushKeyStore {
  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(KEYS);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('lem-push did not open'));
      r.onblocked = () => reject(new Error('lem-push is blocked'));
    });
  }

  private async run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    try {
      return await request(fn(db.transaction(KEYS, mode).objectStore(KEYS)));
    } finally {
      db.close();
    }
  }

  async get(): Promise<PushKey | null> {
    const k = (await this.run('readonly', (s) => s.get('k'))) as Partial<PushKey> | undefined;
    return typeof k?.user_id === 'string' && typeof k.d === 'string' && typeof k.pub === 'string'
      ? { user_id: k.user_id, d: k.d, pub: k.pub }
      : null;
  }

  async put(k: PushKey): Promise<void> {
    await this.run('readwrite', (s) => s.put(k, 'k'));
  }

  async clear(): Promise<void> {
    if (typeof indexedDB === 'undefined') return;
    await this.run('readwrite', (s) => s.delete('k'));
  }
}

class NoStore implements PushKeyStore {
  get = (): Promise<PushKey | null> => Promise.resolve(null);
  put = (): Promise<void> => Promise.reject(new Error('no store'));
  clear = (): Promise<void> => Promise.resolve();
}

const CHANNEL = 'lem-push';

export function browserDeps(): PushDeps {
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL);
  const w =
    typeof window === 'undefined' ? undefined : (window as unknown as { pushManager?: PushManagerLike });
  const nav =
    typeof navigator === 'undefined' ? undefined : (navigator as unknown as { standalone?: boolean });
  const idb = typeof indexedDB !== 'undefined';
  return {
    // Without a place for the key there is nothing to subscribe with.
    manager: idb ? (w?.pushManager ?? null) : null,
    notification: typeof Notification === 'undefined' ? null : Notification,
    subtle: typeof crypto === 'undefined' ? null : (crypto.subtle ?? null),
    store: idb ? new IdbPushKeyStore() : new NoStore(),
    standalone: nav?.standalone,
    give: setPush,
    end: endPush,
    nudge: () => channel?.postMessage('changed'),
    onNudge: (fn) => channel?.addEventListener('message', fn),
  };
}

// What the page's pushers are made of: the browser's own, but for a test.
export const pushEnv = { deps: browserDeps };

const pushers = new Map<string, Pusher>();

export function pusherFor(userId: string): Pusher {
  let p = pushers.get(userId);
  if (p === undefined) {
    p = new Pusher(userId, pushEnv.deps());
    pushers.set(userId, p);
  }
  return p;
}

// Sign-out, before the frames are taken down.
export function forgetPush(): void {
  for (const p of pushers.values()) void p.turnOff();
  pushers.clear();
}

// A page that is signed out keeps no subscription: a phone left subscribed would go on being
// told of someone's sessions.
export function dropPush(): Promise<void> {
  endPush(null);
  const d = pushEnv.deps();
  return drop(d)
    .catch(() => {})
    .then(() => d.nudge());
}
