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

/**
 * The tab's key and what it signs (ADR-0014 §4.1, §5.2): an ECDSA P-256
 * pair made for each open, its private half not extractable, so script on
 * the t origin can sign with it and nothing can export it. jkt is the
 * public key's RFC 7638 thumbprint (SHA-256, base64url). A signature is the
 * IEEE P1363 form WebCrypto makes (r ‖ s, 64 bytes), over a UTF-8 string of
 * LF-joined fields, no trailing LF: "lem-tab/1 <purpose>", the t origin,
 * then the purpose's own fields. Nothing here posts anything anywhere.
 */

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { TabJwk } from '@/api/types';

export type Purpose = 'session' | 'token' | 'connect' | 'socket' | 'revoke';

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;

/** n random bytes, base64url. */
export function randomB64(n: number): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(n)));
}

/** The string a purpose's signature covers. A field holding LF would make
 * two strings sign alike: refused. */
export function signedString(purpose: Purpose, origin: string, fields: readonly string[]): string {
  for (const f of [origin, ...fields]) if (f.includes('\n')) throw new Error('a signed field holds LF');
  return [`lem-tab/1 ${purpose}`, origin, ...fields].join('\n');
}

/** A new key for one open: the private half can sign, never be exported. */
export function newKey(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(ALG, false, ['sign', 'verify']);
}

/** The public key as the CP takes it: kty, crv, x, y and nothing else. */
export async function publicJwk(pub: CryptoKey): Promise<TabJwk> {
  const j = await crypto.subtle.exportKey('jwk', pub);
  if (j.kty !== 'EC' || j.crv !== 'P-256' || typeof j.x !== 'string' || typeof j.y !== 'string' || 'd' in j)
    throw new Error('not a P-256 public key');
  return { kty: j.kty, crv: j.crv, x: j.x, y: j.y };
}

/** RFC 7638: SHA-256 over the required members in lexicographic order. */
export async function thumbprint(jwk: TabJwk): Promise<Uint8Array> {
  const canon = `{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}","y":"${jwk.y}"}`;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canon)));
}

/** The open's binding, b = base64url(SHA-256(o ‖ jkt)), o and jkt as bytes. */
export async function binding(o: string, jkt: string): Promise<string> {
  const a = decodeBase64Url(o);
  const b = decodeBase64Url(jkt);
  const m = new Uint8Array(a.length + b.length);
  m.set(a, 0);
  m.set(b, a.length);
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', m)));
}

/** base64url(SHA-256(the code's bytes)): what the exchange signs. */
export async function codeHash(code: string): Promise<string> {
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', decodeBase64Url(code))));
}

/** The key's signature for purpose, base64url of its 64 bytes. */
export async function sign(
  key: CryptoKey,
  purpose: Purpose,
  origin: string,
  fields: readonly string[],
): Promise<string> {
  const msg = new TextEncoder().encode(signedString(purpose, origin, fields));
  const sig = new Uint8Array(await crypto.subtle.sign(SIG, key, msg));
  if (sig.length !== 64) throw new Error('not a P1363 signature');
  return encodeBase64Url(sig);
}
