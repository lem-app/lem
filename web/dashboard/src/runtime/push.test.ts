// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it, vi } from 'vitest';
import { drop, Pusher, type PushDeps, type PushKey, type PushSub, type PushSubscriptionLike } from './push';

const b64url = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

function world(over: Partial<PushDeps> = {}, endpoint = 'https://web.push.apple.com/abc') {
  let sub: (PushSubscriptionLike & { key: Uint8Array }) | null = null;
  let kept: PushKey | null = null;
  const given: PushSub[] = [];
  const ended: string[] = [];
  const notification = {
    permission: 'default' as NotificationPermission,
    requestPermission: vi.fn(() => {
      notification.permission = 'granted';
      return Promise.resolve('granted' as NotificationPermission);
    }),
  };
  const manager = {
    getSubscription: vi.fn(() => Promise.resolve(sub)),
    subscribe: vi.fn((o: { userVisibleOnly: true; applicationServerKey: Uint8Array }) => {
      const mine = {
        endpoint,
        key: o.applicationServerKey,
        options: { applicationServerKey: o.applicationServerKey.slice().buffer },
        getKey: (name: 'p256dh' | 'auth') =>
          name === 'p256dh'
            ? Uint8Array.from([4, ...new Array<number>(64).fill(7)]).buffer
            : new Uint8Array(16).buffer,
        unsubscribe: vi.fn(() => {
          if (sub === mine) sub = null;
          return Promise.resolve(true);
        }),
      };
      sub = mine;
      return Promise.resolve(mine);
    }),
  };
  const deps: PushDeps = {
    manager,
    notification,
    subtle: crypto.subtle,
    store: {
      get: () => Promise.resolve(kept),
      put: (k) => {
        kept = k;
        return Promise.resolve();
      },
      clear: () => {
        kept = null;
        return Promise.resolve();
      },
    },
    standalone: undefined,
    give: (s) => void given.push(s),
    end: (e) => void ended.push(e),
    nudge: () => {},
    onNudge: () => {},
    ...over,
  };
  return {
    deps,
    manager,
    notification,
    given,
    ended,
    sub: () => sub,
    kept: () => kept,
    setKept: (k: PushKey | null) => {
      kept = k;
    },
  };
}

