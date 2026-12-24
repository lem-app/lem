// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// How long a pass may last here, and which one may be used, by whether the person trusts this browser.
// That one is short is also noted in this browser: for its other pages, and so that the next sign-in here
// finds what this one could not clear.

import { decodeSigned } from './passkey';
import { MAX_LIFE } from './state';
import { passIn, SHORT_LIFE } from './statements';
import type { Me } from './store';

// session: this sign-in's own, which no other has.
export type BrowserTrust = { session: string } & (
  | { is: 'trusted' }
  // endsAt: when the sign-in does, in Unix seconds.
  | { is: 'short'; endsAt: number }
);

export interface Trusting {
  now(): BrowserTrust;
  watch(fn: () => void): () => void;
}

export interface Term {
  // In whole Unix seconds. A machine refuses a pass from more than two minutes ahead of its own clock, so
  // give a time a few minutes ago: a browser whose clock is that much fast is then not refused everywhere.
  from: number;
  until: number;
}

export const passEnd = (t: BrowserTrust, from: number): number =>
  t.is === 'trusted' ? from + MAX_LIFE : Math.min(from + SHORT_LIFE, t.endsAt);

export const boundTo = (term: Term, t: BrowserTrust): string | null =>
  term.until - term.from > SHORT_LIFE ? null : t.session;

type Held = Pick<Me, 'pass' | 'session'>;

export function mayUse(me: Held, t: BrowserTrust): boolean {
  if (t.is === 'trusted') return me.session == null || me.session === t.session;
  return me.session === t.session && passIn(decodeSigned(me.pass).statement).notAfter <= t.endsAt;
}

const SHORT = 'lem.lock-short.v1:';
const LEFT = 'lem.lock-left.v1:';

interface Note {
  session: string;
  endsAt: number;
}

function noted(account: string): Note | null {
  try {
    const [session, end] = (localStorage.getItem(SHORT + account) ?? '').split(' ');
    const endsAt = Number(end);
    return session && Number.isSafeInteger(endsAt) ? { session, endsAt } : null;
  } catch {
    return null;
  }
}

// Another page of this browser may have heard first that it is not trusted.
export function trustNow(account: string, told: BrowserTrust): BrowserTrust {
  const note = noted(account);
  return note === null || told.is === 'short'
    ? told
    : { is: 'short', session: told.session, endsAt: note.endsAt };
}

// True where this sign-in was not known for a short one.
export function noteTrust(account: string, t: BrowserTrust): boolean {
  const was = noted(account);
  try {
    if (t.is === 'trusted') localStorage.removeItem(SHORT + account);
    if (t.is === 'short') localStorage.setItem(SHORT + account, `${t.session} ${t.endsAt}`);
  } catch {
    // A pass names its sign-in itself. Only the clearing hangs on the note.
  }
  return t.is === 'short' && was?.session !== t.session;
}

const withKey = (prefix: string): string[] =>
  Object.keys(localStorage)
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length));

// The accounts whose short sign-in here was another than this one. Each stays among them until cleared().
export function leftOver(session: string | null): string[] {
  try {
    for (const account of withKey(SHORT)) {
      if (session !== null && noted(account)?.session === session) continue;
      localStorage.setItem(LEFT + account, '1');
      localStorage.removeItem(SHORT + account);
    }
    return withKey(LEFT);
  } catch {
    return [];
  }
}

export const cleared = (account: string): void => localStorage.removeItem(LEFT + account);
