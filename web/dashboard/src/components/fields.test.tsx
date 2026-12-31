// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// iOS Safari zooms into a focused field whose text is under 16 px and stays
// zoomed, so every field must be 16 px below md.

import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob<string>(
  ['/src/**/*.tsx', '!/src/**/*.test.tsx', '../../../design-system/react/*.tsx'],
  { query: '?raw', import: 'default', eager: true },
);

/** A class under 16 px that applies at every width (no `md:` and the like). */
const SMALL = /(?<![\w:-])text-(?:xs|sm|\[(?:[0-9]|1[0-5])(?:\.\d+)?px\])(?![\w-])/;
const FIELD_TAG = /<(Input|Select|Textarea|input|select|textarea)\b(?:=>|[^>])*>/g;
/** Raw fields: fieldText, or a size of 16 px or more at every width. */
const LARGE = /\bfieldText\b|(?<![\w:-])text-(?:base|lg|xl|[2-9]xl)\b/;
const NOT_TYPED = /\btype="(?:radio|checkbox|hidden|range|color|file|submit|button|reset|image)"/;

describe('fields at phone width', () => {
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
        const raw = name === name.toLowerCase() && !path.endsWith('/design-system/react/card.tsx');
        if (raw && !LARGE.test(tag)) {
          bad.push(`${at} raw, without fieldText (or use Input, Select, Textarea)`);
        }
      }
    }
    expect(Object.keys(SOURCES).length).toBeGreaterThan(50);
    expect(bad).toEqual([]);
  });
});
