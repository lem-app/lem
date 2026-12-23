// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MeResponse } from '@/api/types';
import type { BrowserTrust, Trusting } from '@/lock/trust';
import { trustOf, type Trust } from './trust';

type Session = Pick<MeResponse, 'session_id' | 'short_session'>;

function said(s: Session, unnamed: string): BrowserTrust {
  const session = s.session_id ?? unnamed;
  const t = trustOf(s);
  return t.trusted
    ? { session, is: 'trusted' }
    : { session, is: 'short', endsAt: Math.floor(t.endsAt / 1000) };
}

/** What Lock goes by, for as long as one page is signed in. */
export class ToldTrust implements Trusting {
  trust: Trust;
  private last: BrowserTrust;
  // Without a name of its own no later page may take the sign-in for this one.
  private readonly unnamed = crypto.randomUUID();
  private readonly watchers = new Set<() => void>();

  constructor(session: Session) {
    this.trust = trustOf(session);
    this.last = said(session, this.unnamed);
  }

  now(): BrowserTrust {
    return this.last;
  }

  watch(fn: () => void): () => void {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  // The session read again: the person may have changed their answer, or signed in anew.
  tell(session: Session): void {
    const was = JSON.stringify(this.last);
    this.trust = trustOf(session);
    this.last = said(session, this.unnamed);
    if (JSON.stringify(this.last) === was) return;
    for (const fn of [...this.watchers]) fn();
  }
}
