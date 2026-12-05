// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// The admin access token. lem-control makes a new one each time it starts
// and writes it where only the lem-admin group reads it; every API request
// carries it as `Lem-Admin: <token>`, which keeps other programs on the
// operator's computer (that can reach the forwarded port) out.
//
// It lives in memory and in this tab's sessionStorage, nowhere else: never
// in a URL, a title, the page's text or a log.

import { useSyncExternalStore } from 'react';

export const TOKEN_KEY = 'lem-admin-token';

/** Why the prompt shows: no token yet, or the stored one was refused. */
export type TokenState = { token: string | null; expired: boolean };

/** A token as lem-control writes it is base64url; anything outside
 * printable ASCII cannot be one, nor be sent as a header. */
export function plausibleToken(t: string): boolean {
  return /^[\x21-\x7e]{1,512}$/.test(t);
}

export class TokenStore {
  private state: TokenState;
  private readonly listeners = new Set<() => void>();
  private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;

  constructor(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null) {
    this.storage = storage;
    let token: string | null = null;
    try {
      token = storage?.getItem(TOKEN_KEY) ?? null;
    } catch {
      // storage refused (a privacy mode): memory only
    }
    this.state = { token: token !== null && plausibleToken(token) ? token : null, expired: false };
  }

  get(): string | null {
    return this.state.token;
  }

  snapshot = (): TokenState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  set(token: string): void {
    try {
      this.storage?.setItem(TOKEN_KEY, token);
    } catch {
      // memory only
    }
    this.update({ token, expired: false });
  }

  /** Forgets the token. `expired`: the control plane refused it. */
  clear(expired = false): void {
    try {
      this.storage?.removeItem(TOKEN_KEY);
    } catch {
      // nothing stored
    }
    this.update({ token: null, expired });
  }

  /** The control plane refused `token`: forget it, unless a newer one has
   * been pasted meanwhile. */
  refused(token: string): void {
    if (this.state.token === token) this.clear(true);
  }

  private update(s: TokenState): void {
    this.state = s;
    for (const fn of this.listeners) fn();
  }
}

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** The page's one store. */
export const tokens = new TokenStore(sessionStore());

export function useTokenState(store: TokenStore): TokenState {
  return useSyncExternalStore(store.subscribe, store.snapshot);
}
