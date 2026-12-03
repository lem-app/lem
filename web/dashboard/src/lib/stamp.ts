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
