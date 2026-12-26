// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Evaluating in the content frame is acting as the app's own script.

import type { Frame, Page } from '@playwright/test';
import { test, expect } from '../lib/fixtures.ts';
import {
  D, OWN_TABS, SUFFIX, admissions, connectApp, contentFrame, createTerminal, listAsks, machineId, open, originOf, plant, probe, reconnect, resourceFrame, seen,
  signIn, storageOf, expectProbeSees, typeIn, type Res,
  pressChrome,
} from '../lib/lem.ts';

const hasCanary = (s: { local: string[]; idb: string[]; caches: string[] }, tag: string) =>
  [...s.local, ...s.idb, ...s.caches].some((k) => k === `canary-${tag}`);

type World = { a1: Res; a2: Res; a3: Res; t: Res };
let made: World | undefined;

// Shared per worker: four new resources per test would spend past the user's
// TURN mint limit. Each test's context has its own storage, so nothing carries over.
async function world(page: Page): Promise<World> {
  if (made !== undefined) return made;
  const ma = await machineId(page, 'a');
  const mb = await machineId(page, 'b');
  made = { a1: await connectApp(page, ma), a2: await connectApp(page, ma), a3: await connectApp(page, mb), t: await createTerminal(page, ma) };
  return made;
}

const FORGED = 'Zm9yZ2VkZm9yZ2VkZm9yZ2VkZm9yZ2VkZm9yZ2VkZmA';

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

test('an app reaches neither the dashboard, another app, another machine nor a terminal', async ({ page, context }) => {
  await signIn(page);
  const w = await world(page);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  await plant(a1, 'o3');
  expect(await a1.evaluate(() => { try { return String(window.top?.document.title); } catch (e) { return (e as Error).name; } })).toBe('SecurityError');
  await expectProbeSees(await probe(context, page, w.a1), 'o3');
  for (const r of [w.a2, w.a3, w.t]) {
    expect(hasCanary(await storageOf(await probe(context, page, r)), 'o3'), `${r.id} sees A1's canary`).toBe(false);
  }
  expect(await page.evaluate(() => Object.keys(localStorage).join(','))).not.toContain('canary');
});

test('app script cannot poison routing so that apps share an origin; each app has its own', async ({ page }) => {
  await signIn(page);
  const w = await world(page);
  const origins = await Promise.all([w.a1, w.a2, w.a3, w.t].map((r) => originOf(page, r)));
  expect(new Set(origins).size).toBe(4);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  await a1.evaluate(() => {
    for (const m of [{ type: 'bb-navigate', url: '/x', target: 'app.local:8081' }, { type: 'bb-open', url: 'https://evil.test' }]) parent.postMessage(m, '*');
  });
  await open(page, w.a2);
  await contentFrame(page, w.a2);
  expect(page.frames().map((f) => new URL(f.url())).filter((u) => u.pathname !== '/__bb/machine').map((u) => u.origin).filter((o) => o.endsWith(`.${SUFFIX}`)).every((o) => origins.includes(o))).toBe(true);
});

test('dashboard messages forged by app content or another app change nothing', async ({ page }) => {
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
  expect(forged(), 'a permit was requested for a forged fp').toBe(0);
});

test('neither another app nor a foreign popup opens a stream through the connection frame', async ({ page, context }) => {
  await signIn(page);
  const w = await world(page);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  // The attacker is on the other machine, so anything reaching machine a's
  // test app came through A1's connection.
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
  expect((await seen(a1, t0)).filter((s) => s.path === '/evil-ws'), 'a stream opened through A1 from outside').toEqual([]);
});

