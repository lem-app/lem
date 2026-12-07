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

// The operator's admin dashboard (ADR-0012, docs/design/admin.md) against
// the real control plane: lem-control serves it on a Unix socket, shared
// with this container as the bundle shares it with the host's SSH user, and
// a TCP forward on 127.0.0.1 stands in for `ssh -L`. Every page loads with
// the data the earlier phases made, within its CSP and from its own origin
// only, and is screenshot at desktop and laptop widths. The [secure] tests
// are the ones a browser can make: the public listener has no admin path,
// a rebound name and another local origin are refused, the API wants the
// access token (and the token never shows anywhere), and the public
// dashboard's bundle has no admin code. The door's rules one by one are
// SECURE: tests in internal/cp/adminweb.
//
// The access token: lem-control writes a fresh one beside the socket at
// each start (admin.token, the admin-sock volume mounted read-only here);
// the operator fetches it over SSH and pastes it into the prompt.

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { test, expect, SECURE } from '../lib/fixtures.ts';
import { D } from '../lib/lem.ts';

const SOCKET = '/run/lem-admin/admin.sock';
const TOKEN_FILE = '/run/lem-admin/admin.token';
// Read when used: lem-control writes it as it starts.
const token = (): string => fs.readFileSync(TOKEN_FILE, 'utf8').trim();
const PORT = 8445;
const A = `http://127.0.0.1:${PORT}`;
const ATTACKER_PORT = 8446;
const SCREENS = path.resolve('results/admin-screens');

// What the forward saw come back: each response's status, in order.
const statuses: number[] = [];
let forward: net.Server | undefined;
let attacker: http.Server | undefined;

test.beforeAll(async () => {
  fs.mkdirSync(SCREENS, { recursive: true });
  forward = net.createServer((client) => {
    const upstream = net.connect(SOCKET);
    upstream.on('data', (b: Buffer) => {
      for (const m of b.toString('latin1').matchAll(/HTTP\/1\.[01] (\d{3}) /g)) statuses.push(Number(m[1]));
    });
    client.pipe(upstream).pipe(client);
    const end = () => { client.destroy(); upstream.destroy(); };
    client.on('error', end);
    upstream.on('error', end);
  });
  await new Promise<void>((ok) => forward?.listen(PORT, '127.0.0.1', ok));
  // Another local origin: what any other program on the operator's laptop
  // could serve to its browser while the tunnel is open.
  attacker = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>another local page</title><h2>attacker</h2>');
  });
  await new Promise<void>((ok) => attacker?.listen(ATTACKER_PORT, '127.0.0.1', ok));
});

test.afterAll(async () => {
  await new Promise<void>((ok) => (forward ? forward.close(() => ok()) : ok()));
  await new Promise<void>((ok) => (attacker ? attacker.close(() => ok()) : ok()));
});

const H = () => ({ 'Lem-Admin': token() });

async function api<T>(page: Page, p: string): Promise<T> {
  const r = await page.request.get(`${A}/admin/api/v1/${p}`, { headers: H() });
  expect(r.status(), `GET ${p}`).toBe(200);
  return (await r.json()) as T;
}

type Paged<T = { id: string }> = { items: T[]; total: number };

