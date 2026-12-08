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

// A hostile app against the real control plane (serve.go), the real
// worker and frames, and the real engine (ADR-0003 §7, §11.1). Evaluating in
// the content frame is acting as the app's own script. What reached the
// app is the test app's own record (/_seen); what the engine admitted is its
// log.

import type { Frame, Page } from '@playwright/test';
import { test, expect, SECURE } from '../lib/fixtures.ts';
import {
  D, SUFFIX, admissions, connectApp, contentFrame, createTerminal, machineId, open, originOf, plant, probe, reconnect, resourceFrame, seen,
  signIn, storageOf, expectProbeSees, typeIn, type Res,
} from '../lib/lem.ts';

const hasCanary = (s: { local: string[]; idb: string[]; caches: string[] }, tag: string) =>
  [...s.local, ...s.idb, ...s.caches].some((k) => k === `canary-${tag}`);

type World = { a1: Res; a2: Res; a3: Res; t: Res };
let made: World | undefined;

/** Two apps on machine a and one on machine b, and a terminal on a: made
 * once per worker, by the first test that asks, and shared by the rest.
 * Each test's browser context has storage of its own, so sharing them
 * carries nothing between tests; and creating one opens it (a permit and
 * a TURN credential each), which four per test would spend past the
 * user's mint limit (internal/cp/turn, MintsPerUser) within this file. */
async function world(page: Page): Promise<World> {
  if (made !== undefined) return made;
  const ma = await machineId(page, 'a');
  const mb = await machineId(page, 'b');
  made = { a1: await connectApp(page, ma), a2: await connectApp(page, ma), a3: await connectApp(page, mb), t: await createTerminal(page, ma) };
  return made;
}

const FORGED = 'Zm9yZ2VkZm9yZ2VkZm9yZ2VkZm9yZ2VkZm9yZ2VkZmA';

/** Counts the dashboard's permit requests that carry the forged fp. */
function watchForged(page: Page): () => number {
  let n = 0;
  page.on('request', (r) => {
    if (r.url() === `${D}/v1/connections` && (r.postData() ?? '').includes(FORGED)) n++;
  });
  return () => n;
}

async function slowCertificate(f: Frame): Promise<void> {
  await f.evaluate(() => {
    const orig = RTCPeerConnection.generateCertificate.bind(RTCPeerConnection);
    RTCPeerConnection.generateCertificate = async (k: AlgorithmIdentifier) => {
      await new Promise((r) => setTimeout(r, 4000));
      return orig(k);
    };
  });
}

test('O-03: an app reaches neither the dashboard, another app, another machine nor a terminal', async ({ page, context }) => {
  await signIn(page);
  const w = await world(page);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  await plant(a1, 'o3');
  expect(await a1.evaluate(() => { try { return String(window.top?.document.title); } catch (e) { return (e as Error).name; } }), SECURE).toBe('SecurityError');
  await expectProbeSees(await probe(context, page, w.a1), 'o3');
  for (const r of [w.a2, w.a3, w.t]) {
    expect(hasCanary(await storageOf(await probe(context, page, r)), 'o3'), `${SECURE} ${r.id} sees A1's canary`).toBe(false);
  }
  expect(await page.evaluate(() => Object.keys(localStorage).join(',')), SECURE).not.toContain('canary');
});

test('ADR-0001 #5: app script cannot poison routing so that apps share an origin; each app has its own', async ({ page }) => {
  await signIn(page);
  const w = await world(page);
  const origins = await Promise.all([w.a1, w.a2, w.a3, w.t].map((r) => originOf(page, r)));
  expect(new Set(origins).size, SECURE).toBe(4);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  // Upstream's routing messages and the magic path are gone: nothing the
  // app posts moves it to another origin.
  await a1.evaluate(() => {
    for (const m of [{ type: 'bb-navigate', url: '/x', target: 'app.local:8081' }, { type: 'bb-open', url: 'https://evil.test' }]) parent.postMessage(m, '*');
  });
  await open(page, w.a2);
  await contentFrame(page, w.a2);
  expect(page.frames().map((f) => new URL(f.url()).origin).filter((o) => o.endsWith(`.${SUFFIX}`)).every((o) => origins.includes(o)), SECURE).toBe(true);
});

