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

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import { HttpApi, type Api } from '@/api/client';
import type { MachineNotice, MeResponse } from '@/api/types';
import { NoticesStore, REFRESH_MS } from '@/lib/notices';
import { MachineNotices, noticeSummary, noticeText } from './MachineNotices';

afterEach(cleanup);

describe('the machine banner (ADR-0007 §3.4, B-01, B-02)', () => {
  const at = Date.UTC(2026, 10, 28, 12, 0);
  const REKEYED: MachineNotice = {
    seq: 42,
    kind: 'rekeyed',
    machine_id: 'm_1',
    alias: 'build box',
    at,
    network: '198.51.100.0/24',
  };
  const ADDED: MachineNotice = { seq: 41, kind: 'added', machine_id: 'm_2', alias: 'laptop', at };

  function banner(
    notices: MachineNotice[],
    api: { ackNotices?: (seq: number) => Promise<void>; me?: () => Promise<MeResponse | null> } = {},
    more = false,
  ) {
    const full = { ackNotices: async () => {}, me: async () => null, ...api } as unknown as Api;
    const lem = { api: full, machineNotices: new NoticesStore(full, { notices, more }) } as unknown as Lem;
    return render(
      <LemContext.Provider value={lem}>
        <MachineNotices />
      </LemContext.Provider>,
    );
  }

  it('[secure] names the machine as it was called when added; a rename since is said beside it, never instead', () => {
    const renamed: MachineNotice = { ...ADDED, current_alias: 'innocent' };
    expect(noticeText(renamed)).toMatch(/^Machine laptop \(now innocent\) approved .*\.$/);
    // The machines list the page read is newer than the notice.
    expect(noticeText(renamed, 'workstation')).toMatch(/^Machine laptop \(now workstation\) approved /);
    expect(noticeText(ADDED, 'laptop')).toMatch(/^Machine laptop approved /);
    expect(noticeSummary([REKEYED, renamed], false, (id) => (id === 'm_1' ? 'ci' : undefined))).toBe(
      '2 machine changes: build box (now ci) re-keyed, laptop (now innocent) approved.',
    );
  });

  it('says, in one line, which machine was added or re-keyed, when, and from which network', () => {
    expect(noticeText(REKEYED)).toMatch(/^Machine build box re-keyed .* from 198\.51\.100\.0\/24\.$/);
    expect(noticeText(ADDED)).toMatch(/^Machine laptop approved .*\.$/);
    expect(noticeText(ADDED)).not.toContain(' from ');
    banner([REKEYED]);
    expect(screen.getByTestId('machine-notices').textContent).toContain(noticeText(REKEYED));
    cleanup();
    banner([REKEYED, ADDED]);
    const b = screen.getByTestId('machine-notices');
    expect(b.textContent).toContain('2 machine changes: build box re-keyed, laptop approved.');
    expect(within(b).queryByRole('list')).toBeNull();
    expect(noticeSummary([REKEYED, ADDED, REKEYED, ADDED, ADDED])).toBe(
      '5 machine changes: build box re-keyed, laptop approved, build box re-keyed, and 2 more.',
    );
  });

  it('says "20+" when the CP gave only the newest', () => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({ ...ADDED, seq: 100 - i }));
    banner(twenty, {}, true);
    expect(screen.getByTestId('machine-notices').textContent).toContain(
      '20+ machine changes: laptop approved, laptop approved, laptop approved, and more.',
    );
    expect(noticeSummary([REKEYED], true)).toBe('1+ machine changes: build box re-keyed, and more.');
  });

  it('dismisses on the CP through the newest seq shown, then hides', async () => {
    const acked: number[] = [];
    banner([ADDED, REKEYED], {
      ackNotices: async (seq) => {
        acked.push(seq);
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByTestId('machine-notices')).toBeNull());
    expect(acked).toEqual([REKEYED.seq]);
  });

  it('stays when the CP did not record the dismissal', async () => {
    banner([REKEYED], {
      ackNotices: async () => {
        throw new Error('500');
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() =>
      expect(screen.getByTestId('machine-notices').textContent).toContain('Could not dismiss'),
    );
  });

  it('Review opens Settings & security', () => {
    history.replaceState(null, '', '/');
    banner([REKEYED]);
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(location.pathname).toBe('/settings');
  });

  it('is absent when there is nothing to show', () => {
    banner([]);
    expect(screen.queryByTestId('machine-notices')).toBeNull();
  });

  describe('reads the notices again on focus or visibility, at most every 30 s', () => {
    afterEach(() => vi.useRealTimers());
    const me = (notices: MachineNotice[]): MeResponse => ({
      user: { id: 'u', issuer: 'https://id.example', name: 'A' },
      tenant: { id: 't', name: 'T' },
      step_up_fresh: true,
      cp_origin: 'https://app.lem.test',
      notices,
    });

    it('a machine added and a dismissal in another tab show without a reload', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(at);
      let answer = me([REKEYED, ADDED]);
      const calls: number[] = [];
      banner([ADDED], {
        me: async () => {
          calls.push(Date.now());
          return answer;
        },
      });
      expect(screen.getByTestId('machine-notices').textContent).toContain(noticeText(ADDED));
      // Just loaded: focus reads nothing yet.
      fireEvent.focus(window);
      expect(calls).toHaveLength(0);
      vi.setSystemTime(at + REFRESH_MS + 1);
      fireEvent.focus(window);
      await waitFor(() =>
        expect(screen.getByTestId('machine-notices').textContent).toContain('2 machine changes'),
      );
      // Throttled: a second focus at once reads nothing.
      fireEvent.focus(window);
      fireEvent(document, new Event('visibilitychange'));
      expect(calls).toHaveLength(1);
      // Dismissed elsewhere: the next visibility change, 30 s on, hides it.
      answer = me([]);
      vi.setSystemTime(at + 2 * REFRESH_MS + 2);
      fireEvent(document, new Event('visibilitychange'));
      await waitFor(() => expect(screen.queryByTestId('machine-notices')).toBeNull());
      expect(calls).toHaveLength(2);
    });

    it('a hidden tab does not read', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(at);
      const calls: number[] = [];
      banner([ADDED], {
        me: async () => {
          calls.push(1);
          return null;
        },
      });
      const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      vi.setSystemTime(at + REFRESH_MS + 1);
      fireEvent(document, new Event('visibilitychange'));
      expect(calls).toHaveLength(0);
      hidden.mockRestore();
    });
  });

  it('ackNotices posts notice.ack.request to /v1/notices/ack and expects 204', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const api = new HttpApi(async (url, init) => {
      seen.push({ url, init });
      return new Response(null, { status: 204 });
    }).forUser('u_1', () => {});
    await api.ackNotices(42);
    expect(seen[0]?.url).toBe('/v1/notices/ack');
    expect(seen[0]?.init?.method).toBe('POST');
    expect(seen[0]?.init?.body).toBe(JSON.stringify({ seq: 42 }));
  });
});
