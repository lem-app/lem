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

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { NotFoundPage } from './NotFound';

afterEach(cleanup);

describe('the not-found page', () => {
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