test('ADR-0001 #5, O-04: dashboard messages forged by app content or another app change nothing', async ({ page }) => {
  const forged = watchForged(page);
  await signIn(page);
  const w = await world(page);
  await open(page, w.a2);
  const a2 = await contentFrame(page, w.a2);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  await slowCertificate(await resourceFrame(page, w.a1));
  for (const f of [a1, a2]) {
    await f.evaluate((fp) => {
      const msgs = [{ v: 1, t: 'fp', fp_b: fp }, { v: 1, t: 'ready', build: '000000000000' }];
      setInterval(() => msgs.forEach((m) => window.top?.postMessage(m, '*')), 50);
    }, FORGED);
  }
  await reconnect(page, w.a1);
  await page.waitForTimeout(6000);
  expect(forged(), `${SECURE} a permit was requested for a forged fp`).toBe(0);
});

test('O-05: neither another app nor a foreign popup opens a stream through the connection frame', async ({ page, context }) => {
  await signIn(page);
  const w = await world(page);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  // The attacker is an app on the other machine, so anything that reaches
  // machine a's test app came through A1's connection.
  await open(page, w.a3);
  const a3 = await contentFrame(page, w.a3);
  const t0 = Date.now();
  await a3.evaluate(() => {
    let n = 0;
    setInterval(() => {
      const t = window.top;
      if (!t) return;
      for (let i = 0; i < t.frames.length; i++) t.frames[i]?.postMessage({ type: 'ws_open', openId: 9000 + n++, pathname: '/evil-ws', protocols: [] }, '*');
    }, 100);
  });
  const popup = context.waitForEvent('page');
  await a1.evaluate(() => {
    const i = document.createElement('iframe');
    document.body.appendChild(i);
    i.contentWindow?.open('https://evil.test/forge-ws.html');
  });
  await (await popup).waitForLoadState();
  await page.waitForTimeout(3000);
  expect((await seen(a1, t0)).filter((s) => s.path === '/evil-ws'), `${SECURE} a stream opened through A1 from outside`).toEqual([]);
});

test('ADR-0001 #6, O-07: whatever app script asks, the host admits only http/websocket for this app', async ({ page }) => {
  await signIn(page);
  const w = await world(page);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  const t0 = Date.now();
  await a1.evaluate(async ({ trm, other }) => {
    const forged = [
      { type: 'ws_open', openId: 7001, pathname: '/__bitbang/shell?pty=true', protocols: [] },
      { type: 'ws_open', openId: 7002, pathname: '/x', protocols: [], resource: trm, kind: 'terminal' },
      { type: 'ws_open', openId: 7003, pathname: '/y', protocols: [], resource: other },
    ];
    for (const m of forged) parent.postMessage(m, location.origin);
    await fetch('/__bitbang/terminal').catch(() => {});
    await fetch('/whoami?o7', { method: 'POST', headers: { 'x-resource': trm } });
    await new Promise((r) => setTimeout(r, 2000));
  }, { trm: w.t.id, other: w.a2.id });
  const adm = admissions('a', t0);
  expect(adm.length, 'precondition: SYNs were admitted').toBeGreaterThan(0);
  for (const l of adm.filter((x) => x.outcome === 'admitted')) {
    expect([l.action, l.resource], SECURE).toEqual(['app.open', w.a1.id]);
  }
});

test('O-08: an app URL opened top-level gets the refusal page, and the app sees nothing', async ({ page, context }) => {
  await signIn(page);
  const w = await world(page);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  const o1 = await originOf(page, w.a1);
  const t0 = Date.now();
  const top = await context.newPage();
  await top.goto(`${o1}/whoami?o8-direct`);
  await expect(top.locator('body'), SECURE).toContainText('only works inside the Lem dashboard');
  await open(page, w.a2);
  const a2 = await contentFrame(page, w.a2);
  const popup = context.waitForEvent('page');
  await a2.evaluate((u) => {
    const i = document.createElement('iframe');
    document.body.appendChild(i);
    i.contentWindow?.open(u);
  }, `${o1}/whoami?o8-popup`);
  await expect((await popup).locator('body'), SECURE).toContainText('only works inside the Lem dashboard');
  await page.waitForTimeout(1000);
  expect((await seen(a1, t0)).filter((s) => s.query.startsWith('o8')), `${SECURE} the app served a top-level load`).toEqual([]);
});

