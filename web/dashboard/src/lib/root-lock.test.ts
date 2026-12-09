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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lockRoot, scrolls } from './root-lock';

/** A box that scrolls vertically: 100 high of 300, scrolled to top. */
function scroller(top: number): HTMLElement {
  const el = document.createElement('div');
  el.style.overflowY = 'auto';
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 300 });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: 100 });
  Object.defineProperty(el, 'scrollTop', { configurable: true, value: top });
  return el;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('scrolls', () => {
  it('is false where nothing under the finger scrolls', () => {
    const p = document.createElement('p');
    document.body.append(p);
    expect(scrolls(p, true, -20)).toBe(false);
    expect(scrolls(p, false, 20)).toBe(false);
  });

  it('is true where a scroller under the finger has room that way, and false at its end', () => {
    const top = scroller(0);
    const inner = document.createElement('span');
    top.append(inner);
    document.body.append(top);
    expect(scrolls(inner, true, -20)).toBe(true); // finger up: scrolls down
    expect(scrolls(inner, true, 20)).toBe(false); // finger down at the top
    expect(scrolls(inner, false, -20)).toBe(false); // it scrolls only vertically
    const mid = scroller(100);
    document.body.append(mid);
    expect(scrolls(mid, true, 20)).toBe(true);
    const end = scroller(200);
    document.body.append(end);
    expect(scrolls(end, true, -20)).toBe(false);
  });

  it('leaves a field its own touches', () => {
    const input = document.createElement('input');
    document.body.append(input);
    expect(scrolls(input, true, -20)).toBe(true);
  });
});

describe('lockRoot', () => {
  let unlock: () => void = () => undefined;
  afterEach(() => unlock());

  // A drag nothing scrolls is cancelled, a scroller keeps its own, and the
  // offset Safari's keyboard leaves goes back to 0: the runtime suite, on a
  // real engine (web/tests-runtime/tests/specs/layout.spec.ts).

  describe('an offset the page is left at', () => {
    let vv: EventTarget & { height: number; offsetTop: number; scale: number };
    beforeEach(() => {
      vv = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0, scale: 1 });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });
    });
    afterEach(() => {
      Reflect.deleteProperty(window, 'visualViewport');
    });

    it('leaves a pinch zoom alone', () => {
      const to = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
      unlock = lockRoot();
      to.mockClear();
      vv.scale = 2;
      vv.offsetTop = 300;
      vv.dispatchEvent(new Event('scroll'));
      expect(to).not.toHaveBeenCalled();
    });
  });
});
