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
import { CopyIcon } from '@phosphor-icons/react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { IconDefaults } from './icons';

afterEach(cleanup);

/** The path an icon draws at a weight, rendered on its own. */
function drawn(weight: 'bold' | 'regular'): string {
  const { container, unmount } = render(
    weight === 'bold' ? <CopyIcon weight="bold" /> : <CopyIcon weight="regular" />,
  );
  const html = container.querySelector('svg')?.innerHTML ?? '';
  unmount();
  return html;
}

describe('IconDefaults', () => {
  it('draws bold, hidden from assistive technology, sized by its class', () => {
    const bold = drawn('bold');
    expect(bold).not.toBe(drawn('regular'));
    render(
      <IconDefaults>
        <button type="button" aria-label="Copy command">
          <CopyIcon className="size-4" />
        </button>
      </IconDefaults>,
    );
    const button = screen.getByRole('button', { name: 'Copy command' });
    const svg = button.querySelector('svg');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(svg?.getAttribute('class')).toBe('size-4');
    expect(svg?.getAttribute('width')).toBe('1em');
    expect(svg?.querySelector('title')).toBeNull();
    expect(svg?.innerHTML).toBe(bold);
  });

  it('lets a call site set another weight', () => {
    const regular = drawn('regular');
    const { container } = render(
      <IconDefaults>
        <CopyIcon className="size-5" weight="regular" />
      </IconDefaults>,
    );
    expect(container.querySelector('svg')?.innerHTML).toBe(regular);
  });
});
