// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PANES_KEY, onPanesMode, panesMode, resetPanesMode, setPanesMode } from './panes-mode';

beforeEach(() => {
  localStorage.clear();
  resetPanesMode();
});
afterEach(() => vi.restoreAllMocks());

it('starts with every pane, and keeps what is chosen in this browser', () => {
  expect(panesMode()).toBe('every');
  const told = vi.fn();
  const off = onPanesMode(told);
  setPanesMode('focused');
  setPanesMode('focused');
  expect(told).toHaveBeenCalledTimes(1);
  resetPanesMode();
  expect(panesMode()).toBe('focused');
  off();
});

it('follows another tab, and takes nothing else for a choice', () => {
  const told = vi.fn();
  const off = onPanesMode(told);
  for (const [kept, is] of [
    ['focused', 'focused'],
    ['off', 'every'],
  ] as const) {
    localStorage.setItem(PANES_KEY, kept);
    window.dispatchEvent(new StorageEvent('storage', { key: PANES_KEY }));
    expect(panesMode()).toBe(is);
  }
  window.dispatchEvent(new StorageEvent('storage', { key: 'another' }));
  expect(told).toHaveBeenCalledTimes(2);
  off();
});

it('a browser that keeps nothing has the choice for this page', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('refused');
  });
  setPanesMode('focused');
  expect(panesMode()).toBe('focused');
});
