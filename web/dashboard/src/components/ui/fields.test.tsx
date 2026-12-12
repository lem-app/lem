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

// iOS Safari zooms the page into a focused field whose text is under 16 px,
// and leaves it zoomed after. Every field is 16 px below md: the shared
// ones (card.tsx) by fieldText, a call site's smaller size md: only, and a
// raw text field carries fieldText itself.

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Input, Select, Textarea } from './card';

afterEach(cleanup);

const SOURCES = import.meta.glob<string>(['/src/**/*.tsx', '!/src/**/*.test.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** A class under 16 px that applies at every width (no `md:` and the like). */
const SMALL = /(?<![\w:-])text-(?:xs|sm|\[(?:[0-9]|1[0-5])(?:\.\d+)?px\])(?![\w-])/;
const FIELD_TAG = /<(Input|Select|Textarea|input|select|textarea)\b(?:=>|[^>])*>/g;
/** Raw fields: fieldText, or a size of 16 px or more at every width. */
const LARGE = /\bfieldText\b|(?<![\w:-])text-(?:base|lg|xl|[2-9]xl)\b/;
const NOT_TYPED = /\btype="(?:radio|checkbox|hidden|range|color|file|submit|button|reset|image)"/;

describe('fields at phone width', () => {
  it('the shared fields are 16 px below md, also with a smaller size passed for md', () => {
    render(
      <>
        <Input aria-label="input" />
        <Input aria-label="input small" className="font-mono md:text-[13px]" />
        <Select aria-label="select" />
        <Textarea aria-label="textarea" />
      </>,
    );
    for (const name of ['input', 'input small', 'select', 'textarea']) {
      const classes = screen.getByLabelText(name).className.split(/\s+/);
      expect(classes, name).toContain('text-base');
      const small = classes.filter((c) => SMALL.test(c));
      expect(small, name).toEqual([]);
    }
  });

  it('no field in the source is set under 16 px at phone width', () => {
    const bad: string[] = [];
    for (const [path, src] of Object.entries(SOURCES)) {
      for (const m of src.matchAll(FIELD_TAG)) {
        const tag = m[0];
        const name = m[1] ?? '';
        if (NOT_TYPED.test(tag)) continue;
        const at = `${path}:${src.slice(0, m.index).split('\n').length} <${name}>`;
        if (SMALL.test(tag)) {
          bad.push(`${at} under 16 px below md (use md:text-…)`);
        }
        const raw = name === name.toLowerCase() && !path.endsWith('/components/ui/card.tsx');
        if (raw && !LARGE.test(tag)) {
          bad.push(`${at} raw, without fieldText (or use Input, Select, Textarea)`);
        }
      }
    }
    expect(Object.keys(SOURCES).length).toBeGreaterThan(50);
    expect(bad).toEqual([]);
  });
});
