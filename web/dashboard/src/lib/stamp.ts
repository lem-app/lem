// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * A counter that only grows, shared by the page: an inventory read takes a
 * stamp when it starts, a tab adopted from the workspace document takes one
 * when it is adopted, and "this read was made after that tab came" is a
 * comparison of the two (runtime/workspace.ts reconcile).
 */
let last = 0;

export function stamp(): number {
  return ++last;
}