// Watches a page: every request stays on the admin origin, no CSP
// violation, every API answer 200.
function watch(page: Page) {
  const problems: string[] = [];
  page.on('request', (r) => {
    if (!r.url().startsWith(`${A}/`) && !r.url().startsWith('data:')) problems.push(`request to ${r.url()}`);
  });
  page.on('response', (r) => {
    if (r.url().startsWith(`${A}/admin/api/`) && r.status() !== 200) problems.push(`${r.status()} for ${r.url()}`);
  });
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) problems.push(`CSP: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  return problems;
}

async function loaded(page: Page) {
  await expect(page.locator('h1').first()).toBeVisible();
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 15_000 });
}

// Usable: nothing wider than the window but tables, which scroll.
async function noSideways(page: Page, what: string, width: number) {
  const overflow = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const wide = [...document.querySelectorAll('body *')]
      .filter((e) => e.getBoundingClientRect().right > w + 1)
      .filter((e) => ![...e.children].some((c) => c.getBoundingClientRect().right > w + 1))
      .slice(0, 5)
      .map((e) => `${e.tagName.toLowerCase()}.${e.className}: ${Math.round(e.getBoundingClientRect().right)}`);
    return { by: document.documentElement.scrollWidth - w, wide };
  });
  expect(overflow.by, `${what} at ${width}px scrolls sideways: ${overflow.wide.join(' | ')}`).toBeLessThanOrEqual(1);
}

function expectCsp(csp: string, url: string) {
  expect(csp, `${SECURE} ${url}: CSP`).toContain("frame-ancestors 'none'");
  expect(csp, `${SECURE} ${url}: CSP`).toContain("script-src 'self'");
}

const PROMPT = 'Paste the access token';

// Pastes a token into the prompt and opens.
async function paste(page: Page, t: string) {
  await page.getByLabel('Access token').fill(t);
  await page.getByRole('button', { name: 'Open' }).click();
}

test('every admin page loads, within its CSP, and is screenshot at desktop and laptop width', async ({ page }) => {
  const users = await api<Paged>(page, 'users?limit=5');
  const machines = await api<Paged<{ id: string; name: string; owner_email: string }>>(page, 'machines?limit=5');
  expect(users.items.length, 'the earlier phases made users').toBeGreaterThan(0);
  expect(machines.items.length, 'the earlier phases enrolled machines').toBeGreaterThan(0);
  const pages: [string, string][] = [
    ['overview', '/admin/'],
    ['users', '/admin/users'],
    ['user', `/admin/users/${encodeURIComponent(users.items[0]!.id)}`],
    ['machines', '/admin/machines'],
    ['machine', `/admin/machines/${encodeURIComponent(machines.items[0]!.id)}`],
    ['enrollments', '/admin/enrollments'],
    ['signups', '/admin/signups'],
    ['reports', '/admin/reports'],
    ['relay', '/admin/relay'],
    ['audit', '/admin/audit'],
    ['system', '/admin/system'],
  ];
  const widths = [[1440, 900, 'desktop'], [1280, 800, 'laptop']] as const;

  // The prompt first: nothing is held in this tab yet.
  for (const [width, height, tag] of widths) {
    await page.setViewportSize({ width, height });
    const r = await page.goto(`${A}/admin/`);
    expect(r?.status(), '/admin/').toBe(200);
    expectCsp(r?.headers()['content-security-policy'] ?? '', '/admin/ (the prompt)');
    await expect(page.getByRole('heading', { name: PROMPT })).toBeVisible();
    await noSideways(page, 'the token prompt', width);
    await page.screenshot({ path: path.join(SCREENS, `${tag}-token.png`), fullPage: true });
  }
  // A wrong token: the prompt stays, and says so.
  await page.setViewportSize({ width: 1440, height: 900 });
  await paste(page, 'not-the-token-not-the-token-not-the-token-0');
  await expect(page.getByText('That token was not accepted.', { exact: false })).toBeVisible();
  await expect(page.getByRole('heading', { name: PROMPT })).toBeVisible();
  await page.screenshot({ path: path.join(SCREENS, 'desktop-token-wrong.png'), fullPage: true });
  // The real one, fetched as the operator would: the overview opens.
  await paste(page, `${token()}\n`);
  await expect(page.getByRole('heading', { name: PROMPT })).toHaveCount(0);
  await loaded(page);

  const problems = watch(page);
  for (const [width, height, tag] of widths) {
    await page.setViewportSize({ width, height });
    for (const [name, url] of pages) {
      const r = await page.goto(`${A}${url}`);
      expect(r?.status(), url).toBe(200);
      expectCsp(r?.headers()['content-security-policy'] ?? '', url);
      await loaded(page);
      await expect(page.getByRole('heading', { name: PROMPT }), `${url}: the token held in the tab`).toHaveCount(0);
      await noSideways(page, url, width);
      await page.screenshot({ path: path.join(SCREENS, `${tag}-${name}.png`), fullPage: true });
    }
  }
  expect(problems, 'requests elsewhere, CSP violations or failed API calls').toEqual([]);

  // The email reveal: one entry, its email only after asking (bound
  // entries already show their user's email beside the user id).
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${A}/admin/signups`);
  await loaded(page);
  const show = page.getByRole('button', { name: /show email/i }).first();
  if (await show.count()) {
    const before = await page.getByText(/@lem\.test/).count();
    await show.click();
    await expect.poll(() => page.getByText(/@lem\.test/).count()).toBeGreaterThan(before);
    await page.screenshot({ path: path.join(SCREENS, 'desktop-signups-email-shown.png'), fullPage: true });
  }
  // The Users list shows each user's email (the operator's decision of
  // 2026-12-06); a search by email narrows it, and the address is never in
  // the page's URL.
  await page.goto(`${A}/admin/users`);
  await loaded(page);
  await expect(page.locator('table tbody').getByText('alice@lem.test').first()).toBeVisible();
  const email = page.getByLabel('Search by email');
  await email.fill('alice@lem.test');
  await expect(page.locator('table tbody tr').first()).toContainText('alice@lem.test');
  await expect(page.locator('table tbody tr').filter({ hasNotText: 'alice@lem.test' })).toHaveCount(0);
  expect(page.url(), `${SECURE} an email searched for is in the URL`).not.toContain('alice');
  expect(page.url()).not.toContain('%40');
  await page.screenshot({ path: path.join(SCREENS, 'desktop-users-email-search.png'), fullPage: true });

  // The Machines list shows each machine's name and its owner's email
  // (the operator's decision of 2026-12-06); its search matches a part of
  // either, and never goes in the page's URL.
  const m0 = machines.items[0]!;
  expect(m0.owner_email, 'the first machine has an owner with an email').toContain('@');
  await page.goto(`${A}/admin/machines`);
  await loaded(page);
  await expect(page.locator('table tbody').getByText(m0.owner_email).first()).toBeVisible();
  if (m0.name !== '') await expect(page.locator('table tbody').getByText(m0.name).first()).toBeVisible();
  const search = page.getByLabel('Search by name or owner email');
  // The list's request with this search, as the page sends it after its
  // debounce.
  const searched = (q: string) =>
    page.waitForResponse((r) => {
      const u = new URL(r.url());
      return u.pathname === '/admin/api/v1/machines' && u.searchParams.get('search') === q;
    });
  // A search that matches nothing empties the list: the search ran, and the
  // checks below cannot pass on the unfiltered list.
  const none = `no-such-machine-${Date.now()}`;
  let done = searched(none);
  await search.fill(none);
  expect((await done).status(), 'the search that matches nothing').toBe(200);
  await expect(page.locator('table tbody').getByText(m0.owner_email)).toHaveCount(0);
  const q = m0.owner_email.toUpperCase();
  done = searched(q);
  await search.fill(q);
  const found = (await (await done).json()) as Paged<{ id: string; owner_email: string }>;
  expect(found.items.length, 'the search by the owner email finds their machines').toBeGreaterThan(0);
  expect(found.items.filter((m) => m.owner_email !== m0.owner_email)).toEqual([]);
  await expect(page.locator('table tbody tr').first()).toContainText(m0.owner_email);
  await expect(page.locator('table tbody tr')).toHaveCount(found.items.length);
  await expect(page.locator('table tbody tr').filter({ hasNotText: m0.owner_email })).toHaveCount(0);
  expect(page.url(), `${SECURE} an email searched for is in the URL`).not.toContain(m0.owner_email.split('@')[0]!);
  expect(page.url()).not.toContain('%40');
  await page.screenshot({ path: path.join(SCREENS, 'desktop-machines-search.png'), fullPage: true });
});