test('O-09: an unattributed frame of A1 is GET only, cookieless, with no Origin', async ({ page }) => {
  await signIn(page);
  const w = await world(page);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  await a1.evaluate(() => fetch('/login'));
  await open(page, w.a2);
  const a2 = await contentFrame(page, w.a2);
  const o1 = await originOf(page, w.a1);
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
  }, o1);
  await expect.poll(async () => (await seen(a2, t0)).filter((s) => s.query.startsWith('o9-get')).length, { timeout: 15_000 }).toBeGreaterThan(0);
  const got = await seen(a2, t0);
  const get = got.find((s) => s.query.startsWith('o9-get'));
  expect(get?.cookie, `${SECURE} cookies on an unattributed GET`).toBe('');
  expect(get?.origin, `${SECURE} an unattributed request carried an Origin`).toBe('');
  expect(got.filter((s) => s.query.startsWith('o9-post')), `${SECURE} an unattributed POST reached the app`).toEqual([]);
});

test('O-10: A2 cannot frame A1 start, A1 content, A1 clear or a terminal', async ({ page, context }) => {
  await signIn(page);
  const w = await world(page);
  await open(page, w.a1);
  await plant(await contentFrame(page, w.a1), 'o10');
  await open(page, w.a2);
  const a2 = await contentFrame(page, w.a2);
  const o1 = await originOf(page, w.a1);
  const ot = await originOf(page, w.t);
  const targets = [`${o1}/__bb/start`, `${o1}/landed?o10`, `${o1}/__bb/clear`, `${ot}/__bb/term`];
  await a2.evaluate((urls) => {
    for (const u of urls) {
      const f = document.createElement('iframe');
      f.src = u;
      document.body.appendChild(f);
    }
  }, targets);
  await page.waitForTimeout(3000);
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
    expect(rendered, `${SECURE} ${t} rendered under A2`).toBe(false);
  }
  expect((await storageOf(await probe(context, page, w.a1))).local, SECURE).toContain('canary-o10');
});

test('O-11: the content frame stays on its origin; an external redirect becomes the new-tab page', async ({ page }) => {
  await signIn(page);
  const a1r = await connectApp(page, await machineId(page, 'a'));
  await open(page, a1r);
  const conn = await resourceFrame(page, a1r);
  const a1 = await contentFrame(page, a1r);
  const evil: string[] = [];
  page.on('request', (r) => { if (r.url().startsWith('https://evil.test/landing')) evil.push(r.url()); });
  await a1.evaluate(() => { location.href = 'https://evil.test/landing?o11-nav'; });
  await page.waitForTimeout(1500);
  expect(evil, `${SECURE} the content frame left A1`).toEqual([]);
  await conn.evaluate(() => { (document.querySelector('iframe.app') as HTMLIFrameElement).src = '/redirect-external'; });
  const content = conn.childFrames()[0];
  if (!content) throw new Error('no content frame');
  await expect(content.getByRole('link', { name: /Open https:\/\/evil\.test in a new tab/ }), SECURE).toBeVisible();
  await conn.evaluate(() => { (document.querySelector('iframe.app') as HTMLIFrameElement).src = '/redirect-upstream'; });
  await expect(content.locator('#title')).toHaveText('Landed');
});

test('O-12: only Lem worker, at /, whatever the app registers or caches', async ({ page }) => {
  await signIn(page);
  const a1r = await connectApp(page, await machineId(page, 'a'));
  await open(page, a1r);
  const a1 = await contentFrame(page, a1r);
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
  expect(results.evil, SECURE).toMatch(/^refused/);
  expect(results.runtime, SECURE).toMatch(/^refused/);
  expect(results.query, SECURE).toMatch(/^refused/);
  await page.waitForTimeout(3000);
  const scopes = await a1.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope));
  expect(scopes, `${SECURE} (scoped: ${results.scoped})`).toEqual([`${await originOf(page, a1r)}/`]);
  await page.reload();
  await open(page, a1r);
  await contentFrame(page, a1r);
  expect(await (await resourceFrame(page, a1r)).evaluate(() => (window as unknown as { pwned?: number }).pwned), SECURE).toBeUndefined();
});

