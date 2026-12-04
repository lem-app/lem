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

import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MeResponse } from '@/api/types';
import { forgetWorkspaces, openKey, railKey } from '@/runtime/persist';
import { list, renderSignedIn } from '@/test-utils';
import { Collapsible } from './Collapsible';

const API = { machines: async () => ({ machines: [] }), resources: async (id: string) => list(id, []) };

function show(count = 2, user = 'u_1') {
  return renderSignedIn(
    <>
      <Collapsible fold="stopped" label="Stopped" count={count}>
        <p>inside one</p>
      </Collapsible>
      <Collapsible fold="stopped" label="Stopped" count={1}>
        <p>inside two</p>
      </Collapsible>
    </>,
    { api: API, lem: { session: me(user) } },
  );
}

function me(id: string): MeResponse {
  return {
    user: { id, issuer: 'https://id.example', name: 'Ada' },
    tenant: { id: 't_1', name: 'Personal' },
    step_up_fresh: true,
    cp_origin: 'https://app.lem.test',
    notices: [],
  };
}

const buttons = () => screen.getAllByRole('button', { name: /^Stopped/ });

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('Collapsible', () => {
  it('nothing at all when empty', () => {
    renderSignedIn(
      <Collapsible fold="removed" label="Removed" count={0}>
        <p>inside</p>
      </Collapsible>,
      { api: API },
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('inside')).toBeNull();
  });

  it('closed by default: a button with its count, aria-expanded false, its part hidden', () => {
    show(3);
    const b = buttons()[0] as HTMLElement;
    expect(b.textContent).toBe('Stopped3');
    expect(b.getAttribute('aria-expanded')).toBe('false');
    const part = document.getElementById(b.getAttribute('aria-controls') ?? '');
    expect(part?.hidden).toBe(true);
    expect(part?.textContent).toBe('inside one');
  });

  it('opens and closes; every list with the fold follows; kept per user in this browser', () => {
    show();
    fireEvent.click(buttons()[0] as HTMLElement);
    for (const b of buttons()) {
      expect(b.getAttribute('aria-expanded')).toBe('true');
      expect(document.getElementById(b.getAttribute('aria-controls') ?? '')?.hidden).toBe(false);
    }
    expect(localStorage.getItem(openKey('u_1', 'stopped'))).toBe('open');
    expect(localStorage.getItem(openKey('u_1', 'removed'))).toBeNull();

    // Another load: still open. Another user: closed.
    cleanup();
    show();
    expect(buttons()[0]?.getAttribute('aria-expanded')).toBe('true');
    cleanup();
    show(2, 'u_2');
    expect(buttons()[0]?.getAttribute('aria-expanded')).toBe('false');
    cleanup();

    show();
    fireEvent.click(buttons()[1] as HTMLElement);
    for (const b of buttons()) expect(b.getAttribute('aria-expanded')).toBe('false');
    expect(localStorage.getItem(openKey('u_1', 'stopped'))).toBeNull();
  });

  it("sign-out removes it; a sign-in removes every other user's, and keeps the user's", () => {
    localStorage.setItem(openKey('u_1', 'stopped'), 'open');
    localStorage.setItem(openKey('u_1', 'removed'), 'open');
    localStorage.setItem(openKey('u_12', 'removed'), 'open');
    localStorage.setItem(railKey('u_1'), 'hidden');
    forgetWorkspaces(localStorage, 'u_1');
    expect(localStorage.getItem(openKey('u_1', 'stopped'))).toBe('open');
    expect(localStorage.getItem(openKey('u_1', 'removed'))).toBe('open');
    expect(localStorage.getItem(openKey('u_12', 'removed'))).toBeNull();
    forgetWorkspaces(localStorage);
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it('a storage that refuses: it still opens and closes in this page', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    show();
    expect(buttons()[0]?.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(buttons()[0] as HTMLElement);
    expect(buttons()[0]?.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(buttons()[0] as HTMLElement);
    expect(buttons()[0]?.getAttribute('aria-expanded')).toBe('false');
  });
});
