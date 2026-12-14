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

// A hostile app: what its own script can and cannot do.
// Evaluating in the content frame is acting as the app's script.

import { expect, test } from '../lib/fixtures.ts';
import { D, RES, contentFrame, hostLog, open, originOf, plant, probe, resourceFrame, signIn, storageOf } from '../lib/rt.ts';

const hasCanary = (s: { local: string[]; idb: string[]; caches: string[] }, tag: string) =>
  [...s.local, ...s.idb, ...s.caches].some((k) => k === `canary-${tag}`);

test('an app reaches neither the dashboard, another app, another machine nor a terminal', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  const a1 = await contentFrame(page, RES.a1);
  await plant(a1, 'o3');
  expect(await a1.evaluate(() => { try { return String(window.top?.document.title); } catch (e) { return (e as Error).name; } })).toBe('SecurityError');
  // The invitations upstream left are gone (the PC itself stays reachable
  // through the shared realm, as app-frame.js states).
  expect(await a1.evaluate(() => [typeof (window as unknown as Record<string, unknown>).__bitbang,
    typeof (parent as unknown as Record<string, unknown>).__bitbang, typeof (parent as unknown as Record<string, unknown>).__bitbangConnection])).toEqual(['undefined', 'undefined', 'undefined']);
  const own = await probe(context, RES.a1);
  expect(hasCanary(await storageOf(own), 'o3'), 'precondition: the probe sees A1').toBe(true);
  for (const r of [RES.a2, RES.a3, RES.termA]) {
    const p = await probe(context, r);
    expect(hasCanary(await storageOf(p), 'o3'), `${r.id} sees A1's canary`).toBe(false);
  }
  const d = await page.evaluate(() => Object.keys(localStorage).join(','));
  expect(d).not.toContain('canary');
});

