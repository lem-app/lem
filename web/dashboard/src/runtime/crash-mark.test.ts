// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it } from 'vitest';
import { beginRunning } from './crash-mark';

function fakeWindow() {
  const fns = new Map<string, ((e: unknown) => void)[]>();
  return {
    win: {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        fns.set(type, [...(fns.get(type) ?? []), fn]);
      },
    } as unknown as Pick<Window, 'addEventListener'>,
    fire: (type: string, e: unknown = {}) => {
      for (const fn of fns.get(type) ?? []) fn(e);
    },
  };
}

beforeEach(() => sessionStorage.clear());

describe('The running mark', () => {
  it('a first load finds none and leaves its own', () => {
    const w = fakeWindow();
    expect(beginRunning(sessionStorage, w.win)).toBe(false);
    expect(sessionStorage.length).toBe(1);
  });

  it('a page that left in the ordinary way took its mark with it', () => {
    const first = fakeWindow();
    beginRunning(sessionStorage, first.win);
    first.fire('pagehide', { persisted: false });
    expect(sessionStorage.length).toBe(0);
    expect(beginRunning(sessionStorage, fakeWindow().win)).toBe(false);
  });

  it('a page that died left it: the next load in the tab finds it, and so does the one after if that dies too', () => {
    beginRunning(sessionStorage, fakeWindow().win);
    // No pagehide: the process was killed.
    expect(beginRunning(sessionStorage, fakeWindow().win)).toBe(true);
    expect(beginRunning(sessionStorage, fakeWindow().win)).toBe(true);
  });

  it('a page kept for the back button and shown again is running again', () => {
    const w = fakeWindow();
    beginRunning(sessionStorage, w.win);
    w.fire('pagehide', { persisted: true });
    expect(sessionStorage.length).toBe(0);
    w.fire('pageshow', { persisted: false });
    expect(sessionStorage.length).toBe(0);
    w.fire('pageshow', { persisted: true });
    expect(sessionStorage.length).toBe(1);
  });

  it('without storage, or with storage that refuses, nothing is found', () => {
    expect(beginRunning(null, fakeWindow().win)).toBe(false);
    const refusing = {
      getItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
      removeItem: () => {},
    } as unknown as Storage;
    expect(beginRunning(refusing, fakeWindow().win)).toBe(false);
  });
});
