// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, it, vi } from 'vitest';

const VALUE = 'Yh_HzmiSUJvsG4vDxYezviHx0BFezhWNS7096yLwWdY';

const metas: [string, string][] = [
  ['lem-origin-suffix', 'u.lem.test'],
  ['lem-build', '0123456789ab'],
  ['lem-providers', '[{"slug":"fake","name":"Fake"}]'],
];
for (const [name, content] of metas) {
  const m = document.createElement('meta');
  m.name = name;
  m.content = content;
  document.head.append(m);
}
const root = document.createElement('div');
root.id = 'root';
document.body.append(root);
history.replaceState(null, '', `/add#k=${VALUE}`);
const seen: { url: string; address: string; body: string; headers: string }[] = [];
vi.stubGlobal(
  'fetch',
  vi.fn(async (url: string, init?: RequestInit) => {
    seen.push({
      url: String(url),
      address: location.href,
      body: String(init?.body ?? ''),
      headers: JSON.stringify(init?.headers ?? {}),
    });
    return new Response(
      JSON.stringify({ type: 'about:blank', title: 'Sign in', status: 401, code: 'unauthenticated' }),
      { status: 401, headers: { 'content-type': 'application/problem+json' } },
    );
  }),
);
// Here and not in the test: this loads the whole dashboard, seconds of work that say nothing about
// it and would count against the test's limit. After the lines above, so that a request made while
// the modules load is seen too.
await import('./main');

it('the page sends nothing while a machine’s secret is in the address, and none of its requests carries it', async () => {
  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0), { timeout: 5000 });
  expect(location.pathname + location.hash).toBe('/add');
  expect(sessionStorage.getItem('lem.add')).toBe(VALUE);
  for (const r of seen) {
    expect(r.address).not.toContain(VALUE);
    expect(r.address).not.toContain('#');
    expect(r.url + r.body + r.headers).not.toContain(VALUE);
  }
  // The sign-in returns to the page, never to the secret.
  await vi.waitFor(() => expect(document.querySelector('a[href*="/auth/login"]')).not.toBeNull());
  for (const a of document.querySelectorAll('a')) expect(a.href).not.toContain(VALUE);
  expect(document.querySelector('a[href*="/auth/login"]')?.getAttribute('href')).toContain(
    'return_to=%2Fadd',
  );
});
