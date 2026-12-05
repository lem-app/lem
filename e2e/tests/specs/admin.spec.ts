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
// a rebound name and another local origin are refused, and the public
// dashboard's bundle has no admin code. The door's rules one by one are
// SECURE: tests in internal/cp/adminweb.

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { test, expect, SECURE } from '../lib/fixtures.ts';
import { D } from '../lib/lem.ts';

const SOCKET = '/run/lem-admin/admin.sock';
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

const H = { 'Lem-Admin': '1' };

async function api<T>(page: Page, p: string): Promise<T> {
  const r = await page.request.get(`${A}/admin/api/v1/${p}`, { headers: H });
  expect(r.status(), `GET ${p}`).toBe(200);
  return (await r.json()) as T;
}

type Paged = { items: { id: string }[]; total: number };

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

test('every admin page loads, within its CSP, and is screenshot at desktop and laptop width', async ({ page }) => {
  const users = await api<Paged>(page, 'users?limit=5');
  const machines = await api<Paged>(page, 'machines?limit=5');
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
  const problems = watch(page);
  for (const [width, height, tag] of [[1440, 900, 'desktop'], [1280, 800, 'laptop']] as const) {
    await page.setViewportSize({ width, height });
    for (const [name, url] of pages) {
      const r = await page.goto(`${A}${url}`);
      expect(r?.status(), url).toBe(200);
      const csp = r?.headers()['content-security-policy'] ?? '';
      expect(csp, `${SECURE} ${url}: CSP`).toContain("frame-ancestors 'none'");
      expect(csp, `${SECURE} ${url}: CSP`).toContain("script-src 'self'");
      await loaded(page);
      // Usable: nothing wider than the window but tables, which scroll.
      const overflow = await page.evaluate(() => {
        const w = document.documentElement.clientWidth;
        const wide = [...document.querySelectorAll('body *')]
          .filter((e) => e.getBoundingClientRect().right > w + 1)
          .filter((e) => ![...e.children].some((c) => c.getBoundingClientRect().right > w + 1))
          .slice(0, 5)
          .map((e) => `${e.tagName.toLowerCase()}.${e.className}: ${Math.round(e.getBoundingClientRect().right)}`);
        return { by: document.documentElement.scrollWidth - w, wide };
      });
      expect(overflow.by, `${url} at ${width}px scrolls sideways: ${overflow.wide.join(' | ')}`).toBeLessThanOrEqual(1);
      await page.screenshot({ path: path.join(SCREENS, `${tag}-${name}.png`), fullPage: true });
    }
  }
  expect(problems, 'requests elsewhere, CSP violations or failed API calls').toEqual([]);

  // The email reveal: one entry, its email only after asking.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${A}/admin/signups`);
  await loaded(page);
  const show = page.getByRole('button', { name: /show email/i }).first();
  if (await show.count()) {
    await show.click();
    await expect(page.getByText(/@lem\.test/).first()).toBeVisible();
    await page.screenshot({ path: path.join(SCREENS, 'desktop-signups-email-shown.png'), fullPage: true });
  }
  // A user found by email: the address is never in the page's URL.
  await page.goto(`${A}/admin/users`);
  await loaded(page);
  const email = page.getByLabel(/email/i).first();
  if (await email.count()) {
    await email.fill('alice@lem.test');
    await email.press('Enter');
    await expect(page.locator('table tbody tr').first()).toBeVisible();
    expect(page.url(), `${SECURE} an email searched for is in the URL`).not.toContain('alice');
    expect(page.url()).not.toContain('%40');
  }
});

test('the public listener serves no admin path', async ({ page }) => {
  for (const p of ['/admin', '/admin/', '/admin/users', '/admin/api/v1/overview', '/admin/api/v1/users']) {
    const r = await page.request.get(`${D}${p}`, { headers: H, maxRedirects: 0 });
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
    const got = await p.evaluate(async () => {
      const r = await fetch('/admin/api/v1/users', { headers: { 'Lem-Admin': '1' } });
      return { status: r.status, body: await r.text() };
    });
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
