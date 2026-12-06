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

/** Test fixtures for sharing: shares, and names a hostile party would pick. */

import type { ShareItem } from '@/api/types';

export const SHR = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
export const TRM = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
export const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_w';

/** Markup, a right-to-left override and a control character. */
export const HOSTILE = {
  markup: '<img src=x onerror="window.pwned=1">',
  rtl: 'Bob\u202Efdp.exe',
  long: `M${'a'.repeat(300)}llory`,
};

export function share(over: Partial<ShareItem> = {}): ShareItem {
  return {
    id: SHR,
    machine_id: 'm_1',
    machine_alias: 'laptop',
    resource: TRM,
    resource_label: 'build',
    role: 'terminal.viewer',
    state: 'invited',
    lifetime: 7 * 86400,
    created_at: 0,
    invite_expires_at: Date.now() + 5 * 86400_000,
    owner_id: 'u_1',
    owner_name: 'Ada',
    owner_provider: 'Google',
    ...over,
  };
}

/** A share with an index in its ID. */
export function shareN(i: number, over: Partial<ShareItem> = {}): ShareItem {
  return share({
    id: `${SHR.slice(0, -2)}${String(i)
      .padStart(2, '0')
      .replace(/[ILOU]/g, '0')}`,
    ...over,
  });
}
