// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderSignedIn } from '@/test-utils';
import { TopBar } from './TopBar';

afterEach(cleanup);

describe('the navigation strip (below md)', () => {
  it("scrolls the current page's link clear of the fade at the strip's end, sideways only", () => {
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
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = 'nav { padding-right: 32px }';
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
      expect(writes).toEqual([122]);
    } finally {
      style.remove();
      rects.mockRestore();
      if (before !== undefined) Object.defineProperty(Element.prototype, 'scrollLeft', before);
      else delete (Element.prototype as { scrollLeft?: number }).scrollLeft;
    }
  });
});

it('says which page of Settings is shown, with the way to the list', () => {
  renderSignedIn(<TopBar route={{ name: 'settings', page: 'lock' }} workspaces={0} />, {
    api: { machines: async () => ({ machines: [] }) },
  });
  const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
  expect(crumbs.getByRole('link', { name: 'Settings' }).getAttribute('href')).toBe('/settings');
  expect(crumbs.getByText('Lock').getAttribute('aria-current')).toBe('page');
});
