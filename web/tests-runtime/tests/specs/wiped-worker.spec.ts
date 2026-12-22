// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, contentFrame, open, originOf, resourceFrame, setGlobalHooks, signIn } from '../lib/rt.ts';

type Holding = { held: (() => void)[] };

// The app's page stays alive through the wipe, as in a tab of its own.
test("an app's answer that sets cookies, on its way when the worker is wiped, leaves none behind", async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const app = await contentFrame(page, RES.a1);
  const conn = await resourceFrame(page, RES.a1);
  await conn.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const post = MessagePort.prototype.postMessage as (this: MessagePort, m: unknown) => void;
    const w = window as unknown as Holding;
    w.held = [];
    MessagePort.prototype.postMessage = function (this: MessagePort, m: { type?: string }) {
      if (m.type === 'proxy_headers' || w.held.length > 0) w.held.push(() => post.call(this, m));
      else post.call(this, m);
    };
  });
  const answer = app.evaluate(async () => {
    const r = await fetch('/login');
    return { status: r.status, body: await r.text(), cookies: r.headers.get('X-BB-Set-Cookie') };
  });
  await expect.poll(() => conn.evaluate(() => (window as unknown as Holding).held.length), { message: 'no answer was held' }).toBeGreaterThan(0);
  await app.evaluate(async () => {
    const worker = (await navigator.serviceWorker.getRegistration('/'))?.active;
    await new Promise((r) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = r;
      worker?.postMessage({ type: 'wipe' }, [ch.port2]);
    });
  });
  expect(await app.evaluate(() => caches.keys()), 'the wipe left a cache').toEqual([]);
  await conn.evaluate(() => {
    const w = window as unknown as Holding;
    const go = w.held;
    w.held = [];
    for (const f of go) f();
  });
  // Soft: the late write below is a fault of its own, and is looked for all the same.
  expect.soft(await answer).toEqual({ status: 200, body: '{"ok":true}', cookies: null });
  // A late write lands a moment after the answer: looked for over half a second.
  const seen = await app.evaluate(async () => {
    const names = new Set<string>();
    for (const until = performance.now() + 500; performance.now() < until; await new Promise((r) => setTimeout(r, 25)))
      for (const n of await caches.keys()) names.add(n);
    return [...names];
  });
  expect(seen, 'the wiped worker wrote again').toEqual([]);
});

// The next version of the worker reads the app's cookies as it starts, before it takes over.
type Next = { next?: ServiceWorker };
test.afterEach(() => setGlobalHooks([]));

// What the clear page of the app's origin answers a dashboard that asks it once.
async function clear(page: Page): Promise<unknown> {
  return page.evaluate(
    (o) =>
      new Promise((resolve) => {
        const f = document.createElement('iframe');
        window.addEventListener('message', (e: MessageEvent<{ t?: string }>) => {
          if (e.source !== f.contentWindow) return;
          f.remove();
          resolve(e.data.t);
        });
        f.onload = () => f.contentWindow?.postMessage({ v: 1, t: 'clear' }, o);
        f.src = `${o}/__bb/clear`;
        document.body.append(f);
      }),
    await originOf(RES.a1),
  );
}

// The app's page is alive, as in a tab of its own, and hands the next worker a cookie: the caches
// seen in the half second after.
const cachesAfterCookie = (app: Frame) =>
  app.evaluate(async () => {
    (window as unknown as Next).next?.postMessage({ type: 'cookie_write', value: 'late=1; Path=/' });
    const names = new Set<string>();
    for (const until = performance.now() + 500; performance.now() < until; await new Promise((r) => setTimeout(r, 25)))
      for (const n of await caches.keys()) names.add(n);
    return [...names];
  });

