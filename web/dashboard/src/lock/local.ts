// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Lock's part of localStorage, which can be full, or closed to the page. What that counts as is another thing
// for each key, so whoever reads or writes one says it.

export function read<T>(key: string, onFail: T, parse: (text: string | null) => T): T {
  try {
    return parse(localStorage.getItem(key));
  } catch {
    return onFail;
  }
}

// These two throw, for what must not be taken for absent or for written.
export const mustRead = (key: string): string | null => localStorage.getItem(key);

export function mustWrite(key: string, text: string | null): void {
  if (text === null) localStorage.removeItem(key);
  else localStorage.setItem(key, text);
}

export function write(key: string, text: string): boolean {
  try {
    mustWrite(key, text);
    return true;
  } catch {
    return false;
  }
}

export function keysFrom(prefix: string): string[] {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith(prefix));
  } catch {
    return [];
  }
}
