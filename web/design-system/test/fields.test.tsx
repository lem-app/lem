// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// iOS Safari zooms into a focused field whose text is under 16 px and stays
// zoomed, so every field must be 16 px below md.

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Input, Select, Textarea } from '../react/card';

afterEach(cleanup);

/** A class under 16 px that applies at every width (no `md:` and the like). */
const SMALL = /(?<![\w:-])text-(?:xs|sm|\[(?:[0-9]|1[0-5])(?:\.\d+)?px\])(?![\w-])/;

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
});
