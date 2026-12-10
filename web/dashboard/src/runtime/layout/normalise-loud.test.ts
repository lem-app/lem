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

// normalise's second pass must change nothing (§4.4). The property tests
// show it does not on any generated state; here every comparison is made to
// say "changed", so the path that is otherwise unreachable runs, and it is
// loud (review of #298, S3-1): it throws, never returns unverified.

import { describe, expect, it, vi } from 'vitest';
import { L, layoutOf, row } from '@/test-layout';

vi.mock('./model', async (orig) => ({
  ...(await orig<typeof import('./model')>()),
  sameLayout: () => false,
}));

const { NotSettled, normalise } = await import('./normalise');

describe('normalise: a second pass that changes the layout', () => {
  it('throws NotSettled outside a release build', () => {
    expect(() => normalise(layoutOf(row(L(1), L(2))), null)).toThrow(NotSettled);
  });
});
