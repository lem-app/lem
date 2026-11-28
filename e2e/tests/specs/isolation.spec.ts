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

// Cross-origin isolation, probed from app script (a hostile page). The P1-A
// spike found these protected (claims_ef.js, sw_probe.js); they pass today
// and stay as guards, so a regression in the hardened runtime fails the run.

import { SECURE, expect, test } from '../lib/fixtures.ts';
import { openApp } from '../lib/browser.ts';
import { listener } from '../lib/topology.ts';

test.describe('isolation', () => {
  test("app script cannot read the top page's DOM or location", async ({ page }) => {
    const frame = await openApp(page, listener('agent-a-app'));
    const r = await frame.evaluate(() => {
      const out: Record<string, string> = {};
      const top = window.top;
      try {
        out.dom = String(top?.document.body.innerHTML.length);
      } catch (e) {
        out.dom = (e as Error).name;
      }
      try {
        out.location = String(top?.location.href);
      } catch (e) {
        out.location = (e as Error).name;
      }
      try {
        out.storage = String(top?.localStorage.length);
      } catch (e) {
        out.storage = (e as Error).name;
      }
      return out;
    });
    expect(r, `${SECURE} app script read the top page`).toEqual({
      dom: 'SecurityError',
      location: 'SecurityError',
      storage: 'SecurityError',
    });
  });

  test('messages forged by app script to the top page are ignored', async ({ page }) => {
    const frame = await openApp(page, listener('agent-a-app'));
    const url = page.url();
    const title = await page.title();
    await frame.evaluate(() => {
      const top = window.top;
      if (top === null) return;
      for (const msg of [
        { type: 'open', path: '/forged-by-app', newTab: false },
        { type: 'title', title: 'forged-by-app' },
        { type: 'routing', routing: 'direct' },
        { type: 'reload' },
      ]) {
        top.postMessage(msg, '*');
      }
    });
    await page.waitForTimeout(3000);
    expect({ url: page.url(), title: await page.title() }, `${SECURE} the top page acted on a forged message`).toEqual({
      url,
      title,
    });
  });

  test("apps on different machines cannot read each other's cookies, Cache, IndexedDB or storage", async ({
    page,
    context,
  }) => {
    const a = await openApp(page, listener('agent-a-app'));
    await a.evaluate(async () => {
      await fetch('/login', { method: 'POST' });
      document.cookie = 'e2e_canary=planted; path=/';
      localStorage.setItem('e2e_canary', 'planted');
      const c = await caches.open('e2e-canary');
      await c.put('/e2e-canary', new Response('planted'));
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open('e2e-canary', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('s');
        req.onsuccess = () => {
          req.result.close();
          resolve();
        };
        req.onerror = () => reject(new Error('indexedDB open failed'));
      });
    });
    expect(await a.evaluate(async () => ((await (await fetch('/me')).json()) as { auth: boolean }).auth)).toBe(true);

    const p2 = await context.newPage();
    const b = await openApp(p2, listener('agent-b-app'));
    expect(new URL(b.url()).origin, 'the two apps are in one origin').not.toBe(new URL(a.url()).origin);
    const seen = await b.evaluate(async () => {
      const dbs = (await indexedDB.databases()).map((d) => d.name ?? '');
      return {
        session: ((await (await fetch('/me', { cache: 'no-store' })).json()) as { auth: boolean }).auth,
        cookie: document.cookie.includes('e2e_canary'),
        localStorage: localStorage.getItem('e2e_canary') !== null,
        cache: (await caches.keys()).includes('e2e-canary'),
        indexedDB: dbs.includes('e2e-canary'),
      };
    });
    expect(seen, `${SECURE} machine B's app saw machine A's state`).toEqual({
      session: false,
      cookie: false,
      localStorage: false,
      cache: false,
      indexedDB: false,
    });
  });

  test('app content cannot register its own service worker', async ({ page }) => {
    const frame = await openApp(page, listener('agent-a-app'));
    // Today device-shim.js replaces register() with one that resolves to the
    // runtime's own registration, and the label host would not serve
    // /evil-sw.js anyway; either way, what counts is what ends up installed.
    const r = await frame.evaluate(async () => {
      // The shimmed register(), then the browser's own, past the shim.
      for (const register of [
        (u: string) => navigator.serviceWorker.register(u, { scope: '/' }),
        (u: string) => ServiceWorkerContainer.prototype.register.call(navigator.serviceWorker, u, { scope: '/' }),
      ]) {
        try {
          await register('/evil-sw.js');
        } catch {
          // refused
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const regs = await navigator.serviceWorker.getRegistrations();
      const paths = (u: string | undefined): string => (u === undefined ? '' : new URL(u).pathname);
      return {
        workers: regs.flatMap((reg) =>
          [reg.active, reg.waiting, reg.installing].filter((w) => w !== null).map((w) => paths(w?.scriptURL)),
        ),
        controller: paths(navigator.serviceWorker.controller?.scriptURL),
        hijacked: (await (await fetch('/whoami', { cache: 'no-store' })).text()).includes('hijacked'),
      };
    });
    expect(r, `${SECURE} an app-supplied service worker was installed`).toEqual({
      workers: ['/__bitbang__/label-sw.js'],
      controller: '/__bitbang__/label-sw.js',
      hijacked: false,
    });
  });
});
