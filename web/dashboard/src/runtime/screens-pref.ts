// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Whether this browser keeps the last screens of terminals (saved-screens.ts): on until turned off. Where
// the choice cannot be read, none is kept.

const KEY = 'lem.saved-screens.v1';
const heard = new Set<() => void>();

export function keepsScreens(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return false;
  }
}

export function setKeepsScreens(on: boolean): void {
  try {
    if (on) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, 'off');
  } catch {
    // Said as it is by keepsScreens.
  }
  for (const fn of [...heard]) fn();
}

// Also as another page of this browser changes it.
export function watchKeepsScreens(fn: () => void): () => void {
  heard.add(fn);
  window.addEventListener('storage', fn);
  return () => {
    heard.delete(fn);
    window.removeEventListener('storage', fn);
  };
}
