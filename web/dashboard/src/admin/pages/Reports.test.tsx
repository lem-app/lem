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

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createClient, type Fetch } from '../api/client';
import type { Reports } from '../api/types';
import { ApiContext } from '../lib/resource';
import { TokenStore } from '../lib/token';
import { ReportsPage } from './Reports';

const NOW = Date.UTC(2026, 11, 4, 12);

const page: Reports = {
  now_ms: NOW,
  total: 2,
  offset: 0,
  limit: 50,
  reasons: ['spam', 'malware'],
  items: [
    {
      id: 'r_2',
      created_ms: NOW - 120_000,
      reason: 'malware',
      reporter_user_id: '',
      reporter_email: '',
      subject_user_id: 'u_9',
      subject_email: 'subject@example.com',
      subject_grant_id: 'g_4',
      text_bytes: 42,
    },
    {
      id: 'r_1',
      created_ms: NOW - 86_400_000,
      reason: 'spam',
      reporter_user_id: 'u_3',
      reporter_email: 'reporter@example.com',
      subject_user_id: '',
      subject_email: '',
      subject_grant_id: '',
      text_bytes: 0,
    },
  ],
};

function held(): TokenStore {
  const s = new TokenStore(null);
  s.set('tok');
  return s;
}

function fake(seen: string[]): Fetch {
  return async (url) => {
    seen.push(url);
    const body = url.endsWith('/text') ? { now_ms: NOW, text: 'line one\nline two' } : page;
    return new Response(JSON.stringify(body), { status: 200 });
  };
}

describe('Reports page', () => {
  afterEach(() => history.replaceState(null, '', '/'));

  it('lists reports, and reads a report’s text only when asked, never into the URL', async () => {
    history.replaceState(null, '', '/admin/reports');
    const seen: string[] = [];
    render(
      <ApiContext.Provider value={createClient(fake(seen), held())}>
        <ReportsPage />
      </ApiContext.Provider>,
    );
    expect(await screen.findByText('anonymous visitor')).toBeTruthy();
    expect(screen.getByText('malware')).toBeTruthy();
    expect(screen.getByText('no text')).toBeTruthy();
    // The reporter's and the subject's emails beside their ids.
    expect(screen.getByText('reporter@example.com')).toBeTruthy();
    expect(screen.getByText('subject@example.com')).toBeTruthy();
    expect(seen).toEqual(['/admin/api/v1/reports?offset=0&limit=50']);

    fireEvent.click(screen.getByRole('button', { name: /Show the text of report r_2/ }));
    const text = await screen.findByText(/line one/);
    expect(text.textContent).toBe('line one\nline two');
    expect(text.className).toContain('whitespace-pre-wrap');
    expect(seen).toEqual(['/admin/api/v1/reports?offset=0&limit=50', '/admin/api/v1/reports/r_2/text']);
    expect(location.href).not.toContain('line');
  });

  it('says when there are none', async () => {
    const empty: Fetch = async () =>
      new Response(JSON.stringify({ ...page, total: 0, items: [] }), { status: 200 });
    render(
      <ApiContext.Provider value={createClient(empty, held())}>
        <ReportsPage />
      </ApiContext.Provider>,
    );
    expect(await screen.findByText('No abuse reports.')).toBeTruthy();
  });
});
