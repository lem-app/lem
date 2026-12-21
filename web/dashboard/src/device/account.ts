// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The account key, A: 32 random bytes per epoch, known to the account's browsers and to no server
// or machine. Each roster entry that starts an epoch, or adds a browser, boxes A to the box keys
// it names; a removal starts a new epoch, so a removed browser never learns the next A. A note on
// an entry (a browser's or machine's name, and when) is sealed under A so that only members read
// it, and signed with the entry so that nobody can change it.

import { bytesEqual } from '@lem/runtime/lem-protocol.js';
import { ascii, concat, isNameText, sha256, u32 } from './codec';
import { parseEntry, type RosterDevice, type RosterEntry } from './roster';

const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;
const BOX_INFO = 'lem-roster-box-v1';
const NOTE_INFO = 'lem-roster-note-v1';
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

function domain(tag: string): Uint8Array {
  return concat([ascii(tag), new Uint8Array([0])]);
}

// The browser's box key: made with its signing key, never exportable.
export async function newBoxKey(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(ECDH, false, ['deriveBits']);
}

export async function boxPublic(k: CryptoKeyPair): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey));
}

async function boxAead(z: Uint8Array, ep: Uint8Array, rp: Uint8Array, info: Uint8Array) {
  const hk = await crypto.subtle.importKey('raw', z, 'HKDF', false, ['deriveBits']);
  const okm = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: concat([ep, rp]), info },
      hk,
      44 * 8,
    ),
  );
  const key = await crypto.subtle.importKey('raw', okm.slice(0, 32), 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
  return { key, iv: okm.slice(32, 44) };
}

function boxInfo(root: Uint8Array, epoch: number, to: Uint8Array): Uint8Array {
  return concat([domain(BOX_INFO), root, u32(epoch), to]);
}

// A sealed to the box key of `to`: ep[65] ‖ AES-256-GCM, as app.discover seals its answer.
export async function sealBox(
  a: Uint8Array,
  to: RosterDevice,
  root: Uint8Array,
  epoch: number,
): Promise<{ to: Uint8Array; sealed: Uint8Array }> {
  const dk = await sha256(to.sig);
  const e = await crypto.subtle.generateKey(ECDH, true, ['deriveBits']);
  const ep = new Uint8Array(await crypto.subtle.exportKey('raw', e.publicKey));
  const r = await crypto.subtle.importKey('raw', to.box, ECDH, false, []);
  const z = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: r }, e.privateKey, 256));
  const { key, iv } = await boxAead(z, ep, to.box, boxInfo(root, epoch, dk));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, a));
  return { to: dk, sealed: concat([ep, ct]) };
}

export async function openBox(
  box: CryptoKeyPair,
  dk: Uint8Array,
  sealed: Uint8Array,
  root: Uint8Array,
  epoch: number,
): Promise<Uint8Array> {
  if (sealed.length < 65 + 16) throw new Error('box too short');
  const ep = sealed.slice(0, 65);
  const e = await crypto.subtle.importKey('raw', ep, ECDH, false, []);
  const z = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: e }, box.privateKey, 256));
  const { key, iv } = await boxAead(z, ep, await boxPublic(box), boxInfo(root, epoch, dk));
  const a = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, sealed.slice(65)));
  if (a.length !== 32) throw new Error('not an account key');
  return a;
}

async function noteKey(a: Uint8Array, root: Uint8Array, seq: number, use: KeyUsage): Promise<CryptoKey> {
  const hk = await crypto.subtle.importKey('raw', a, 'HKDF', false, ['deriveBits']);
  const k = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: root, info: concat([domain(NOTE_INFO), u32(seq)]) },
    hk,
    256,
  );
  return crypto.subtle.importKey('raw', k, 'AES-GCM', false, [use]);
}

// What a note says: the name of the browser or machine an entry adds, and when it was written.
export interface Note {
  name?: string;
  at: number;
}

// Every note's plaintext is this long, padded with spaces, which JSON reads past: the control
// plane stores the sealed note and would otherwise learn the length of each name.
export const NOTE_PLAIN_BYTES = 256;

// A name that is not one a browser shows is left out, and so is one that would not fit.
export async function sealNote(a: Uint8Array, root: Uint8Array, seq: number, n: Note): Promise<Uint8Array> {
  const named = n.name !== undefined && isNameText(n.name);
  let text = enc.encode(JSON.stringify(named ? n : { at: n.at }));
  if (text.length > NOTE_PLAIN_BYTES) text = enc.encode(JSON.stringify({ at: n.at }));
  return sealNoteText(a, root, seq, text);
}

// The plaintext as given, padded: sealNote's checks are the writer's, and a reader checks again.
export async function sealNoteText(
  a: Uint8Array,
  root: Uint8Array,
  seq: number,
  text: Uint8Array,
): Promise<Uint8Array> {
  const plain = new Uint8Array(Math.max(NOTE_PLAIN_BYTES, text.length)).fill(0x20);
  plain.set(text);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await noteKey(a, root, seq, 'encrypt');
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  return concat([iv, ct]);
}

// Null when it does not open or is not a note: a member's word, but read as plain text only.
export async function openNote(
  a: Uint8Array,
  root: Uint8Array,
  seq: number,
  sealed: Uint8Array,
): Promise<Note | null> {
  try {
    const key = await noteKey(a, root, seq, 'decrypt');
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: sealed.slice(0, 12) },
      key,
      sealed.slice(12),
    );
    const v: unknown = JSON.parse(dec.decode(pt));
    if (typeof v !== 'object' || v === null) return null;
    const o = v as Record<string, unknown>;
    if (typeof o.at !== 'number' || !Number.isFinite(o.at)) return null;
    // A member's word, but checked as every name is: bounded, and no format characters that
    // would make it read as another.
    const name = typeof o.name === 'string' && isNameText(o.name) ? o.name : undefined;
    return { at: o.at, ...(name === undefined ? {} : { name }) };
  } catch {
    return null;
  }
}

// The account keys this browser can open from a chain, by epoch: each box addressed to it.
export async function accountKeys(
  entries: readonly string[],
  me: { dk: Uint8Array; box?: CryptoKeyPair },
): Promise<Map<number, Uint8Array>> {
  const out = new Map<number, Uint8Array>();
  if (me.box === undefined) return out;
  for (const text of entries) {
    const e = parseEntry(text);
    if (out.has(e.epoch)) continue;
    const mine = e.boxes.find((x) => bytesEqual(x.to, me.dk));
    if (mine === undefined) continue;
    try {
      out.set(e.epoch, await openBox(me.box, me.dk, mine.sealed, e.root, e.epoch));
    } catch {
      // A box that does not open is a member's mistake; the epoch stays unknown here.
    }
  }
  return out;
}

// The boxes of a new or the same A for each of to.
export async function boxesFor(
  a: Uint8Array,
  to: readonly RosterDevice[],
  root: Uint8Array,
  epoch: number,
): Promise<RosterEntry['boxes']> {
  const out: RosterEntry['boxes'] = [];
  for (const d of to) out.push(await sealBox(a, d, root, epoch));
  return out;
}

export function newAccountKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}
