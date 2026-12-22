// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, test } from '../lib/fixtures.ts';
import { RES, contentFrame, open, resourceFrame, signIn } from '../lib/rt.ts';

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