test('whatever app script asks, the host sees only http/websocket SYNs for this app', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const a1 = await contentFrame(page, RES.a1);
  const t0 = Date.now();
  await a1.evaluate(async () => {
    const forged = [
      { type: 'ws_open', openId: 7001, pathname: '/__bitbang/shell?pty=true', protocols: [] },
      { type: 'ws_open', openId: 7002, pathname: '/x', protocols: [], resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA', kind: 'terminal' },
      { type: 'ws_open', openId: 7003, pathname: '/y', protocols: [], resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A2' },
    ];
    for (const m of forged) parent.postMessage(m, location.origin);
    await fetch('/__bitbang/terminal').catch(() => {});
    await fetch('/whoami?o7', { method: 'POST', headers: { 'x-resource': 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA' } });
    await new Promise((r) => setTimeout(r, 1500));
  });
  const syn = (await hostLog('syn')).filter((l) => l.at >= t0 && l.machine === RES.a1.machine);
  expect(syn.length, 'precondition: SYNs arrived').toBeGreaterThan(0);
  for (const l of syn) {
    expect([l.type, l.resource]).toEqual([expect.stringMatching(/^(http|websocket)$/), RES.a1.id]);
  }
});

test('an app URL opened top-level gets the refusal page, and the app sees nothing', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await contentFrame(page, RES.a1);
  const a1 = await originOf(RES.a1);
  const t0 = Date.now();
  // From nowhere (evil.test linking, a typed URL)...
  const top = await context.newPage();
  await top.goto(`${a1}/whoami?o8-direct`);
  await expect(top.locator('body')).toContainText('only works inside the Lem dashboard');
  // ...and from another app, through allow-popups-to-escape-sandbox.
  await open(page, RES.a2);
  const a2 = await contentFrame(page, RES.a2);
  const popup = context.waitForEvent('page');
  await a2.evaluate((u) => {
    const i = document.createElement('iframe');
    document.body.appendChild(i);
    i.contentWindow?.open(u);
  }, `${a1}/whoami?o8-popup`);
  const p = await popup;
  await expect(p.locator('body')).toContainText('only works inside the Lem dashboard');
  await page.waitForTimeout(1000);
  const seen = (await hostLog('upstream')).filter((l) => l.at >= t0 && String(l.path).includes('o8'));
  expect(seen, 'the app served a top-level load').toEqual([]);
});

test('an unattributed frame of A1 is GET only, cookieless, Origin null', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const a1 = await contentFrame(page, RES.a1);
  await a1.evaluate(() => fetch('/login'));
  await open(page, RES.a2);
  const a2 = await contentFrame(page, RES.a2);
  const a1o = await originOf(RES.a1);
  const t0 = Date.now();
  await a2.evaluate((o) => {
    const f = document.createElement('iframe');
    f.setAttribute('referrerpolicy', 'no-referrer');
    f.src = `${o}/whoami?o9-get`;
    document.body.appendChild(f);
    const sink = document.createElement('iframe');
    sink.name = 'o9sink';
    document.body.appendChild(sink);
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = `${o}/post-target?o9-post`;
    form.target = 'o9sink';
    form.setAttribute('rel', 'noreferrer');
    document.body.appendChild(form);
    form.submit();
  }, a1o);
  await expect.poll(async () => (await hostLog('upstream')).filter((l) => l.at >= t0 && String(l.path).startsWith('/whoami?o9')).length, { timeout: 15_000 }).toBeGreaterThan(0);
  const got = (await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id);
  const get = got.find((l) => String(l.path).startsWith('/whoami?o9'));
  expect(get?.cookie, 'cookies on an unattributed GET').toBe('');
  expect(get?.sent_origin, 'an unattributed request carried an Origin').toBe('');
  expect(got.filter((l) => String(l.path).startsWith('/post-target')), 'an unattributed POST reached the app').toEqual([]);
});

test('A2 cannot frame A1 start, A1 content, A1 clear or a terminal', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  await plant(await contentFrame(page, RES.a1), 'framed');
  await open(page, RES.a2);
  const a2 = await contentFrame(page, RES.a2);
  const a1o = await originOf(RES.a1);
  const to = await originOf(RES.termA);
  const targets = [`${a1o}/__bb/start`, `${a1o}/landed?framed`, `${a1o}/__bb/clear`, `${to}/__bb/term`];
  await a2.evaluate((urls) => {
    for (const u of urls) {
      const f = document.createElement('iframe');
      f.src = u;
      document.body.appendChild(f);
    }
  }, targets);
  await page.waitForTimeout(3000);
  // Rendered means the target's own document is in the frame: a frame refused
  // by frame-ancestors keeps its URL on WebKit but holds no such document.
  const markers = ['app-frame.js', 'Landed', 'clear.js', 'term.js'];
  const frames = a2.childFrames();
  for (const [i, t] of targets.entries()) {
    const f = frames.find((x) => x.url() === t);
    const rendered = f
      ? await Promise.race([
          f.evaluate((m) => document.documentElement.outerHTML.includes(m), markers[i] ?? '').catch(() => false),
          new Promise<boolean>((r) => setTimeout(() => r(false), 3000)),
        ])
      : false;
    expect(rendered, `${t} rendered under A2`).toBe(false);
  }
  expect((await storageOf(await probe(context, RES.a1))).local).toContain('canary-framed');
});

test('the content frame stays on its origin; an external redirect becomes the new-tab page', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const conn = await resourceFrame(page, RES.a1);
  const a1 = await contentFrame(page, RES.a1);
  const evil: string[] = [];
  page.on('request', (r) => { if (r.url().startsWith('https://evil.test/landing')) evil.push(r.url()); });
  await a1.evaluate(() => { location.href = 'https://evil.test/landing?external-nav'; });
  await page.waitForTimeout(1500);
  expect(evil, 'the content frame left A1').toEqual([]);
  // Back to the app, then an external Location.
  await conn.evaluate(() => { (document.querySelector('iframe.app') as HTMLIFrameElement).src = '/redirect-external'; });
  const content = conn.childFrames()[0];
  if (!content) throw new Error('no content frame');
  await expect(content.getByRole('link', { name: /Open https:\/\/evil\.test in a new tab/ })).toBeVisible();
  await expect(content.getByRole('link')).toHaveAttribute('rel', 'noopener noreferrer');
  // A Location naming the upstream's literal address becomes a path.
  await conn.evaluate(() => { (document.querySelector('iframe.app') as HTMLIFrameElement).src = '/redirect-upstream'; });
  await expect(content.locator('#title')).toHaveText('Landed');
});

