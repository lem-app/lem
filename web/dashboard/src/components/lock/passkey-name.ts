// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MeResponse } from '@/api/types';
import { plain } from '@/lib/sharing';

// With its date: a password manager lists the passkeys of an old lock and of a new one side by side.
export function passkeyName(user: MeResponse['user'], now = new Date()): string {
  const day = now.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return `${plain(user.email ?? user.name, 64) || 'Lem'}, ${day}`;
}
