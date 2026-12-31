// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
  it('says Loading from open until the app has loaded, and offers Reload only once that is late', () => {
    const f = fakeConn({ status: 'connecting' });
    render(<StillLoading conn={f.conn} label="grafana" />);
    act(() => vi.advanceTimersByTime(STILL_LOADING_MS * 2));
    expect(screen.queryByRole('status')).toBeNull();
    const says = (words: string, buttons: number) => {
      expect(screen.queryByRole('status')?.textContent).toBe(words);
      expect(screen.queryAllByRole('button')).toHaveLength(buttons);
    };
    f.set({ status: 'open' });
    says('Loading grafana…', 0);
    act(() => vi.advanceTimersByTime(STILL_LOADING_MS - 1000));
    f.set({ content: 'loading' });
    act(() => vi.advanceTimersByTime(999));
    says('Loading grafana…', 0);
    act(() => vi.advanceTimersByTime(1));
    says('Still loading grafana…', 1);
    f.set({ content: 'loaded' });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('Reload only on a click: the hint flapping presses nothing', () => {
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

  it("a press within ARM_MS of the hint appearing does nothing: a forged failed cannot put Reload under the user's click", () => {
    const f = fakeConn({ content: 'loading' });
    render(<StillLoading conn={f.conn} label="grafana" />);
    // The time that the words alone were up arms nothing.
    act(() => vi.advanceTimersByTime(ARM_MS * 2));
    // Forged at the moment the user clicks inside the app.
    f.set({ content: 'failed' });
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    act(() => vi.advanceTimersByTime(ARM_MS - 1));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(f.reloadFrame).not.toHaveBeenCalled();
    // Each showing is unarmed again.
    f.set({ content: 'loaded' });
    f.set({ content: 'failed' });
    act(() => vi.advanceTimersByTime(ARM_MS - 1));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(f.reloadFrame).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(f.reloadFrame).toHaveBeenCalledTimes(1);
  });
});
