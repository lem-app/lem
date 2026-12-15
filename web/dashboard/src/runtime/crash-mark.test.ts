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

function fakeDocument(state: 'visible' | 'hidden' = 'visible', wasDiscarded?: boolean) {
  const fns: (() => void)[] = [];
  const doc = {
    visibilityState: state,
    ...(wasDiscarded === undefined ? {} : { wasDiscarded }),
    addEventListener: (_type: string, fn: () => void) => {
      fns.push(fn);
    },
  };
  return {
    doc: doc as unknown as Document,
    becomes: (next: 'visible' | 'hidden') => {
      doc.visibilityState = next;
      for (const fn of fns) fn();
    },
  };
}
const shown = () => fakeDocument().doc;

beforeEach(() => sessionStorage.clear());

describe('The running mark', () => {
  it('a first load finds none and leaves its own', () => {
    const w = fakeWindow();
    expect(beginRunning(sessionStorage, w.win, shown())).toBe(false);
    expect(sessionStorage.length).toBe(1);
  });

  it('a page that left in the ordinary way took its mark with it', () => {
    const first = fakeWindow();
    beginRunning(sessionStorage, first.win, shown());
    first.fire('pagehide', { persisted: false });
    expect(sessionStorage.length).toBe(0);
    expect(beginRunning(sessionStorage, fakeWindow().win, shown())).toBe(false);
  });

  it('a page that died left it: the next load in the tab finds it, and so does the one after if that dies too', () => {
    beginRunning(sessionStorage, fakeWindow().win, shown());
    // No pagehide: the process was killed.
    expect(beginRunning(sessionStorage, fakeWindow().win, shown())).toBe(true);
    expect(beginRunning(sessionStorage, fakeWindow().win, shown())).toBe(true);
  });

  it('a page kept for the back button and shown again is running again', () => {
    const w = fakeWindow();
    beginRunning(sessionStorage, w.win, shown());
    w.fire('pagehide', { persisted: true });
    expect(sessionStorage.length).toBe(0);
    w.fire('pageshow', { persisted: false });
    expect(sessionStorage.length).toBe(0);
    w.fire('pageshow', { persisted: true });
    expect(sessionStorage.length).toBe(1);
  });

  it('a page killed in the background left none: the mark is held only while the page is shown', () => {
    const d = fakeDocument();
    beginRunning(sessionStorage, fakeWindow().win, d.doc);
    expect(sessionStorage.length).toBe(1);
    d.becomes('hidden');
    expect(sessionStorage.length, 'a hidden page kept its mark').toBe(0);
    // No pagehide: a phone ended the background page, or the browser discarded the tab.
    expect(
      beginRunning(sessionStorage, fakeWindow().win, shown()),
      'a page ended in the background reads as a crash',
    ).toBe(false);
  });

  it('shown again, the page holds its mark again: dying then is found', () => {
    const d = fakeDocument();
    beginRunning(sessionStorage, fakeWindow().win, d.doc);
    d.becomes('hidden');
    d.becomes('visible');
    expect(sessionStorage.length).toBe(1);
    expect(beginRunning(sessionStorage, fakeWindow().win, shown())).toBe(true);
  });

  it('a page loaded in the background sets no mark until it is shown, and still finds the one left to it', () => {
    beginRunning(sessionStorage, fakeWindow().win, shown());
    const d = fakeDocument('hidden');
    expect(beginRunning(sessionStorage, fakeWindow().win, d.doc)).toBe(true);
    expect(sessionStorage.length).toBe(0);
    d.becomes('visible');
    expect(sessionStorage.length).toBe(1);
  });

  it('a tab the browser says it discarded did not crash, whatever mark it finds', () => {
    beginRunning(sessionStorage, fakeWindow().win, shown());
    expect(beginRunning(sessionStorage, fakeWindow().win, fakeDocument('visible', true).doc)).toBe(false);
    expect(beginRunning(sessionStorage, fakeWindow().win, fakeDocument('visible', false).doc)).toBe(true);
  });

  it('without storage, or with storage that refuses, nothing is found', () => {
    expect(beginRunning(null, fakeWindow().win, shown())).toBe(false);
    const refusing = {
      getItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
      removeItem: () => {},
    } as unknown as Storage;
    expect(beginRunning(refusing, fakeWindow().win, shown())).toBe(false);
  });
});
