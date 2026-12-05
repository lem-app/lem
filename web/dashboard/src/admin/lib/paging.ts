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

// A list page's state, read from its query string: sort, order, offset
// (design §4.3). Anything malformed falls back to the default rather than
// reaching the API.

import type { Order, Sort } from '../components/DataTable';

export const PAGE = 50;
export const MAX_OFFSET = 10_000;

export function offsetOf(q: URLSearchParams): number {
  const n = Number(q.get('offset') ?? '0');
  if (!Number.isInteger(n) || n < 0) return 0;
  return Math.min(n, MAX_OFFSET);
}

export function sortOf(q: URLSearchParams, allowed: readonly string[], fallback: Sort): Sort {
  const key = q.get('sort');
  const order = q.get('order');
  return {
    key: key !== null && allowed.includes(key) ? key : fallback.key,
    order: order === 'asc' || order === 'desc' ? (order as Order) : fallback.order,
  };
}

/** One of `allowed`, or null. */
export function oneOf<T extends string>(v: string | null, allowed: readonly T[]): T | null {
  return v !== null && (allowed as readonly string[]).includes(v) ? (v as T) : null;
}

/** The query keys a sort writes: none for the default. */
export function sortQuery(s: Sort, fallback: Sort): { sort: string | null; order: string | null } {
  return s.key === fallback.key && s.order === fallback.order
    ? { sort: null, order: null }
    : { sort: s.key, order: s.order };
}
