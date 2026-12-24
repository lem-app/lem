// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which pass this browser may use, and which it may keep: one answer for both.

import { decodeSigned } from './passkey';
import { passIn } from './statements';
import type { Me } from './store';
import type { BrowserTrust } from './trust';

export interface SignIn {
  // How many sign-outs came before it.
  outs: string;
  browser: BrowserTrust;
}

export function mayUse(me: Pick<Me, 'pass' | 'outs' | 'session'>, { outs, browser }: SignIn): boolean {
  if (me.outs !== outs) return false;
  if (browser.is === 'trusted') return me.session == null || me.session === browser.session;
  return me.session === browser.session && passIn(decodeSigned(me.pass).statement).notAfter <= browser.endsAt;
}
