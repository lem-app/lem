// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The account's roster of browsers: a chain of entries, the first a browser adding itself, each
// later one a browser already on it adding another. Every entry is signed, so a chain may come
// from anywhere, the relay included: this page takes one only when every link of it checks out,
// and refuses rather than skips an entry it does not understand, so a chain is never read as
// other than it is.

import { parseStrictJSON } from '@lem/runtime/lem-wire.js';
import {
  bytesEqual,
  decodeBase64Url,
  encodeBase64Url,
  encodeDomain,
  encodeStr16,
} from '@lem/runtime/lem-protocol.js';
import { concat, sha256, u16, u32, ZERO32, ZERO65 } from './codec';

export const MAX_MEMBERS = 32;
export const MAX_ENTRIES = 32;
const MAX_BOX_BYTES = 256;
const MAX_ENTRY_TEXT = 2048;

export class RosterError extends Error {
  constructor(why: string) {
    super(`roster refused: ${why}`);
  }
}

export interface RosterMember {
  sig: Uint8Array;
  box: Uint8Array;
  dk: Uint8Array;
}

export interface RosterHead {
  root: Uint8Array;
  seq: number;
  hash: Uint8Array;
  epoch: number;
  members: RosterMember[];
}

export interface RosterEntry {
  root: Uint8Array;
  seq: number;
  prev: Uint8Array;
  op: string;
  device: { sig: Uint8Array; box: Uint8Array };
  epoch: number;
  boxes: { to: Uint8Array; sealed: Uint8Array }[];
  by: Uint8Array;
  sig: Uint8Array;
}

const ENTRY_KEYS = ['root', 'seq', 'prev', 'op', 'device', 'epoch', 'boxes', 'by', 'sig'];

function refuse(why: string): never {
  throw new RosterError(why);
}

function exactKeys(o: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (typeof o !== 'object' || o === null || Array.isArray(o)) refuse(`${what} is not an object`);
  const r = o as Record<string, unknown>;
  const have = Object.keys(r);
  if (have.length !== keys.length || !keys.every((k) => Object.hasOwn(r, k)))
    refuse(`${what}: wrong members`);
  return r;
}

function bytes(v: unknown, n: number | null, what: string): Uint8Array {
  if (typeof v !== 'string') refuse(`${what} is not text`);
  let b: Uint8Array;
  try {
    b = decodeBase64Url(v);
  } catch {
    refuse(`${what} is not base64url`);
  }
  if (n !== null && b.length !== n) refuse(`${what}: ${b.length} bytes, want ${n}`);
  return b;
}

function u32Of(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 0xffffffff)
    refuse(`${what} out of range`);
  return v;
}

// One entry's JSON text, strictly: every member present, nothing else, every length exact.
export function parseEntry(text: string): RosterEntry {
  if (typeof text !== 'string' || text.length > MAX_ENTRY_TEXT || !/^\{[\x20-\x7e]+\}$/.test(text)) {
    refuse('not an entry text');
  }
  let v: unknown;
  try {
    v = parseStrictJSON(text, 3);
  } catch {
    refuse('not strict JSON');
  }
  const o = exactKeys(v, ENTRY_KEYS, 'entry');
  if (typeof o.op !== 'string') refuse('op is not text');
  const d = exactKeys(o.device, ['sig', 'box'], 'device');
  if (!Array.isArray(o.boxes) || o.boxes.length > MAX_MEMBERS) refuse('boxes');
  return {
    root: bytes(o.root, 32, 'root'),
    seq: u32Of(o.seq, 'seq'),
    prev: bytes(o.prev, 32, 'prev'),
    op: o.op,
    device: { sig: bytes(d.sig, 65, 'device sig'), box: bytes(d.box, 65, 'device box') },
    epoch: u32Of(o.epoch, 'epoch'),
    boxes: (o.boxes as unknown[]).map((x) => {
      const b = exactKeys(x, ['to', 'sealed'], 'box');
      return { to: bytes(b.to, 32, 'box to'), sealed: bytes(b.sealed, null, 'box sealed') };
    }),
    by: bytes(o.by, 32, 'by'),
    sig: bytes(o.sig, 64, 'sig'),
  };
}

// M: what the entry's signature covers, byte for byte the engine's encoder. A box is signed by
// the hash of what it seals.
export async function entryMessage(e: Omit<RosterEntry, 'sig'>): Promise<Uint8Array> {
  const boxes: Uint8Array[] = [];
  for (const x of e.boxes) boxes.push(concat([x.to, await sha256(x.sealed)]));
  return concat([
    encodeDomain('lem-roster-v1'),
    e.root,
    u32(e.seq),
    e.prev,
    encodeStr16(e.op),
    u16(1),
    e.device.sig,
    e.device.box,
    u32(e.epoch),
    u16(e.boxes.length),
    ...boxes,
    e.by,
  ]);
}

export async function entryHash(e: RosterEntry): Promise<Uint8Array> {
  return sha256(concat([await entryMessage(e), e.sig]));
}

export function entryJson(e: RosterEntry): string {
  return JSON.stringify({
    root: encodeBase64Url(e.root),
    seq: e.seq,
    prev: encodeBase64Url(e.prev),
    op: e.op,
    device: { sig: encodeBase64Url(e.device.sig), box: encodeBase64Url(e.device.box) },
    epoch: e.epoch,
    boxes: e.boxes.map((x) => ({ to: encodeBase64Url(x.to), sealed: encodeBase64Url(x.sealed) })),
    by: encodeBase64Url(e.by),
    sig: encodeBase64Url(e.sig),
  });
}

