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

// The hint over a connected app that has shown nothing: after
// STILL_LOADING_MS, at once when its frame says failed, gone once loaded;
// Reload is a click, and the hint never presses it.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnSnapshot, ResourceConnection } from '@/runtime/connection';
import { ARM_MS, STILL_LOADING_MS, StillLoading } from './StillLoading';

function fakeConn(start: Partial<ConnSnapshot>) {
  let snap: ConnSnapshot = {
    status: 'open',
    path: 'relay',
    transport: 'auto',
    reconnectsLeft: 3,
    detail: '',
    ...start,
  };
  const fns = new Set<() => void>();
  const reloadFrame = vi.fn(() => Promise.resolve());
  const conn = {
    get snapshot() {
      return snap;
    },
    subscribe: (fn: () => void) => {
      fns.add(fn);
      return () => fns.delete(fn);
    },
    reloadFrame,
  };
  const set = (p: Partial<ConnSnapshot>) =>
    act(() => {
      snap = { ...snap, ...p };
      for (const fn of fns) fn();
    });
  // Only what StillLoading uses of a connection.
  return { conn: conn as unknown as ResourceConnection, set, reloadFrame };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('StillLoading', () => {
  it('shows after STILL_LOADING_MS of open without loaded, with Reload; gone once loaded', () => {
    const f = fakeConn({ content: 'loading' });
    render(<StillLoading conn={f.conn} label="grafana" />);
    expect(screen.queryByTestId('still-loading')).toBeNull();
    act(() => vi.advanceTimersByTime(STILL_LOADING_MS - 1));
    expect(screen.queryByTestId('still-loading')).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole('status').textContent).toBe('Still loading grafana…');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    f.set({ content: 'loaded' });
    expect(screen.queryByTestId('still-loading')).toBeNull();
  });

  it('a frame that said failed: at once', () => {
    const f = fakeConn({ content: 'failed' });
    render(<StillLoading conn={f.conn} label="grafana" />);
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });

  it('not while connecting, and the wait starts again from open', () => {
    const f = fakeConn({ status: 'connecting' });
    render(<StillLoading conn={f.conn} label="grafana" />);
    act(() => vi.advanceTimersByTime(STILL_LOADING_MS * 2));
    expect(screen.queryByTestId('still-loading')).toBeNull();
    f.set({ status: 'open' });
    act(() => vi.advanceTimersByTime(STILL_LOADING_MS - 1));
    expect(screen.queryByTestId('still-loading')).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByTestId('still-loading')).not.toBeNull();
  });

  it('[secure] Reload only on a click: the hint flapping presses nothing', () => {
    const f = fakeConn({ content: 'failed' });
    render(<StillLoading conn={f.conn} label="grafana" />);
    for (let i = 0; i < 20; i++) {
      f.set({ content: 'loaded' });
      f.set({ content: 'failed' });
    }
    act(() => vi.advanceTimersByTime(STILL_LOADING_MS * 3));
    expect(f.reloadFrame).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(f.reloadFrame).toHaveBeenCalledTimes(1);
  });

  it("[secure] a press within ARM_MS of the hint appearing does nothing: a forged failed cannot put Reload under the user's click", () => {
    const f = fakeConn({ content: 'loaded' });
    render(<StillLoading conn={f.conn} label="grafana" />);
    // Forged at the moment the user clicks inside the app.
    f.set({ content: 'failed' });
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    act(() => vi.advanceTimersByTime(ARM_MS - 1));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(f.reloadFrame).not.toHaveBeenCalled();
    // Hidden and shown again: unarmed again.
    f.set({ content: 'loaded' });
    f.set({ content: 'failed' });
    act(() => vi.advanceTimersByTime(ARM_MS - 1));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(f.reloadFrame).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(f.reloadFrame).toHaveBeenCalledTimes(1);
  });

  it('over the reconnect cap, Reload is disabled', () => {
    const f = fakeConn({ content: 'failed', reconnectsLeft: 0 });
    render(<StillLoading conn={f.conn} label="grafana" />);
    expect((screen.getByRole('button', { name: 'Reload' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
