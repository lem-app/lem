// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { NotFoundPage } from './NotFound';

afterEach(cleanup);

describe('the not-found page', () => {
  it('draws with classes and inline SVG only: no style attribute, no image, no other origin (the CSP)', () => {
    const { container } = render(<NotFoundPage onBack={() => {}} />);
    expect(container.querySelectorAll('[style]')).toHaveLength(0);
    expect(container.querySelectorAll('img, image, use, link, style')).toHaveLength(0);
    // An SVG's xmlns is a namespace, never fetched.
    const addresses = [...container.querySelectorAll('*')].flatMap((el) =>
      [...el.attributes]
        .filter((a) => a.name !== 'xmlns' && /https?:|\/\/|url\(/.test(a.value))
        .map((a) => `${el.tagName} ${a.name}`),
    );
    expect(addresses).toEqual([]);
  });
});