for (const state of ['installing', 'waiting'] as const) {
  test(`a worker still ${state} when its origin is cleared writes no cookie afterwards`, async ({ page }) => {
    await signIn(page);
    await open(page, RES.a1);
    const app = await contentFrame(page, RES.a1);
    expect(await app.evaluate(async () => (await fetch('/login')).status)).toBe(200);
    await expect.poll(() => app.evaluate(() => caches.keys()), { message: 'no cookie was kept' }).toEqual(['bitbang-cookies']);
    await setGlobalHooks([`sw-next-${state}`]);
    // Not awaited: Firefox ends an update only once the install has.
    await app.evaluate(async () => void (await navigator.serviceWorker.getRegistration('/'))?.update().catch(() => {}));
    await expect
      .poll(() =>
        app.evaluate(async (s) => {
          const next = (await navigator.serviceWorker.getRegistration('/'))?.[s];
          if (next) (window as unknown as Next).next = next;
          return Boolean(next);
        }, state),
      )
      .toBe(true);
    // An install that does not end holds up the unregistration: the worker is wiped, not gone.
    expect(await clear(page)).toBe(state === 'installing' ? 'clear_failed' : 'cleared');
    expect(await cachesAfterCookie(app), 'the next worker wrote after the clear').toEqual([]);
  });
}

// Not named by the browser before it has started, though it has read the cookies by then. Nor can a
// later try ask it: the unregistration goes through as soon as it has started.
test('a worker still starting when its origin is cleared writes no cookie once the origin is said to be cleared', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const app = await contentFrame(page, RES.a1);
  expect(await app.evaluate(async () => (await fetch('/login')).status)).toBe(200);
  await expect.poll(() => app.evaluate(() => caches.keys()), { message: 'no cookie was kept' }).toEqual(['bitbang-cookies']);
  await setGlobalHooks(['sw-next-starting']);
  await app.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration('/');
    reg?.addEventListener('updatefound', () => ((window as unknown as Next).next ??= reg.installing ?? undefined));
    const starting = new Promise((resolve) => (new BroadcastChannel('rt-next').onmessage = resolve));
    void reg?.update().catch(() => {});
    await starting;
  });
  expect(await clear(page), 'cleared with a worker still to come').toBe('clear_failed');
  await expect
    .poll(
      () => app.evaluate(async () => [Boolean((window as unknown as Next).next), (await navigator.serviceWorker.getRegistrations()).length]),
      { timeout: 20_000, message: 'the next worker never came, or stayed registered' },
    )
    .toEqual([true, 0]);
  expect(await clear(page)).toBe('cleared');
  expect(await cachesAfterCookie(app), 'the next worker wrote after the clear').toEqual([]);
});

// The clear page cannot list cookies at paths it does not know: that none of an app's cookies is
// the browser's own is what lets it say that they are gone.
test("an app's cookies, at any path, are never the browser's own", async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  const app = await contentFrame(page, RES.a1);
  const read = () =>
    app.evaluate(async () => {
      const jar = await caches.match('/__bitbang__/cookie-jar', { cacheName: 'bitbang-cookies' });
      return jar === undefined ? '' : jar.text();
    });
  await app.evaluate(async () => {
    await fetch('/login');
    document.cookie = 'deep=1; path=/deep';
    document.cookie = 'root=1; path=/; max-age=3600';
  });
  // A page that starts with cookies in the jar is given them another way.
  await app.evaluate(() => {
    (window as unknown as { left?: boolean }).left = true;
    location.reload();
  });
  // The page stays a moment after the call.
  const cookies = () => app.evaluate(() => ((window as unknown as { left?: boolean }).left ? '' : document.cookie)).catch(() => '');
  await expect.poll(cookies).toContain('root=1');
  const host = new URL(await originOf(RES.a1)).hostname;
  expect((await context.cookies()).filter((c) => host.endsWith(c.domain.replace(/^\./, ''))).map((c) => `${c.name} ${c.path}`)).toEqual([]);
  for (const name of ['sid', 'pref', 'deep', 'root']) await expect.poll(read).toContain(`"${name}"`);
});
