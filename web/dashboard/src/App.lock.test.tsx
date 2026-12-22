// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from './App';
import type { DashboardConfig } from './lib/config';
import { LockKeeper } from './lock/core';
import { FakeIdb } from './test-idb';
import { machine } from '@/test-utils';

const CFG: DashboardConfig = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: '.apps.lem.test',
  originPort: '',
  build: 'test',
  providers: [{ slug: 'google', name: 'Google' }],
  installCommand: null,
  site: null,
  staging: false,
};

const ME = {
  user: { id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1', issuer: 'https://id.example', name: 'Ada' },
  tenant: { id: 't_01JDX5Q0Z8K3M4N5P6R7S8T9U1', name: 'Ada' },
  step_up_fresh: true,
  cp_origin: CFG.cpOrigin,
};

class FakeSocket extends EventTarget {
  readyState = 0;
  send() {}
  close() {}
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, '', '/');
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Staging or not has no part in it: only what the control plane answers.
it.each([
  ['with lock in it', { lock: true }, true, 'AA'],
  ['without', {}, false, undefined],
])('GET /v1/me %s says whether Lock is offered', async (_, extra, offered, shown) => {
  const idb = new FakeIdb();
  vi.stubGlobal('indexedDB', idb.asFactory());
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      const body = url.endsWith('/v1/me')
        ? { ...ME, ...extra }
        : url.includes('/v1/machines')
          ? { machines: [{ ...machine('m_1', 'alpha'), online: true }] }
          : null;
      return body === null
        ? new Response(JSON.stringify({ type: 'about:blank', title: 'no', status: 404, code: 'not_found' }), {
            status: 404,
            headers: { 'content-type': 'application/problem+json' },
          })
        : new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }),
  );
  const told = vi.spyOn(LockKeeper.prototype, 'online');
  const page = render(<App cfg={CFG} />);
  await waitFor(() => expect(told).toHaveBeenCalled());
  const lock = told.mock.contexts[0] as LockKeeper;
  expect(lock.view).toMatchObject({ offered, kept: 'none', state: 'off' });
  expect(await lock.secret('m_1', new Uint8Array(65))).toBe(shown);
  expect(urls.filter((u) => u.includes('/v1/locks'))).toEqual([]);
  expect([...idb.dbs.keys()]).not.toContain('lem-lock');
  expect(page.container.textContent).not.toMatch(/\block/i);
});
