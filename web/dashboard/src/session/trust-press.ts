// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// "It's my device", pressed too long after the sign-in: the press waits in this tab while the person signs
// in again for it, and counts once, for that sign-in alone.

import type { MeResponse } from '@/api/types';

export type PressedFor = 'lock-on' | 'add-passkey';

type Session = Pick<MeResponse, 'session_id' | 'can_trust'>;

const KEY = 'lem.trust-press.v1';
const GOOD_MS = 10 * 60_000;

// False: nothing here would remember it, so signing in again would come to nothing.
export function keepPress(tab: Storage | null, session: Session, what: PressedFor): boolean {
  if (tab === null || session.session_id === undefined) return false;
  try {
    tab.setItem(KEY, `${what} ${session.session_id} ${Date.now()}`);
    return true;
  } catch {
    return false;
  }
}

// Whoever turned back before signing in again finds that nothing may be trusted yet, and the press gone.
export function takePress(tab: Storage | null, session: Session): PressedFor | null {
  try {
    const [what, id, at] = (tab?.getItem(KEY) ?? '').split(' ');
    tab?.removeItem(KEY);
    const age = Date.now() - Number(at);
    if (id !== session.session_id || session.can_trust !== true || !(age >= 0 && age < GOOD_MS)) return null;
    return what === 'lock-on' || what === 'add-passkey' ? what : null;
  } catch {
    return null;
  }
}
