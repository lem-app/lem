// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MeResponse } from '@/api/types';
import type { BrowserTrust, Trusting } from '@/lock/trust';
import { trustOf } from './trust';

type Session = Pick<MeResponse, 'session_id' | 'short_session'>;

function said(s: Session): BrowserTrust {
  // Without a name of its own no later page may take the sign-in for this one.
  const session = s.session_id ?? crypto.randomUUID();
  const t = trustOf(s);
  return t.trusted
    ? { session, is: 'trusted' }
    : { session, is: 'short', endsAt: Math.floor(t.endsAt / 1000) };
}

/** What Lock goes by, for as long as one page is signed in. */
export class ToldTrust implements Trusting {
  private last: BrowserTrust;
  private readonly watchers = new Set<() => void>();

  constructor(session: Session) {
    this.last = said(session);
  }

  now(): BrowserTrust {
    return this.last;
  }

  watch(fn: () => void): () => void {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  // The session read again, once the person has changed their answer.
  tell(session: Session): void {
    this.last = said(session);
    for (const fn of [...this.watchers]) fn();
  }
}
