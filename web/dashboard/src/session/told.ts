// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MeResponse } from '@/api/types';
import type { BrowserTrust, Trusting } from '@/lock/trust';
import { endOf } from './trust';

type Session = Pick<MeResponse, 'session_id' | 'short_session'>;

function said(s: Session, unnamed: string, asked: number): BrowserTrust {
  const session = s.session_id ?? unnamed;
  const end = endOf(s);
  return end === null
    ? { session, asked, is: 'trusted' }
    : { session, asked, is: 'short', endsAt: Math.floor(end / 1000) };
}

/** What Lock goes by, for as long as one page is signed in. */
export class ToldTrust implements Trusting {
  private last: BrowserTrust;
  // Without a name of its own no later page may take the sign-in for this one.
  private readonly unnamed = crypto.randomUUID();
  private readonly watchers = new Set<() => void>();

  // asked: when the session was asked for, in Unix milliseconds.
  constructor(session: Session, asked: number) {
    this.last = said(session, this.unnamed, asked);
  }

  now(): BrowserTrust {
    return this.last;
  }

  watch(fn: () => void): () => void {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  // The session read again: the person may have changed their answer, or signed in anew.
  tell(session: Session, asked: number): void {
    const was = this.last;
    this.last = said(session, this.unnamed, asked);
    if (JSON.stringify({ ...was, asked }) === JSON.stringify(this.last)) return;
    for (const fn of [...this.watchers]) fn();
  }
}
