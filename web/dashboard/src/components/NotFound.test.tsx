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

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotFoundPage } from './NotFound';

afterEach(cleanup);

describe('the not-found page', () => {
  it('says Page not found, with one way out', () => {
    const back = vi.fn();
    const { container } = render(<NotFoundPage onBack={back} />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Page not found');
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Back to home']);
    fireEvent.click(buttons[0] as HTMLElement);
    expect(back).toHaveBeenCalledTimes(1);
    // The big 4, globe, 4 is decoration: the heading alone names the page,
    // and there is no helper line.
    const said = [...container.querySelectorAll('p')].filter(
      (p) => p.closest('[aria-hidden="true"]') === null,
    );
    expect(said).toHaveLength(0);
  });

  it('names what was not found where it is given, with its own way back', () => {
    render(
      <NotFoundPage title="User not found" backLabel="Back to users" onBack={() => {}}>
        <code>u_01JDX5Q0Z8K3M4N5P6R7S8T9VW</code>
      </NotFoundPage>,
    );
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('User not found');
    expect(screen.getByText('u_01JDX5Q0Z8K3M4N5P6R7S8T9VW')).toBeTruthy();
    expect(screen.getByRole('button').textContent).toBe('Back to users');
  });

  it('draws with classes and inline SVG only: no style attribute, no image, no other origin (the CSP)', () => {
    const { container } = render(<NotFoundPage onBack={() => {}} />);
    expect(container.querySelectorAll('[style]')).toHaveLength(0);
    expect(container.querySelectorAll('img, image, use, link, style')).toHaveLength(0);
    // No attribute names an address (an SVG's xmlns is a namespace, fetched
    // from nowhere).
    const addresses = [...container.querySelectorAll('*')].flatMap((el) =>
      [...el.attributes]
        .filter((a) => a.name !== 'xmlns' && /https?:|\/\/|url\(/.test(a.value))
        .map((a) => `${el.tagName} ${a.name}`),
    );
    expect(addresses).toEqual([]);
  });
});
