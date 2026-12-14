// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Grows only, across the page: a read stamped before a tab was adopted must not drop that tab.
let last = 0;

export function stamp(): number {
  return ++last;
}
