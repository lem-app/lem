// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// How long a pass may last here, by whether the person trusts this browser. That one is short is also noted
// in this browser: for its other pages, and so that the next sign-in here finds what this one could not clear.

import { keysFrom, mustWrite, read, write } from './local';
import { MAX_LIFE } from './state';
import { SHORT_LIFE } from './statements';

// session: this sign-in's own, which no other has.
// asked: when the page asked for the answer that says so, in Unix milliseconds.
export type BrowserTrust = { session: string; asked: number } & (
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

const SHORT = 'lem.lock-short.v1:';
const LEFT = 'lem.lock-left.v1:';
const CLEAR = 'clear';
const OWED = 'lem.untrust.v1';

interface Note {
  session: string;
  endsAt: number;
  asked: number;
  // What was kept from before this sign-in was short is gone.
  isClear: boolean;
}

const noteOf = ({ session, endsAt, asked, isClear }: Note): string =>
  [session, endsAt, asked, ...(isClear ? [CLEAR] : [])].join(' ');

const noted = (account: string): Note | null =>
  read(SHORT + account, null, (text) => {
    const [session, end, asked, clear] = (text ?? '').split(' ');
    const endsAt = Number(end);
    return session && Number.isSafeInteger(endsAt)
      ? { session, endsAt, asked: Number(asked) || 0, isClear: clear === CLEAR }
      : null;
  });

// Another page of this browser may have heard first that it is not trusted.
export function trustNow(account: string, told: BrowserTrust): BrowserTrust {
  const note = noted(account);
  return note === null || told.is === 'short'
    ? told
    : { is: 'short', session: told.session, asked: told.asked, endsAt: note.endsAt };
}

// The sign-in whose person pressed Stop trusting, until the control plane has been heard to take that. Every page
// goes by it meanwhile, whatever the control plane says of the sign-in.
export const oweUntrust = (session: string): boolean => write(OWED, session);
export const owesUntrust = (session: string): boolean => read(OWED, false, (owed) => owed === session);
export function untrustHeard(session: string): void {
  if (owesUntrust(session)) mustWrite(OWED, null);
}

// True while something may be kept from before this sign-in was short.
export function noteTrust(account: string, t: BrowserTrust): boolean {
  const was = noted(account);
  const isClear = t.is === 'short' && was?.session === t.session && was.isClear;
  const asked = Math.max(t.asked, was?.asked ?? 0);
  try {
    if (t.is === 'short') mustWrite(SHORT + account, noteOf({ ...t, asked, isClear }));
    // An answer from before the note is not one that the person trusts this browser again.
    else if (t.asked === asked && !owesUntrust(t.session)) mustWrite(SHORT + account, null);
  } catch {
    // A pass names its sign-in itself. Only the clearing hangs on the note.
  }
  return !isClear;
}

// Only once it is gone from the disk: a page that ends before that leaves it to the next.
export function noteClear(account: string): void {
  const note = noted(account);
  if (note !== null) write(SHORT + account, noteOf({ ...note, isClear: true }));
}

// A page that comes back from the back/forward cache was told of nothing meanwhile.
export function watchReturn(fn: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const back = (e: PageTransitionEvent) => {
    if (e.persisted) fn();
  };
  window.addEventListener('pageshow', back);
  return () => window.removeEventListener('pageshow', back);
}

const withKey = (prefix: string): string[] => keysFrom(prefix).map((k) => k.slice(prefix.length));

// The accounts whose short sign-in here was another than this one. Each stays among them until cleared().
export function leftOver(session: string | null): string[] {
  try {
    for (const account of withKey(SHORT)) {
      if (session !== null && noted(account)?.session === session) continue;
      mustWrite(LEFT + account, '1');
      mustWrite(SHORT + account, null);
    }
    return withKey(LEFT);
  } catch {
    return [];
  }
}

export const cleared = (account: string): void => mustWrite(LEFT + account, null);