test("only Lem's worker, at /, whatever the app registers or caches", async ({ page, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  await signIn(page);
  await open(page, RES.a1);
  const a1 = await contentFrame(page, RES.a1);
  const results = await a1.evaluate(async () => {
    const reg = (u: string, scope?: string) =>
      ServiceWorkerContainer.prototype.register.call(navigator.serviceWorker, u, scope ? { scope } : {}).then(
        (r) => `registered ${r.scope}`,
        (e: Error) => `refused ${e.name}`,
      );
    await (await caches.open('evil')).put('/__bitbang__/app-frame.js', new Response('window.pwned=1', { headers: { 'Content-Type': 'text/javascript' } }));
    return {
      evil: await reg('/evil-sw.js'),
      runtime: await reg('/__bitbang__/connection.js', '/__bitbang__/'),
      query: await reg('/__bitbang__/label-sw.js?x'),
      scoped: await reg('/__bitbang__/label-sw.js', '/x/'),
    };
  });
  expect(results.evil).toMatch(/^refused/);
  expect(results.runtime).toMatch(/^refused/);
  expect(results.query).toMatch(/^refused/);
  await page.waitForTimeout(3000);
  const scopes = await a1.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope));
  const a1o = await originOf(RES.a1);
  expect(scopes, `(scoped: ${results.scoped})`).toEqual([`${a1o}/`]);
  // Reloaded, the frame runs the network's runtime, not the planted one.
  await page.reload();
  await open(page, RES.a1);
  const again = await contentFrame(page, RES.a1);
  expect(await (await resourceFrame(page, RES.a1)).evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  expect(await again.evaluate(() => document.getElementById('app')?.textContent)).toBe(RES.a1.id);
});

test('the shim enters apps with a strict CSP (nonce, self), and frame-busting headers are replaced', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const conn = await resourceFrame(page, RES.a1);
  await contentFrame(page, RES.a1);
  const at = async (path: string) => {
    await conn.evaluate((p) => { (document.querySelector('iframe.app') as HTMLIFrameElement).src = p; }, path);
    const f = conn.childFrames()[0];
    if (!f) throw new Error('no content frame');
    // The new document, loaded: the old one also has #app.
    await f.waitForURL((u) => u.pathname === path);
    await f.waitForLoadState('load');
    await expect(f.locator('#app')).toHaveText(RES.a1.id);
    return f.evaluate(() => ({ shim: WebSocket.name, inline: (window as unknown as { appInline?: number }).appInline ?? 0 }));
  };
  expect(await at('/csp-nonce')).toEqual({ shim: 'BitBangWebSocket', inline: 1 });
  expect(await at('/csp-self')).toEqual({ shim: 'BitBangWebSocket', inline: 0 });
  expect((await at('/xfo')).shim).toBe('BitBangWebSocket');
  void D;
});

test('Origin: unsafe methods and WebSocket opens carry the app real origin, which the host rewrites', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const a1 = await contentFrame(page, RES.a1);
  const own = await originOf(RES.a1);
  const t0 = Date.now();
  const status = await a1.evaluate(async () => {
    const post = await fetch('/post-target?origin', { method: 'POST', body: 'x' });
    await fetch('/whoami?origin-get');
    return post.status;
  });
  expect(status, "the host refused the app's own POST").toBe(200);
  const up = (await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id);
  const post = up.find((l) => String(l.path).startsWith('/post-target?origin'));
  expect(post?.sent_origin).toBe(own);
  expect(post?.origin).toBe('http://127.0.0.1:8080');
  expect(String(post?.sent_referer)).toMatch(new RegExp(`^${own.replace(/[.]/g, '\\.')}/`));
  expect(String(post?.referer)).toMatch(/^http:\/\/127\.0\.0\.1:8080\//);
  const get = up.find((l) => String(l.path).startsWith('/whoami?origin-get'));
  expect(get?.sent_origin, 'a GET carries no Origin').toBe('');
  await a1.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`wss://${location.host}/ws-origin`);
        ws.onopen = () => resolve();
        ws.onclose = () => reject(new Error('closed'));
        setTimeout(() => reject(new Error('timeout')), 10_000);
      }),
  );
  const syn = (await hostLog('syn')).filter((l) => l.at >= t0 && l.pathname === '/ws-origin').at(-1);
  expect((syn?.headers as Record<string, string> | undefined)?.origin).toBe(own);
  // A method-override header makes a GET unsafe: it carries Origin.
  const t1 = Date.now();
  await a1.evaluate(() => fetch('/whoami?override', { headers: { 'X-HTTP-Method-Override': 'DELETE' } }));
  const ov = (await hostLog('upstream')).filter((l) => l.at >= t1 && String(l.path).startsWith('/whoami?override')).at(-1);
  expect(ov?.sent_origin).toBe(own);
});