test('the public listener serves no admin path', async ({ page }) => {
  for (const p of ['/admin', '/admin/', '/admin/users', '/admin/api/v1/overview', '/admin/api/v1/users']) {
    const r = await page.request.get(`${D}${p}`, { headers: H(), maxRedirects: 0 });
    expect(r.status(), `${SECURE} ${D}${p} answered`).toBe(404);
    expect(await r.text(), `${SECURE} ${D}${p} carries admin content`).not.toMatch(/Lem admin|"items"|now_ms/);
  }
  const nav = await page.goto(`${D}/admin/users`);
  expect(nav?.status(), `${SECURE} a browser navigating to ${D}/admin/users`).toBe(404);
});

test('the public dashboard bundle carries no admin code', async ({ page }) => {
  // Every script the entry page loads, and every chunk they import.
  const scripts = async (origin: string, entry: string) => {
    const page0 = `${origin}${entry}`;
    const html = await (await page.request.get(page0)).text();
    const queue = [...html.matchAll(/(?:src|href)="([^"]+\.js)"/g)].map((m) => new URL(m[1]!, page0).href);
    expect(queue.length, `${page0} has scripts`).toBeGreaterThan(0);
    const seen = new Set<string>();
    let all = '';
    while (queue.length > 0 && seen.size < 200) {
      const u = queue.shift()!;
      if (seen.has(u)) continue;
      seen.add(u);
      const js = await (await page.request.get(u)).text();
      all += js;
      for (const m of js.matchAll(/["'`]((?:\.{1,2}\/|\/)[\w./-]*?[\w-]+\.js)["'`]/g)) {
        const next = new URL(m[1]!, u);
        if (next.origin === origin) queue.push(next.href);
      }
    }
    return all;
  };
  const admin = await scripts(A, '/admin/');
  expect(admin, 'the admin bundle has its marker (the check below is not vacuous)').toContain('Lem-Admin');
  const pub = await scripts(D, '/');
  for (const marker of ['Lem-Admin', '/admin/api', 'admin.viewed']) {
    expect(pub.includes(marker), `${SECURE} the public bundle carries ${marker}`).toBe(false);
  }
});

test('a rebound name and another local origin are refused', async ({ page }) => {
  // DNS rebinding: a name the attacker controls, answered with 127.0.0.1.
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP rebind.test 127.0.0.1'] });
  try {
    const p = await browser.newPage();
    const nav = await p.goto(`http://rebind.test:${PORT}/admin/`);
    expect(nav?.status(), `${SECURE} the admin page under a rebound name`).toBe(421);
    // Even with the right token.
    const got = await p.evaluate(async (t) => {
      const r = await fetch('/admin/api/v1/users', { headers: { 'Lem-Admin': t } });
      return { status: r.status, body: await r.text() };
    }, token());
    expect(got.status, `${SECURE} the API under a rebound name`).toBe(421);
    expect(got.body, `${SECURE} data under a rebound name`).not.toContain('"items"');
  } finally {
    await browser.close();
  }

  // Another origin on the same machine (a local dev server, say), and the
  // public dashboard's own origin: neither reads nor frames the admin.
  for (const origin of [`http://127.0.0.1:${ATTACKER_PORT}`, `http://localhost:${ATTACKER_PORT}`]) {
    await page.goto(`${origin}/`);
    statuses.length = 0;
    const out = await page.evaluate(async (a) => {
      const res: string[] = [];
      try {
        const r = await fetch(`${a}/admin/api/v1/users`, { headers: { 'Lem-Admin': '1' } });
        res.push(`cors:${r.status}:${await r.text()}`);
      } catch {
        res.push('cors:blocked');
      }
      try {
        const r = await fetch(`${a}/admin/api/v1/users`, { mode: 'no-cors', credentials: 'include' });
        res.push(`no-cors:${r.type}`);
      } catch {
        res.push('no-cors:blocked');
      }
      await new Promise<void>((ok) => {
        const f = document.createElement('iframe');
        f.src = `${a}/admin/`;
        f.onload = () => ok();
        f.onerror = () => ok();
        document.body.append(f);
        setTimeout(ok, 5000);
      });
      return res;
    }, A);
    expect(out[0], `${SECURE} ${origin} read the admin API`).toBe('cors:blocked');
    // Opaque, or refused outright (the door's 403 carries
    // Cross-Origin-Resource-Policy: same-origin): never readable.
    expect(['no-cors:opaque', 'no-cors:blocked'], `${SECURE} ${origin}: a no-cors read is readable`).toContain(out[1]);
    const framed = page.frames().find((f) => f.url().startsWith(A));
    if (framed) {
      expect(await framed.locator('h1').count().catch(() => 0), `${SECURE} ${origin} framed the admin`).toBe(0);
    }
    // What the socket answered them: refusals only, never data.
    expect(statuses.length, `the requests from ${origin} reached the door`).toBeGreaterThan(0);
    expect(statuses.filter((s) => s === 200), `${SECURE} the door served ${origin}: ${statuses.join(',')}`).toEqual([]);
  }
});

test('the API wants the access token, and the token shows nowhere', async ({ page }) => {
  const t = token();
  expect(t, 'lem-control wrote a base64url token').toMatch(/^[A-Za-z0-9_-]{43}$/);
  // Without it, with the old fixed value, or with a wrong one: 401, no data.
  const wrong = `${t.slice(0, -1)}${t.endsWith('A') ? 'B' : 'A'}`;
  for (const p of ['service', 'overview', 'users', 'system']) {
    for (const [label, headers] of [
      ['no header', {}],
      ['Lem-Admin: 1', { 'Lem-Admin': '1' }],
      ['a wrong token', { 'Lem-Admin': wrong }],
    ] as const) {
      const r = await page.request.get(`${A}/admin/api/v1/${p}`, { headers });
      expect(r.status(), `${SECURE} ${p} with ${label}`).toBe(401);
      const body = await r.text();
      expect(body, `${SECURE} ${p} with ${label}: data`).not.toMatch(/"items"|now_ms|public_origin/);
    }
  }

  // Through the browser: every response from the admin origin, and every
  // page's HTML, title and address, carry no token.
  const bodies: Promise<{ url: string; text: string }>[] = [];
  page.on('response', (r) => {
    if (r.url().startsWith(`${A}/`) && r.request().method() === 'GET')
      bodies.push(r.text().then((text) => ({ url: r.url(), text }), () => ({ url: r.url(), text: '' })));
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${A}/admin/`);
  await expect(page.getByRole('heading', { name: 'Paste the access token' })).toBeVisible();
  await page.getByLabel('Access token').fill(t);
  expect(await page.content(), `${SECURE} the typed token is in the prompt's HTML`).not.toContain(t);
  await page.getByRole('button', { name: 'Open' }).click();
  await expect(page.getByRole('heading', { name: 'Paste the access token' })).toHaveCount(0);
  const users = await api<Paged>(page, 'users?limit=1');
  const machines = await api<Paged>(page, 'machines?limit=1');
  const urls = [
    '/admin/',
    '/admin/users',
    '/admin/machines',
    '/admin/enrollments',
    '/admin/signups',
    '/admin/reports',
    '/admin/relay',
    '/admin/audit',
    '/admin/system',
  ];
  const [u0] = users.items;
  const [m0] = machines.items;
  if (u0) urls.push(`/admin/users/${encodeURIComponent(u0.id)}`);
  if (m0) urls.push(`/admin/machines/${encodeURIComponent(m0.id)}`);
  for (const url of urls) {
    await page.goto(`${A}${url}`);
    await loaded(page);
    expect(await page.content(), `${SECURE} ${url}: the token in the page's HTML`).not.toContain(t);
    expect(await page.title(), `${SECURE} ${url}: the token in the title`).not.toContain(t);
    expect(page.url(), `${SECURE} ${url}: the token in the address`).not.toContain(t);
  }
  const seen = await Promise.all(bodies);
  expect(seen.filter((b) => b.url.includes('/admin/api/')).length, 'API answers were read').toBeGreaterThan(0);
  for (const b of seen) expect(b.text.includes(t), `${SECURE} the token in the answer to ${b.url}`).toBe(false);
  // Forget token: the prompt is back, nothing held.
  await page.getByRole('button', { name: 'Forget token' }).click();
  await expect(page.getByRole('heading', { name: 'Paste the access token' })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('lem-admin-token'))).toBeNull();
});
