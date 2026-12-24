// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which pass this browser may use, and which it may keep: one answer for both.

import { same } from './codec';
import { decodeSigned } from './passkey';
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

export function mayUse(me: Pick<Me, 'pass' | 'outs' | 'session'>, { outs, browser }: SignIn): boolean {
  if (me.outs !== outs) return false;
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
