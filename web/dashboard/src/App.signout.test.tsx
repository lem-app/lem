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

/** Every way a tab ends up signed out forgets what it kept for sharing. */

import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { DashboardConfig } from './lib/config';
import { captureInvitation, invitationToken } from './lib/sharing';
import { LOGOUT_KEY, SESSION_CHANNEL } from './session/signout';
import { SHR, TOKEN } from './test-sharing';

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

const SESSION = {
  user: { id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1', issuer: 'https://id.example', name: 'Ada' },
  tenant: { id: 't_01JDX5Q0Z8K3M4N5P6R7S8T9U1', name: 'Ada' },
  step_up_fresh: true,
  cp_origin: CFG.cpOrigin,
  sharing: true,
};

const problem = (status: number, code: string) =>
  new Response(JSON.stringify({ type: 'about:blank', title: code, status, code }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });

/** What a tab keeps for sharing: a share being made, an open marker, an
 * invitation's link. */
function keep() {
  sessionStorage.setItem(
    'lem-share-draft',
    JSON.stringify({
      machineId: 'm_1',
      resourceId: 'trm_1',
      email: '',
      role: 'terminal.viewer',
      lifetime: 3600,
    }),
  );
  sessionStorage.setItem(`lem-pending-open:${SHR}`, String(Date.now()));
  sessionStorage.setItem('lem-invitation', TOKEN);
}
const kept = () => ({
  draft: sessionStorage.getItem('lem-share-draft'),
  marker: sessionStorage.getItem(`lem-pending-open:${SHR}`),
  invitation: sessionStorage.getItem('lem-invitation'),
});
const NONE = { draft: null, marker: null, invitation: null };

class FakeSocket extends EventTarget {
  readyState = 0;
  send() {}
  close() {}
}

function serve(
  me: () => Promise<Response>,
  rest: (url: string) => Response = () => problem(404, 'not_found'),
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/v1/me')) return me();
      if (url.includes('/auth/logout')) return new Response(null, { status: 204 });
      return rest(url);
    }),
  );
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, '', '/');
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('a tab signed out any way forgets what it kept for sharing', () => {
  it('[secure] no session on load', async () => {
    keep();
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept()).toEqual(NONE));
  });

  it('[secure] no session, the invitation page opened with its link: that link stays (the invitee signs in for it)', async () => {
    keep();
    history.replaceState(null, '', '/i');
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} invitationCaptured />);
    await waitFor(() => expect(kept().draft).toBeNull());
    expect(kept()).toEqual({ draft: null, marker: null, invitation: TOKEN });
  });

  it('[secure] no session, the invitation page opened bare: a token kept from before goes, and none is shown', async () => {
    // Someone else's invitation, kept in this tab before their session lapsed.
    keep();
    history.replaceState(null, '', '/i');
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept()).toEqual(NONE));
    expect(invitationToken(sessionStorage)).toBeNull();
  });

  it('[secure] no session, the invitation page opened with a bad link: a token kept from before goes', async () => {
    keep();
    history.replaceState(null, '', '/i#not-a-token');
    const captured = captureInvitation(location, history, sessionStorage);
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} invitationCaptured={captured} />);
    await waitFor(() => expect(kept()).toEqual(NONE));
    expect(location.hash).toBe('');
  });

  it("[secure] another tab's sign-out", async () => {
    keep();
    serve(() => new Promise<Response>(() => {}));
    render(<App cfg={CFG} />);
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage('signout');
    await waitFor(() => expect(kept()).toEqual(NONE));
    other.close();
  });

  it('[secure] a sign-out left unfinished, finished as the page loads', async () => {
    keep();
    localStorage.setItem(LOGOUT_KEY, JSON.stringify({ at: Date.now(), session: null, attempts: 0 }));
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept()).toEqual(NONE));
  });

  it('[secure] a sign-out left unfinished, finished later (the page shown again)', async () => {
    // The page's own start never ends; later, the browser has no session.
    let calls = 0;
    serve(() =>
      calls++ === 0 ? new Promise<Response>(() => {}) : Promise.resolve(problem(401, 'unauthenticated')),
    );
    render(<App cfg={CFG} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    keep();
    localStorage.setItem(LOGOUT_KEY, JSON.stringify({ at: Date.now(), session: null, attempts: 0 }));
    window.dispatchEvent(new Event('pageshow'));
    await waitFor(() => expect(kept()).toEqual(NONE));
  });

  it('[secure] another user signed in elsewhere', async () => {
    serve(
      async () =>
        new Response(JSON.stringify(SESSION), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      () => problem(403, 'user_mismatch'),
    );
    keep();
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept()).toEqual(NONE), { timeout: 3000 });
  });
});