describe('push notifications', () => {
  it('asks the browser nothing until the switch is pressed', async () => {
    const w = world();
    const p = new Pusher('u_1', w.deps);
    await p.start();
    expect(p.state).toBe('off');
    expect(w.notification.requestPermission).not.toHaveBeenCalled();
    expect(w.manager.subscribe).not.toHaveBeenCalled();
    expect(w.given).toEqual([]);
  });

  it('on a press: makes a key of its own, subscribes with its public half, and hands the four values over', async () => {
    const w = world();
    const p = new Pusher('u_1', w.deps);
    expect(await p.turnOn()).toBe('on');
    expect(w.notification.requestPermission).toHaveBeenCalledTimes(1);
    const made = w.sub()?.key as Uint8Array;
    expect(made.length).toBe(65);
    expect(made[0]).toBe(4);
    expect(w.given).toHaveLength(1);
    const g = w.given[0] as PushSub;
    expect(Object.keys(g).sort()).toEqual(['auth', 'endpoint', 'key', 'p256dh']);
    expect(g.endpoint).toBe('https://web.push.apple.com/abc');
    expect(g.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The key handed over is the private half of the one subscribed with, and no other.
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      d: g.key,
      x: b64url(made.slice(1, 33)),
      y: b64url(made.slice(33)),
    };
    await expect(
      crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
    ).resolves.toBeTruthy();
    expect(w.kept()).toEqual({ user_id: 'u_1', d: g.key, pub: b64url(made) });
    // Another browser's key would be another: nothing is shared between them.
    const other = world();
    await new Pusher('u_1', other.deps).turnOn();
    expect((other.given[0] as PushSub).key).not.toBe(g.key);
  });

  it('a refusal turns nothing on and keeps nothing', async () => {
    const w = world();
    w.notification.requestPermission = vi.fn(() => {
      w.notification.permission = 'denied';
      return Promise.resolve('denied' as NotificationPermission);
    });
    const p = new Pusher('u_1', w.deps);
    expect(await p.turnOn()).toBe('blocked');
    expect(w.manager.subscribe).not.toHaveBeenCalled();
    expect(w.kept()).toBeNull();
    expect(w.given).toEqual([]);
  });

  it('a subscription at any other push service is ended and handed to nobody', async () => {
    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://api.push.apple.com/abc',
      'https://web.push.apple.com/a?b',
    ]) {
      const w = world({}, endpoint);
      expect(await new Pusher('u_1', w.deps).turnOn()).toBe('off');
      expect(w.given).toEqual([]);
      expect(w.sub()).toBeNull();
      expect(w.kept()).toBeNull();
    }
  });

  it('a page loaded again hands over what this user turned on, and ends anyone else’s', async () => {
    const w = world();
    await new Pusher('u_1', w.deps).turnOn();
    const first = w.given[0];
    const again = new Pusher('u_1', w.deps);
    await again.start();
    expect(again.state).toBe('on');
    expect(w.given).toEqual([first, first]);
    // Another user signed in to this browser: the first user's phone is not left subscribed.
    const other = new Pusher('u_2', w.deps);
    await other.start();
    expect(other.state).toBe('off');
    expect(w.given).toHaveLength(2);
    expect(w.sub()).toBeNull();
    expect(w.kept()).toBeNull();
  });

  it('a subscription made for another key is ended, not handed over', async () => {
    const w = world();
    await new Pusher('u_1', w.deps).turnOn();
    const k = w.kept() as PushKey;
    w.setKept({ ...k, pub: `B${'A'.repeat(86)}` });
    const p = new Pusher('u_1', w.deps);
    await p.start();
    expect(p.state).toBe('off');
    expect(w.given).toHaveLength(1);
    expect(w.sub()).toBeNull();
  });

  it('off: the machines are told, the browser unsubscribes, the key is deleted', async () => {
    const w = world();
    const p = new Pusher('u_1', w.deps);
    await p.turnOn();
    const sub = w.sub();
    await p.turnOff();
    expect(w.ended).toEqual(['https://web.push.apple.com/abc']);
    expect(sub?.unsubscribe).toHaveBeenCalled();
    expect(w.sub()).toBeNull();
    expect(w.kept()).toBeNull();
    expect(p.state).toBe('off');
  });

  it('signed out: whatever subscription and key are there go', async () => {
    const w = world();
    await new Pusher('u_1', w.deps).turnOn();
    await drop(w.deps);
    expect(w.sub()).toBeNull();
    expect(w.kept()).toBeNull();
  });

  it('says where there is no push, and where the Home Screen would give it', () => {
    const none = world({ manager: null });
    expect(new Pusher('u_1', none.deps).state).toBe('unsupported');
    const safari = world({ manager: null, standalone: false });
    expect(new Pusher('u_1', safari.deps).state).toBe('homescreen');
    const app = world({ standalone: true });
    expect(new Pusher('u_1', app.deps).state).toBe('off');
  });

  it('another tab of this browser follows: it hands over what was turned on, and stops when it is turned off', async () => {
    const w = world();
    // One browser: the same subscription and key store, and a channel between its two tabs.
    const heard: (() => void)[][] = [[], []];
    const tab = (n: 0 | 1) => {
      const given: PushSub[] = [];
      const ended: string[] = [];
      const p = new Pusher('u_1', {
        ...w.deps,
        give: (s) => void given.push(s),
        end: (e) => void ended.push(e),
        nudge: () => heard[1 - n]?.forEach((fn) => fn()),
        onNudge: (fn) => void heard[n]?.push(fn),
      });
      return { p, given, ended };
    };
    const a = tab(0);
    const b = tab(1);
    await a.p.turnOn();
    await vi.waitFor(() => expect(b.p.state).toBe('on'));
    expect(b.given).toEqual(a.given);
    await a.p.turnOff();
    await vi.waitFor(() => expect(b.p.state).toBe('off'));
    expect(b.ended).toEqual(['https://web.push.apple.com/abc']);
    expect(w.kept()).toBeNull();
  });
});