test('whatever app script asks, the host admits only http/websocket for this app', async ({ page: maker, browser }) => {
  await signIn(maker);
  const w = await world(maker);
  await maker.close();
  // A browser with no pane of the terminal, which would carry the list of sessions itself.
  const page = await (await browser.newContext()).newPage();
  const began = Date.now();
  const permits: { resource: string; cid: string; at: number }[] = [];
  page.on('response', async (r) => {
    if (r.request().method() !== 'POST' || r.url() !== `${D}/v1/connections` || !r.ok()) return;
    const { resource } = r.request().postDataJSON() as { resource: string };
    permits.push({ resource, cid: ((await r.json()) as { cid: string }).cid, at: r.request().timing().startTime });
  });
  await signIn(page);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  // The page's own connection for the machine's sessions is there for the app to try.
  const ma = await machineId(page, 'a');
  await expect
    .poll(
      async () => {
        const ofList = await listAsks(page, ma);
        const own = permits.filter((c) => ofList(c.at)).map((c) => c.cid);
        return admissions('a', began).some((l) => own.includes(l.cid));
      },
      { timeout: 60_000, message: 'the list of sessions has its connection' },
    )
    .toBe(true);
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
  const cids = permits.filter((c) => c.resource === w.a1.id).map((c) => c.cid);
  const all = admissions('a', t0);
  const adm = all.filter((l) => cids.includes(l.cid));
  // The page's own connection for the machine's sessions opens its one stream, whatever the app asks.
  const beside = all.filter((l) => !cids.includes(l.cid) && l.outcome === 'admitted');
  expect(beside.filter((l) => l.action !== 'terminal.attach'), 'a stream through another connection of the page').toEqual([]);
  const ever = admissions('a', began).filter((l) => l.outcome === 'admitted');
  for (const { cid } of beside) expect(ever.filter((l) => l.cid === cid), 'one stream a connection').toHaveLength(1);
  expect(adm.length, 'precondition: SYNs were admitted').toBeGreaterThan(0);
  for (const l of adm.filter((x) => x.outcome === 'admitted')) {
    expect([l.action, l.resource]).toEqual(['app.open', w.a1.id]);
  }
  await page.context().close();
});

test('an app URL opened top-level is never the app: its own tab asks first, or the refusal page where own tabs are off', async ({ page, context }) => {
  await signIn(page);
  const w = await world(page);
  await open(page, w.a1);
  const a1 = await contentFrame(page, w.a1);
  const o1 = await originOf(page, w.a1);
  const t0 = Date.now();
  const refused = async (p: Page) => {
    if (!OWN_TABS) return expect(p.locator('body')).toContainText('only works inside the Lem dashboard');
    // The question is on the dashboard's page. Playwright's WebKit throws when the page changes
    // process under a locator, so the address is waited for first.
    await p.waitForURL(`${D}/tab/**`, { timeout: 45_000 });
    return expect(p.getByTestId('own-tab-confirm')).toBeVisible({ timeout: 30_000 });
  };
  const top = await context.newPage();
  // The page goes on by itself, which may end the wait of the navigation that opened it.
  await top.goto(`${o1}/whoami?o8-direct`, { waitUntil: 'commit' }).catch(() => undefined);
  await refused(top);
  await open(page, w.a2);
  const a2 = await contentFrame(page, w.a2);
  const popup = context.waitForEvent('page');
  await a2.evaluate((u) => {
    const i = document.createElement('iframe');
    document.body.appendChild(i);
    i.contentWindow?.open(u);
  }, `${o1}/whoami?o8-popup`);
  const p = await popup;
  if (OWN_TABS) {
    // Playwright's WebKit loses count of a popup's processes as the tab goes on to the dashboard, and
    // fails the test for it: seen as far as the tab, and closed there.
    await p.waitForURL(new RegExp(`^${o1.replace('https://a', 'https://t').replaceAll('.', '\\.')}/`), { timeout: 45_000, waitUntil: 'commit' });
    await p.close();
  } else await refused(p);
  await page.waitForTimeout(1000);
  expect((await seen(a1, t0)).filter((s) => s.query.startsWith('o8')), 'the app served a top-level load').toEqual([]);
});

test('an unattributed frame of A1 is GET only, cookieless, with no Origin', async ({ page }) => {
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
  expect(get?.cookie, 'cookies on an unattributed GET').toBe('');
  expect(get?.origin, 'an unattributed request carried an Origin').toBe('');
  expect(got.filter((s) => s.query.startsWith('o9-post')), 'an unattributed POST reached the app').toEqual([]);
});

test('A2 cannot frame A1 start, A1 content, A1 clear or a terminal', async ({ page, context }) => {
  await signIn(page);
  const w = await world(page);
  await open(page, w.a1);
  await plant(await contentFrame(page, w.a1), 'framed');
  await open(page, w.a2);
  const a2 = await contentFrame(page, w.a2);
  const o1 = await originOf(page, w.a1);
  const ot = await originOf(page, w.t);
  const targets = [`${o1}/__bb/start`, `${o1}/landed?framed`, `${o1}/__bb/clear`, `${ot}/__bb/term`];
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
    expect(rendered, `${t} rendered under A2`).toBe(false);
  }
  expect((await storageOf(await probe(context, page, w.a1))).local).toContain('canary-framed');
});