test('a document the app isolates with a CSP sandbox is never attributed: its POST never reaches the app', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const a1 = await contentFrame(page, RES.a1);
  await a1.evaluate(() => fetch('/login'));
  const t0 = Date.now();
  // The app frames its own untrusted HTML; that HTML asks for a full
  // referrer and submits a POST to the app.
  await a1.evaluate(() => {
    const f = document.createElement('iframe');
    f.src = '/sandboxed';
    document.body.appendChild(f);
  });
  await expect
    .poll(async () => (await hostLog('upstream')).filter((l) => l.at >= t0 && l.path === '/sandboxed').length, { timeout: 15_000 })
    .toBeGreaterThan(0);
  await page.waitForTimeout(2500);
  const posts = (await hostLog('upstream')).filter((l) => l.at >= t0 && String(l.path).startsWith('/post-target?sbx'));
  expect(posts, "the sandboxed document's POST reached the app").toEqual([]);
});

test('the SYN carries none of the proxy or Lem headers app script sets', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const a1 = await contentFrame(page, RES.a1);
  const t0 = Date.now();
  await a1.evaluate(() =>
    fetch('/whoami?hdr', {
      method: 'POST',
      body: 'x',
      headers: { 'X-Forwarded-For': '10.0.0.1', 'X-Forwarded-Host': 'evil.test', 'X-Lem-Resource': 'trm_x', Forwarded: 'for=1', 'X-Ok': '1' },
    }),
  );
  const mine = async () => (await hostLog('syn')).filter((l) => l.at >= t0 && String(l.pathname).startsWith('/whoami?hdr'));
  await expect.poll(async () => (await mine()).length).toBeGreaterThan(0);
  const names = Object.keys(((await mine()).at(-1)?.headers as Record<string, string> | undefined) ?? {});
  expect(names).toContain('x-ok');
  expect(names.filter((n) => /^(x-forwarded-|x-lem-|forwarded$|host$|connection$)/.test(n))).toEqual([]);
});

test('reload: D reloaded, the app reopens through its registered worker', async ({ page, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  await signIn(page);
  await open(page, RES.a1);
  await contentFrame(page, RES.a1);
  await page.reload();
  const again = await (async () => {
    await open(page, RES.a1);
    return contentFrame(page, RES.a1);
  })().catch((e: Error) => {
    throw new Error(`the app did not reopen after a reload: ${e.message}`);
  });
  expect(await again.evaluate(() => document.getElementById('app')?.textContent)).toBe(RES.a1.id);
  expect(await (await resourceFrame(page, RES.a1)).evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
});

test("a frame its old worker controls loads no app until its init has started the worker (the session-cookie sweep asked first), however late the registration", async ({ page, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  await signIn(page);
  await open(page, RES.a1);
  await contentFrame(page, RES.a1);
  // From the reload on, the connection frame's registration waits for the
  // test: a register() stuck behind another job, as browsers do.
  await page.addInitScript(() => {
    if (location.pathname !== '/__bb/start') return;
    const register = ServiceWorkerContainer.prototype.register;
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    (window as unknown as { __release: () => void }).__release = release;
    ServiceWorkerContainer.prototype.register = function (...a: Parameters<typeof register>) {
      return gate.then(() => register.apply(this, a));
    };
  });
  await page.reload();
  const t0 = Date.now();
  await open(page, RES.a1);
  const conn = await resourceFrame(page, RES.a1);
  expect(await conn.evaluate(() => navigator.serviceWorker.controller !== null), 'precondition: the old worker controls the frame').toBe(true);
  // The session is open; the content frame would follow at once.
  await page.waitForTimeout(1000);
  expect(conn.childFrames(), 'a content frame before the init hook ended').toHaveLength(0);
  expect((await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === RES.a1.id), 'an app request before the init hook ended').toEqual([]);
  await conn.evaluate(() => (window as unknown as { __release: () => void }).__release());
  const again = await contentFrame(page, RES.a1);
  expect(await again.evaluate(() => document.getElementById('app')?.textContent)).toBe(RES.a1.id);
});
