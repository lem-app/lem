// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MeResponse } from '@/api/types';
import { plain } from '@/lib/sharing';

type User = MeResponse['user'];

// What an authenticator or a browser may cut a name to, in bytes.
const MOST = 64;
const bytes = (s: string): number => new TextEncoder().encode(s).length;

// The account gives way, never the rest: that is what tells two passkeys of one account apart.
function withAccount(user: User, rest: number): string {
  const who = plain(user.email ?? user.name) || 'Lem';
  if (bytes(who) <= MOST - rest) return who;
  const letters = [...who];
  while (letters.length > 0 && bytes(`${letters.join('')}…`) > MOST - rest) letters.pop();
  return `${letters.join('')}…`;
}

// With when it was made: a password manager lists the passkeys of an old lock and of a new one side by side.
export function passkeyName(user: User, now = new Date()): string {
  const made = `, ${now.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  return withAccount(user, bytes(made)) + made;
}

// For the passkeys of a lock that was turned off. at: when, in Unix seconds, if it is known.
export function oldPasskeyName(user: User, at: number | null): string {
  const day =
    at === null ? '' : ` ${new Date(at * 1000).toLocaleDateString(undefined, { dateStyle: 'medium' })}`;
  const old = `Old: Lock turned off${day}, `;
  return old + withAccount(user, bytes(old));
}