const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;

// An uncompressed point on the curve: WebCrypto refuses any other on import.
export async function p256Key(raw: Uint8Array): Promise<CryptoKey | null> {
  if (raw.length !== 65 || raw[0] !== 0x04) return null;
  try {
    return await crypto.subtle.importKey('raw', raw, P256, false, ['verify']);
  } catch {
    return null;
  }
}

async function validDevice(d: { sig: Uint8Array; box: Uint8Array }): Promise<boolean> {
  if ((await p256Key(d.sig)) === null) return false;
  return bytesEqual(d.box, ZERO65) || (await p256Key(d.box)) !== null;
}

async function signedBy(pub: Uint8Array, m: Uint8Array, sig: Uint8Array): Promise<boolean> {
  const k = await p256Key(pub);
  return k !== null && crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, sig, m);
}

async function member(d: { sig: Uint8Array; box: Uint8Array }): Promise<RosterMember> {
  return { sig: d.sig, box: d.box, dk: await sha256(d.sig) };
}

// The first entry: sequence 0, nothing before it, one browser adding itself and signing it.
async function verifyGenesis(e: RosterEntry): Promise<RosterHead> {
  if (e.seq !== 0 || !bytesEqual(e.prev, ZERO32) || e.op !== 'add' || e.boxes.length !== 0)
    refuse('first entry');
  if (bytesEqual(e.root, ZERO32)) refuse('root is zero');
  if (!(await validDevice(e.device))) refuse('device key');
  const m = await member(e.device);
  if (!bytesEqual(m.dk, e.by)) refuse('the first entry is by the browser it adds');
  const msg = await entryMessage(e);
  if (!(await signedBy(e.device.sig, msg, e.sig))) refuse('signature');
  return { root: e.root, seq: 0, hash: await sha256(concat([msg, e.sig])), epoch: e.epoch, members: [m] };
}

async function extendParsed(head: RosterHead, entries: readonly RosterEntry[]): Promise<RosterHead> {
  let h = head;
  for (const e of entries) {
    if (!bytesEqual(e.root, h.root) || h.seq === 0xffffffff || e.seq !== h.seq + 1) refuse('sequence');
    if (!bytesEqual(e.prev, h.hash)) refuse('prev');
    if (e.op !== 'add') refuse('only add is understood');
    if (e.epoch !== h.epoch || e.boxes.length > 1) refuse('epoch or boxes');
    if (!(await validDevice(e.device)) || h.members.length >= MAX_MEMBERS) refuse('device');
    const added = await member(e.device);
    if (h.members.some((m) => bytesEqual(m.dk, added.dk))) refuse('already a member');
    // A box is for the browser being added and nobody else.
    for (const x of e.boxes) {
      if (!bytesEqual(x.to, added.dk) || x.sealed.length === 0 || x.sealed.length > MAX_BOX_BYTES)
        refuse('box');
    }
    const by = h.members.find((m) => bytesEqual(m.dk, e.by));
    if (by === undefined) refuse('by is not a member');
    const msg = await entryMessage(e);
    if (!(await signedBy(by.sig, msg, e.sig))) refuse('signature');
    h = {
      root: h.root,
      seq: e.seq,
      hash: await sha256(concat([msg, e.sig])),
      epoch: h.epoch,
      members: [...h.members, added],
    };
  }
  return h;
}

function parseAll(entries: readonly string[]): RosterEntry[] {
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) refuse('too many entries');
  return entries.map(parseEntry);
}

// A whole chain, from its first entry.
export async function verifyRoster(entries: readonly string[]): Promise<RosterHead> {
  const parsed = parseAll(entries);
  const [first, ...rest] = parsed;
  if (first === undefined) refuse('empty');
  return extendParsed(await verifyGenesis(first), rest);
}

// The entries that follow head, in order.
export async function extendRoster(head: RosterHead, entries: readonly string[]): Promise<RosterHead> {
  return extendParsed(head, parseAll(entries));
}

export async function chainHashes(entries: readonly string[]): Promise<Uint8Array[]> {
  return Promise.all(entries.map((t) => entryHash(parseEntry(t))));
}

// Whether a chain's last entry is the head a machine signed (seq, and rh as base64url): read from
// that entry alone, before anything else of the chain is judged. Its hash covers every entry
// before it through prev, which the chain's verification then checks. False for anything else.
export async function chainEndsAt(
  entries: readonly string[],
  seq: number | undefined,
  rh: string | undefined,
): Promise<boolean> {
  const last = entries.at(-1);
  if (last === undefined || seq === undefined || rh === undefined) return false;
  try {
    const e = parseEntry(last);
    return e.seq === seq && bytesEqual(await entryHash(e), decodeBase64Url(rh));
  } catch {
    return false;
  }
}

export function isMember(head: RosterHead, dk: Uint8Array): boolean {
  return head.members.some((m) => bytesEqual(m.dk, dk));
}

// How two chains of one roster stand to each other, by the hash of each entry.
export type Standing = 'same' | 'behind' | 'ahead' | 'fork';

// 'behind': ours is a strict prefix of theirs; 'ahead': theirs is a strict prefix of ours.
export function standing(ours: readonly Uint8Array[], theirs: readonly Uint8Array[]): Standing {
  const n = Math.min(ours.length, theirs.length);
  for (let i = 0; i < n; i++) {
    if (!bytesEqual(ours[i] as Uint8Array, theirs[i] as Uint8Array)) return 'fork';
  }
  if (ours.length === theirs.length) return 'same';
  return ours.length < theirs.length ? 'behind' : 'ahead';
}
