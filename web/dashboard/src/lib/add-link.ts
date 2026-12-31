// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine's own link to be added: /add#k=<base64url(rid ‖ secret)>. The secret opens the
// machine's first message and authenticates the reply, so it never reaches a server: the fragment
// is moved to this tab's storage and out of the address before the page sends any request, so no
// request line, Referer or sign-in return carries it. It stays in this tab, across a sign-in, until
// the machine is added or the link is done.

import { decodeBase64Url } from '@lem/runtime/lem-protocol.js';

export const ADD_PATH = '/add';
export const GAVE_UP = 'You did not sign in. Nothing was added.';
const KEY = 'lem.add';
const VALUE_RE = /^[A-Za-z0-9_-]{43}$/;

export function captureAddLink(
  loc: Pick<Location, 'pathname' | 'hash'>,
  hist: Pick<History, 'replaceState'>,
  store: Pick<Storage, 'setItem'> | null,
): boolean {
  if (loc.pathname !== ADD_PATH || loc.hash === '') return false;
  const m = /^#k=(.*)$/.exec(loc.hash);
  let kept = false;
  try {
    if (m?.[1] !== undefined && VALUE_RE.test(m[1])) {
      store?.setItem(KEY, m[1]);
      kept = store !== null;
    }
  } catch {
    // No storage: the page asks for the link again.
  }
  // Whatever the fragment held, it leaves the address.
  hist.replaceState(null, '', ADD_PATH);
  return kept;
}

export function addLink(
  store: Pick<Storage, 'getItem'> | null,
): { rid: Uint8Array; secret: Uint8Array } | null {
  let v: string | null;
  try {
    v = store?.getItem(KEY) ?? null;
  } catch {
    return null;
  }
  if (v === null || !VALUE_RE.test(v)) return null;
  let b: Uint8Array;
  try {
    b = decodeBase64Url(v);
  } catch {
    return null;
  }
  return b.length === 32 ? { rid: b.slice(0, 16), secret: b.slice(16) } : null;
}

export function forgetAddLink(store: Pick<Storage, 'removeItem'> | null): void {
  try {
    store?.removeItem(KEY);
  } catch {
    // Nothing kept.
  }
}