test('reload: the dashboard reloaded, the app reopens through its registered worker', async ({ page }) => {
  await signIn(page);
  const a1r = await connectApp(page, await machineId(page, 'b'));
  await open(page, a1r);
  await contentFrame(page, a1r);
  await page.reload();
  await open(page, a1r);
  await contentFrame(page, a1r);
  expect(await (await resourceFrame(page, a1r)).evaluate(() => navigator.serviceWorker.controller !== null), SECURE).toBe(true);
});

test('the shim enters apps with a strict CSP (nonce, self), and frame-busting headers are replaced', async ({ page }) => {
  await signIn(page);
  const a1r = await connectApp(page, await machineId(page, 'a'));
  await open(page, a1r);
  const conn = await resourceFrame(page, a1r);
  await contentFrame(page, a1r);
  const at = async (path: string) => {
    await conn.evaluate((p) => { (document.querySelector('iframe.app') as HTMLIFrameElement).src = p; }, path);
    const f = conn.childFrames()[0];
    if (!f) throw new Error('no content frame');
    await f.waitForURL((u) => u.pathname === path);
    await f.waitForLoadState('load');
    await expect(f.locator('#app')).toHaveText('lem e2e testapp');
    return f.evaluate(() => ({ shim: WebSocket.name, inline: (window as unknown as { appInline?: number }).appInline ?? 0 }));
  };
  expect(await at('/csp-nonce')).toEqual({ shim: 'BitBangWebSocket', inline: 1 });
  expect(await at('/csp-self')).toEqual({ shim: 'BitBangWebSocket', inline: 0 });
  expect((await at('/xfo')).shim).toBe('BitBangWebSocket');
});

test('Origin: the app own POST and WebSocket reach it rewritten; a foreign or overridden one is refused by the engine', async ({ page }) => {
  await signIn(page);
  const a1r = await connectApp(page, await machineId(page, 'a'));
  await open(page, a1r);
  const a1 = await contentFrame(page, a1r);
  const own = await originOf(page, a1r);
  const t0 = Date.now();
  const status = await a1.evaluate(async () => {
    const post = await fetch('/post-target?origin', { method: 'POST', body: 'x' });
    await fetch('/whoami?origin-get');
    return post.status;
  });
  expect(status, `${SECURE} the engine refused the app's own POST`).toBe(200);
  const got = await seen(a1, t0);
  const post = got.find((s) => s.query === 'origin' && s.path === '/post-target');
  expect(post?.origin, `${SECURE} the engine did not rewrite the app's own Origin`).toBe('http://127.0.0.1:8080');
  expect(post?.referer ?? '', SECURE).toMatch(/^http:\/\/127\.0\.0\.1:8080\//);
  expect(got.find((s) => s.query === 'origin-get')?.origin, 'a GET carries no Origin').toBe('');
  const ws = await a1.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const s = new WebSocket(`wss://${location.host}/ws`);
        s.onopen = () => resolve('open');
        s.onclose = () => resolve('closed');
        setTimeout(() => resolve('timeout'), 10_000);
      }),
  );
  expect(ws, SECURE).toBe('open');
  // A method-override header makes a GET unsafe (ADR-0003 §6.2): it carries
  // the page's Origin and is rewritten like a POST.
  const t1 = Date.now();
  await a1.evaluate(() => fetch('/whoami?override', { headers: { 'X-HTTP-Method-Override': 'DELETE' } }));
  const ov = (await seen(a1, t1)).find((s) => s.query === 'override');
  expect(ov?.origin, SECURE).toBe('http://127.0.0.1:8080');
  void own;
});

