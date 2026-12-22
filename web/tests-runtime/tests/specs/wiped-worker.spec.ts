// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
for (const state of ['installing', 'waiting'] as const) {
  test(`a worker still ${state} when its origin is cleared writes no cookie afterwards`, async ({ page }) => {
    await signIn(page);
    await open(page, RES.a1);
    const app = await contentFrame(page, RES.a1);
    expect(await app.evaluate(async () => (await fetch('/login')).status)).toBe(200);
    await expect.poll(() => app.evaluate(() => caches.keys()), { message: 'no cookie was kept' }).toEqual(['bitbang-cookies']);
    await setGlobalHooks([`sw-next-${state}`]);
    await app.evaluate(async () => void (await (await navigator.serviceWorker.getRegistration('/'))?.update()));
    await expect
      .poll(() =>
        app.evaluate(async (s) => {
          const next = (await navigator.serviceWorker.getRegistration('/'))?.[s];
          if (next) (window as unknown as Next).next = next;
          return Boolean(next);
        }, state),
      )
      .toBe(true);
    const answer = await page.evaluate(
      (o) =>
        new Promise((resolve) => {
          const f = document.createElement('iframe');
          window.addEventListener('message', (e: MessageEvent<{ t?: string }>) => {
            if (e.source === f.contentWindow) resolve(e.data.t);
          });
          f.onload = () => f.contentWindow?.postMessage({ v: 1, t: 'clear' }, o);
          f.src = `${o}/__bb/clear`;
          document.body.append(f);
        }),
      await originOf(RES.a1),
    );
    expect(answer).toBe('cleared');
    // The app's page is alive, as in a tab of its own, and hands the worker a cookie.
    const seen = await app.evaluate(async () => {
      (window as unknown as Next).next?.postMessage({ type: 'cookie_write', value: 'late=1; Path=/' });
      const names = new Set<string>();
      for (const until = performance.now() + 500; performance.now() < until; await new Promise((r) => setTimeout(r, 25)))
        for (const n of await caches.keys()) names.add(n);
      return [...names];
    });
    expect(seen, 'the next worker wrote after the clear').toEqual([]);
  });
}