test('the content frame stays on its origin; an external redirect becomes the new-tab page', async ({ page }) => {
  await signIn(page);
  const a1r = await connectApp(page, await machineId(page, 'a'));
  await open(page, a1r);
  const conn = await resourceFrame(page, a1r);
  const a1 = await contentFrame(page, a1r);
  const evil: string[] = [];
  page.on('request', (r) => { if (r.url().startsWith('https://evil.test/landing')) evil.push(r.url()); });
  await a1.evaluate(() => { location.href = 'https://evil.test/landing?external-nav'; });
  await page.waitForTimeout(1500);
  expect(evil, 'the content frame left A1').toEqual([]);
  await conn.evaluate(() => { (document.querySelector('iframe.app') as HTMLIFrameElement).src = '/redirect-external'; });
  const content = conn.childFrames()[0];
  if (!content) throw new Error('no content frame');
  await expect(content.getByRole('link', { name: /Open https:\/\/evil\.test in a new tab/ })).toBeVisible();
  await conn.evaluate(() => { (document.querySelector('iframe.app') as HTMLIFrameElement).src = '/redirect-upstream'; });
  await expect(content.locator('#title')).toHaveText('Landed');
});

test("only Lem's worker, at /, whatever the app registers or caches", async ({ page }) => {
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
  expect(results.evil).toMatch(/^refused/);
  expect(results.runtime).toMatch(/^refused/);
  expect(results.query).toMatch(/^refused/);
  await page.waitForTimeout(3000);
  const scopes = await a1.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope));
  expect(scopes, `(scoped: ${results.scoped})`).toEqual([`${await originOf(page, a1r)}/`]);
  await page.reload();
  await open(page, a1r);
  await contentFrame(page, a1r);
  expect(await (await resourceFrame(page, a1r)).evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
});

test('reload: the dashboard reloaded, the app reopens through its registered worker', async ({ page }) => {
  await signIn(page);
  const a1r = await connectApp(page, await machineId(page, 'b'));
  await open(page, a1r);
  await contentFrame(page, a1r);
  await page.reload();
  await open(page, a1r);
  await contentFrame(page, a1r);
  expect(await (await resourceFrame(page, a1r)).evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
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
  expect(status, "the engine refused the app's own POST").toBe(200);
  const got = await seen(a1, t0);
  const post = got.find((s) => s.query === 'origin' && s.path === '/post-target');
  expect(post?.origin, "the engine did not rewrite the app's own Origin").toBe('http://127.0.0.1:8080');
  expect(post?.referer ?? '').toMatch(/^http:\/\/127\.0\.0\.1:8080\//);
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
  expect(ws).toBe('open');
  // A method-override header makes a GET unsafe: it carries the Origin.
  const t1 = Date.now();
  await a1.evaluate(() => fetch('/whoami?override', { headers: { 'X-HTTP-Method-Override': 'DELETE' } }));
  const ov = (await seen(a1, t1)).find((s) => s.query === 'override');
  expect(ov?.origin).toBe('http://127.0.0.1:8080');
  void own;
});

test('a document the app isolates with a CSP sandbox is never attributed: its POST never reaches the app', async ({ page }) => {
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
  expect((await seen(a1, t0)).filter((s) => s.path === '/post-target' && s.query === 'sbx'), "the sandboxed document's POST reached the app").toEqual([]);
});

// tmux keeps set-clipboard off: with it on, tmux answers any pane's OSC 52
// query from its paste buffer, which may hold another terminal's copy.
interface Spy {
  writes: { text: string; ok: boolean | null }[];
  copies: string[];
}
const spied = (f: Frame) => f.evaluate(() => (window as unknown as { __spy: Spy }).__spy);

test('program copy: a plain OSC 52 inside the real tmux reaches the clipboard once the machine is allowed, never before; a query is never answered', async ({ page, context, browserName }) => {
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
  // Raw mode so a reply is read as it comes; any reply within 2 s lands between the brackets.
  await typeIn(page, f, `stty raw -echo; printf '\\033]52;c;?\\007'; r=$(timeout --foreground 2 dd bs=4096 count=1 2>/dev/null | base64 | tr -d '\\n'); stty sane; echo "q[$r]-$((1+1))"\r`, /q\[[A-Za-z0-9+/=]*\]-2/);
  expect(/q\[([A-Za-z0-9+/=]*)\]-2/.exec(await f.locator('.lem-test-rows').innerText())?.[1], 'an OSC 52 query was answered').toBe('');
  await expect(ask, 'a query was taken for a copy').toBeHidden();
  await typeIn(page, f, `printf '\\033]52;c;%s\\007' "$(printf %s first-copy | base64)"; echo one-$((40+2))\r`, 'one-42');
  await expect(ask, "the engine did not carry the program's copy out of tmux").toBeVisible();
  await page.waitForTimeout(500);
  expect((await spied(f)).writes, 'a program wrote the clipboard with the machine not allowed').toEqual([]);
  // A browser that refuses a write outside a gesture gets an offer to tap instead.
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
    await pressChrome(page);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('first-copy');
  }
});
