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

import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderSignedIn } from '@/test-utils';
import { TopBar } from './TopBar';

afterEach(cleanup);

describe('the navigation strip (below md)', () => {
  it("scrolls the current page's link into view, sideways only", () => {
    // jsdom lays nothing out: the strip is 0-390 wide, its current link sits
    // at 400-480, and writes to scrollLeft are recorded.
    const rect = (left: number, right: number) => ({
      left,
      right,
      top: 0,
      bottom: 40,
      width: right - left,
      height: 40,
      x: left,
      y: 0,
      toJSON: () => ({}),
    });
    const rects = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute('aria-current') === 'page') return rect(400, 480);
      return this.tagName === 'NAV' ? rect(0, 390) : rect(0, 0);
    });
    const writes: number[] = [];
    const before = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollLeft');
    Object.defineProperty(Element.prototype, 'scrollLeft', {
      configurable: true,
      get: () => 0,
      set: (v: number) => void writes.push(v),
    });
    try {
      renderSignedIn(<TopBar route={{ name: 'settings' }} workspaces={0} />, {
        api: { machines: async () => ({ machines: [] }) },
      });
      expect(writes).toEqual([90]);
    } finally {
      rects.mockRestore();
      if (before !== undefined) Object.defineProperty(Element.prototype, 'scrollLeft', before);
      else delete (Element.prototype as { scrollLeft?: number }).scrollLeft;
    }
  });
});