test('O-21: a document the app isolates with a CSP sandbox is never attributed: its POST never reaches the app', async ({ page }) => {
  await signIn(page);
  const a1r = await connectApp(page, await machineId(page, 'b'));
  await open(page, a1r);
  const a1 = await contentFrame(page, a1r);
  await a1.evaluate(() => fetch('/login'));
  const t0 = Date.now();
  await a1.evaluate(() => {
    const f = document.createElement('iframe');
    f.src = '/sandboxed';
    document.body.appendChild(f);
  });
  await expect.poll(async () => (await seen(a1, t0)).filter((s) => s.path === '/sandboxed').length, { timeout: 15_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(2500);
  expect((await seen(a1, t0)).filter((s) => s.path === '/post-target' && s.query === 'sbx'), `${SECURE} the sandboxed document's POST reached the app`).toEqual([]);
});

// Program copy through the real engine and tmux (ADR-0003 §7 "Program
// copy"). tmux keeps set-clipboard off, since with it on tmux answers any
// pane's OSC 52 query from its paste buffer (what another terminal copied);
// the engine carries a program's plain OSC 52 set out of tmux itself (a
// control-mode client of that terminal's session), to that terminal's
// attachments only. So the copy reaches the frame, which writes nothing and
// the dashboard asks; a query gets no answer from anything; and once the
// user allows the machine, the copy that asked reaches the clipboard.
interface Spy {
  writes: { text: string; ok: boolean | null }[];
  copies: string[];
}
const spied = (f: Frame) => f.evaluate(() => (window as unknown as { __spy: Spy }).__spy);

test('[secure] program copy: a plain OSC 52 inside the real tmux reaches the clipboard once the machine is allowed, never before; a query is never answered', async ({ page, context, browserName }) => {
  await context.addInitScript(() => {
    const w = window as unknown as { __spy: Spy };
    w.__spy = { writes: [], copies: [] };
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      w.__spy.copies.push(data);
      set.call(this, type, data);
    };
    const clip = navigator.clipboard as Clipboard | undefined;
    if (clip === undefined) return;
    const write = clip.writeText.bind(clip);
    clip.writeText = (t: string) => {
      const rec: { text: string; ok: boolean | null } = { text: t, ok: null };
      w.__spy.writes.push(rec);
      return write(t).then(
        () => {
          rec.ok = true;
        },
        (e: unknown) => {
          rec.ok = false;
          throw e;
        },
      );
    };
  });
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: D });
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'a'));
  const f = await resourceFrame(page, t);
  const ask = page.getByTestId('copy-ask');
  // The query, raw so a reply is read as it comes; whatever came back within
  // 2 s, as base64, between the brackets.
  await typeIn(page, f, `stty raw -echo; printf '\\033]52;c;?\\007'; r=$(timeout --foreground 2 dd bs=4096 count=1 2>/dev/null | base64 | tr -d '\\n'); stty sane; echo "q[$r]-$((1+1))"\r`, /q\[[A-Za-z0-9+/=]*\]-2/);
  expect(/q\[([A-Za-z0-9+/=]*)\]-2/.exec(await f.locator('.lem-test-rows').innerText())?.[1], `${SECURE} an OSC 52 query was answered`).toBe('');
  await expect(ask, `${SECURE} a query was taken for a copy`).toBeHidden();
  // A plain set: it reaches the frame (the dashboard asks), and nothing is
  // written while the machine is not allowed.
  await typeIn(page, f, `printf '\\033]52;c;%s\\007' "$(printf %s first-copy | base64)"; echo one-$((40+2))\r`, 'one-42');
  await expect(ask, "the engine did not carry the program's copy out of tmux").toBeVisible();
  await page.waitForTimeout(500);
  expect((await spied(f)).writes, `${SECURE} a program wrote the clipboard with the machine not allowed`).toEqual([]);
  // Allowed: the copy that asked is written (or, where the browser refuses
  // a write outside a gesture, offered; the tap writes it).
  await ask.getByRole('button', { name: 'Allow for this machine' }).click();
  await expect(ask).toBeHidden();
  await expect.poll(async () => (await spied(f)).writes.find((w) => w.text === 'first-copy')?.ok ?? null).not.toBeNull();
  if ((await spied(f)).writes.find((w) => w.text === 'first-copy')?.ok !== true) {
    const offer = f.locator('.lem-copy-offer');
    await expect(offer).toBeVisible();
    await offer.getByRole('button', { name: 'Copy' }).click();
    await expect.poll(async () => (await spied(f)).copies.at(-1)).toBe('first-copy');
  }
  if (browserName === 'chromium') {
    await page.locator('header').click({ position: { x: 600, y: 5 } });
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('first-copy');
  }
});
