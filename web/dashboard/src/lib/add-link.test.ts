// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addLink, captureAddLink, forgetAddLink } from './add-link';

const VALUE = 'Yh_HzmiSUJvsG4vDxYezviHx0BFezhWNS7096yLwWdY';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('a machine’s link', () => {
  it('its secret moves from the fragment to this tab, and the address keeps only /add', () => {
    const replaceState = vi.fn();
    const store = new Map<string, string>();
    const kept = captureAddLink(
      { pathname: '/add', hash: `#k=${VALUE}` },
      { replaceState },
      {
        setItem: (k, v) => store.set(k, v),
      },
    );
    expect(kept).toBe(true);
    expect([...store.values()]).toEqual([VALUE]);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/add');
  });

  it('a fragment that is no secret is dropped from the address all the same, and kept nowhere', () => {
    const replaceState = vi.fn();
    const setItem = vi.fn();
    expect(captureAddLink({ pathname: '/add', hash: '#k=short' }, { replaceState }, { setItem })).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
    expect(replaceState).toHaveBeenCalledWith(null, '', '/add');
  });

  it('another page’s fragment is left alone', () => {
    const replaceState = vi.fn();
    const setItem = vi.fn();
    captureAddLink({ pathname: '/machines', hash: `#k=${VALUE}` }, { replaceState }, { setItem });
    expect(setItem).not.toHaveBeenCalled();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('read back as rid and secret, until forgotten', () => {
    sessionStorage.setItem('lem.add', VALUE);
    const l = addLink(sessionStorage);
    expect(l?.rid).toHaveLength(16);
    expect(l?.secret).toHaveLength(16);
    forgetAddLink(sessionStorage);
    expect(addLink(sessionStorage)).toBeNull();
  });

  it('the page sends nothing while the secret is in the address, and none of its requests carries it', async () => {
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
    await import('../main');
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
});
