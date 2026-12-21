// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the dashboard hands a resource's own tab so it can connect with a key of its own: the
// browser's signature over that one resource, and the roster the browser signed under. It goes
// through the fragment of a URL the control plane made, so it is sealed with a secret only the two
// pages saw (n): the control plane can neither read a grant into a tab nor swap one for another.

import { decodeBase64Url, encodeBase64Url, encodeDomain, encodeStr16 } from '@lem/runtime/lem-protocol.js';
import { concat, exact, u32, u64 } from './codec';

export const GRANT_LEN = 176;
export const MAX_GRANT_ENTRIES = 32;

export interface TabGrant {
  sig: Uint8Array;
  notAfterMs: number;
  dk: Uint8Array;
  seq: number;
  head: Uint8Array;
  // The machine's key and its version, as the browser pinned them (base64url of 32 bytes).
  machinePub: string;
  keyVersion: number;
  // The browser's roster, first entry first, each text as signed.
  entries: string[];
}

// sig[64] ‖ u64 not_after_ms ‖ dk[32] ‖ u32 roster_seq ‖ head[32] ‖ machine key[32] ‖ u32 key_version
export function packGrant(g: Omit<TabGrant, 'entries'>): Uint8Array {
  return concat([
    exact(g.sig, 64, 'signature'),
    u64(g.notAfterMs),
    exact(g.dk, 32, 'dk'),
    u32(g.seq),
    exact(g.head, 32, 'roster head'),
    exact(decodeBase64Url(g.machinePub), 32, 'machine key'),
    u32(g.keyVersion),
  ]);
}

export function unpackGrant(d: Uint8Array, entries: string[]): TabGrant | null {
  if (d.length !== GRANT_LEN) return null;
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const notAfter = v.getBigUint64(64);
  const keyVersion = v.getUint32(172);
  if (notAfter > BigInt(Number.MAX_SAFE_INTEGER) || keyVersion < 1) return null;
  return {
    sig: d.slice(0, 64),
    notAfterMs: Number(notAfter),
    dk: d.slice(72, 104),
    seq: v.getUint32(104),
    head: d.slice(108, 140),
    machinePub: encodeBase64Url(d.slice(140, 172)),
    keyVersion,
    entries,
  };
}

export function rosterBytes(entries: readonly string[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(entries));
}

// A JSON array of 1 to 32 strings, or null.
export function parseEntries(r: Uint8Array): string[] | null {
  try {
    const v: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(r));
    if (!Array.isArray(v) || v.length < 1 || v.length > MAX_GRANT_ENTRIES) return null;
    return v.every((e) => typeof e === 'string') ? (v as string[]) : null;
  } catch {
    return null;
  }
}

function macInput(d: Uint8Array, r: Uint8Array): Uint8Array {
  return concat([encodeDomain('lem-tab-grant-v1'), d, r]);
}

function macKey(n: Uint8Array, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', exact(n, 32, 'n'), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

export async function grantMac(n: Uint8Array, d: Uint8Array, r: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await macKey(n, 'sign'), macInput(d, r)));
}

export async function grantMacOk(
  n: Uint8Array,
  d: Uint8Array,
  r: Uint8Array,
  m: Uint8Array,
): Promise<boolean> {
  return crypto.subtle.verify('HMAC', await macKey(n, 'verify'), m, macInput(d, r));
}

// The land fragment's members that carry a grant, sealed with n.
export async function grantMembers(d: Uint8Array, entries: readonly string[], n: string): Promise<string> {
  const r = rosterBytes(entries);
  const m = await grantMac(decodeBase64Url(n), d, r);
  return `&d=${encodeBase64Url(d)}&r=${encodeBase64Url(r)}&m=${encodeBase64Url(m)}`;
}

// What a tab's answer carries in place of the browser's own key: the browser's signature, and what
// the machine needs to rebuild what it signed (the tab's key, o, the tab's origin).
// sig[64] ‖ u64 not_after_ms ‖ tab key[65] ‖ o[32] ‖ str16 t_origin
export function delegationBlob(
  g: Pick<TabGrant, 'sig' | 'notAfterMs'>,
  tabPub: Uint8Array,
  o: Uint8Array,
  tOrigin: string,
): Uint8Array {
  return concat([
    exact(g.sig, 64, 'signature'),
    u64(g.notAfterMs),
    exact(tabPub, 65, 'tab key'),
    exact(o, 32, 'o'),
    encodeStr16(tOrigin),
  ]);
}

// The uncompressed point of a P-256 public JWK.
export function jwkPoint(jwk: { x: string; y: string }): Uint8Array {
  return concat([
    Uint8Array.of(0x04),
    exact(decodeBase64Url(jwk.x), 32, 'x'),
    exact(decodeBase64Url(jwk.y), 32, 'y'),
  ]);
}
