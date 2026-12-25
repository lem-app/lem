// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which pass this browser may use, and which it may keep: one answer for both.

import { LockError, same } from './codec';
import { decodeSigned } from './passkey';
import { verifyPass, type State } from './state';
import { passIn, SHORT_LIFE } from './statements';
import type { Me } from './store';
import type { BrowserTrust } from './trust';

// This browser's own key.
export type Mine = Pick<Me, 'key' | 'browserKey'>;

export interface SignIn {
  // How many sign-outs came before it.
  outs: string;
  browser: BrowserTrust;
}

const termOf = (pass: Uint8Array) => passIn(decodeSigned(pass).statement);

/** now: null for a page that is closed. */
export function mayUse(me: Pick<Me, 'pass' | 'outs' | 'session'>, now: SignIn | null): boolean {
  if (now === null || me.outs !== now.outs) return false;
  const { browser } = now;
  if (browser.is === 'trusted') return me.session == null || me.session === browser.session;
  return me.session === browser.session && termOf(me.pass).notAfter <= browser.endsAt;
}

/** The pass that was signed in this sign-in, which one that is no longer than a short one is bound to. Null
 * where it is for another key than mine: another tab's touch may have brought that one. */
export function passFor(mine: Mine, signed: Uint8Array, { outs, browser }: SignIn): Me | null {
  const { browserKey, issuedAt, notAfter } = termOf(signed);
  if (!same(browserKey, mine.browserKey)) return null;
  const session = notAfter - issuedAt > SHORT_LIFE ? null : browser.session;
  return { key: mine.key, browserKey: mine.browserKey, pass: signed, outs, session };
}

/** on: the state it has to be good on. Null for one that comes with a Change on its way, which may end every
 * pass before it and which no machine has taken yet. now: asked last, for the person may sign out meanwhile. */
export async function mayKeep(
  me: Me,
  on: State | null,
  at: number,
  now: () => SignIn | null,
): Promise<boolean> {
  try {
    if (on !== null) await verifyPass(on, me.pass, at);
  } catch (e) {
    if (e instanceof LockError) return false;
    throw e;
  }
  return mayUse(me, now());
}
