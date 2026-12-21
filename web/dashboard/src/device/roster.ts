// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The account's roster of browsers: a chain of entries, the first a browser adding itself, each
// later one signed by a browser on the roster before it. Every entry is signed, so a chain may come
// from anywhere, the control plane and the relay included: this page takes one only when every
// link of it checks out, and refuses rather than skips an entry it does not understand, so a chain
// is never read as other than it is. The rules are the machines' own, byte for byte.

import { parseStrictJSON } from '@lem/runtime/lem-wire.js';
import {
  bytesEqual,
  decodeBase64Url,
  encodeBase64Url,
  encodeDomain,
  encodeStr16,
} from '@lem/runtime/lem-protocol.js';
import { concat, isLowS, sha256, u16, u32, ZERO32 } from './codec';

export const MAX_MEMBERS = 32;
// Every entry at a multiple of this sequence is a checkpoint, and no other.
export const CHECKPOINT_EVERY = 32;
// What a holder keeps and a message carries: from the last checkpoint at least 32 behind the head.
export const MAX_ENTRIES = 2 * CHECKPOINT_EVERY;
const MAX_BOX_BYTES = 256;
export const MAX_NOTE_BYTES = 512;
const MAX_ENTRY_TEXT = 16384;

export class RosterError extends Error {
  constructor(why: string) {
    super(`roster refused: ${why}`);
  }
}

export interface RosterDevice {
  sig: Uint8Array;
  box: Uint8Array;
}

export interface RosterMember extends RosterDevice {
  dk: Uint8Array;
}

export interface RosterHead {
  root: Uint8Array;
  seq: number;
  hash: Uint8Array;
  epoch: number;
  members: RosterMember[];
}

export interface RosterMachinePin {
  id: string;
  key: Uint8Array;
  mkv: number;
}

export type RosterOp = 'add' | 'remove' | 'checkpoint' | 'machine';

export interface RosterEntry {
  root: Uint8Array;
  seq: number;
  prev: Uint8Array;
  op: RosterOp;
  // One for add and remove, the whole set for a checkpoint, none for a machine.
  devices: RosterDevice[];
  machine?: RosterMachinePin;
  epoch: number;
  boxes: { to: Uint8Array; sealed: Uint8Array }[];
  by: Uint8Array;
  // Sealed to the members under the account key; covered by the signature.
  note?: Uint8Array;
  sig: Uint8Array;
}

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

function u32Of(v: unknown, what: string, min = 0): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > 0xffffffff)
    refuse(`${what} out of range`);
  return v;
}

function deviceOf(v: unknown, what: string): RosterDevice {
  const d = exactKeys(v, ['sig', 'box'], what);
  return { sig: bytes(d.sig, 65, `${what} sig`), box: bytes(d.box, 65, `${what} box`) };
}

function validMachineId(s: string): boolean {
  return /^[\x21-\x7e]{1,64}$/.test(s);
}

// One entry's JSON text, strictly: every member present, nothing else, every length exact.
export function parseEntry(text: string): RosterEntry {
  // An entry is stored and relayed as JSON, which may carry whitespace between tokens: taken as
  // the engine takes it. Every value in it is ASCII.
  if (
    typeof text !== 'string' ||
    text.length > MAX_ENTRY_TEXT ||
    !/^[\t\n\r ]*\{[\t\n\r\x20-\x7e]+\}[\t\n\r ]*$/.test(text)
  ) {
    refuse('not an entry text');
  }
  let v: unknown;
  try {
    v = parseStrictJSON(text, 4);
  } catch {
    refuse('not strict JSON');
  }
  if (typeof v !== 'object' || v === null) refuse('not an object');
  const raw = v as Record<string, unknown>;
  const op = raw.op;
  const body =
    op === 'add' || op === 'remove'
      ? 'device'
      : op === 'checkpoint'
        ? 'members'
        : op === 'machine'
          ? 'machine'
          : refuse('op');
  const keys = ['root', 'seq', 'prev', 'op', body, 'epoch', 'boxes', 'by', 'sig'];
  if (Object.hasOwn(raw, 'note')) keys.push('note');
  const o = exactKeys(v, keys, 'entry');
  let devices: RosterDevice[] = [];
  let machine: RosterMachinePin | undefined;
  if (body === 'device') devices = [deviceOf(o.device, 'device')];
  if (body === 'members') {
    if (!Array.isArray(o.members) || o.members.length < 1 || o.members.length > MAX_MEMBERS)
      refuse('members');
    devices = (o.members as unknown[]).map((m) => deviceOf(m, 'member'));
  }
  if (body === 'machine') {
    const m = exactKeys(o.machine, ['id', 'key', 'mkv'], 'machine');
    if (typeof m.id !== 'string' || !validMachineId(m.id)) refuse('machine id');
    machine = { id: m.id, key: bytes(m.key, 32, 'machine key'), mkv: u32Of(m.mkv, 'mkv', 1) };
    if (machine.key.every((b) => b === 0)) refuse('machine key');
  }
  if (!Array.isArray(o.boxes) || o.boxes.length > MAX_MEMBERS) refuse('boxes');
  const e: RosterEntry = {
    root: bytes(o.root, 32, 'root'),
    seq: u32Of(o.seq, 'seq'),
    prev: bytes(o.prev, 32, 'prev'),
    op: op as RosterOp,
    devices,
    ...(machine === undefined ? {} : { machine }),
    epoch: u32Of(o.epoch, 'epoch'),
    boxes: (o.boxes as unknown[]).map((x) => {
      const b = exactKeys(x, ['to', 'sealed'], 'box');
      const sealed = bytes(b.sealed, null, 'box sealed');
      if (sealed.length === 0 || sealed.length > MAX_BOX_BYTES) refuse('box size');
      return { to: bytes(b.to, 32, 'box to'), sealed };
    }),
    by: bytes(o.by, 32, 'by'),
    sig: bytes(o.sig, 64, 'sig'),
  };
  if (Object.hasOwn(o, 'note')) {
    const note = bytes(o.note, null, 'note');
    if (note.length === 0 || note.length > MAX_NOTE_BYTES) refuse('note size');
    e.note = note;
  }
  return e;
}

// M: what the entry's signature covers, byte for byte the engine's encoder. A box is signed by
// the hash of what it seals; a machine's pin, then the hash of a note, follow by.
export async function entryMessage(e: Omit<RosterEntry, 'sig'>): Promise<Uint8Array> {
  const boxes: Uint8Array[] = [];
  for (const x of e.boxes) boxes.push(concat([x.to, await sha256(x.sealed)]));
  const devs: Uint8Array[] = [];
  for (const d of e.devices) devs.push(d.sig, d.box);
  const tail: Uint8Array[] = [];
  if (e.machine !== undefined) tail.push(encodeStr16(e.machine.id), e.machine.key, u32(e.machine.mkv));
  if (e.note !== undefined) tail.push(await sha256(e.note));
  return concat([
    encodeDomain('lem-roster-v1'),
    e.root,
    u32(e.seq),
    e.prev,
    encodeStr16(e.op),
    u16(e.devices.length),
    ...devs,
    u32(e.epoch),
    u16(e.boxes.length),
    ...boxes,
    e.by,
    ...tail,
  ]);
}

// Of what was signed, not of the signature: M names its signer, and a second valid signature over
// the same M is the same entry, never a fork.
export async function entryHash(e: RosterEntry): Promise<Uint8Array> {
  return sha256(await entryMessage(e));
}

export function entryJson(e: RosterEntry): string {
  const dev = (d: RosterDevice) => ({ sig: encodeBase64Url(d.sig), box: encodeBase64Url(d.box) });
  const body =
    e.op === 'checkpoint'
      ? { members: e.devices.map(dev) }
      : e.op === 'machine' && e.machine !== undefined
        ? { machine: { id: e.machine.id, key: encodeBase64Url(e.machine.key), mkv: e.machine.mkv } }
        : { device: dev(e.devices[0] as RosterDevice) };
  return JSON.stringify({
    root: encodeBase64Url(e.root),
    seq: e.seq,
    prev: encodeBase64Url(e.prev),
    op: e.op,
    ...body,
    epoch: e.epoch,
    boxes: e.boxes.map((x) => ({ to: encodeBase64Url(x.to), sealed: encodeBase64Url(x.sealed) })),
    by: encodeBase64Url(e.by),
    ...(e.note === undefined ? {} : { note: encodeBase64Url(e.note) }),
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

// Both keys are P-256 points: every member has a box key, the one the account key is boxed to.
async function validDevice(d: RosterDevice): Promise<boolean> {
  if ((await p256Key(d.sig)) === null) return false;
  return (await p256Key(d.box)) !== null;
}

async function signedBy(pub: Uint8Array, m: Uint8Array, sig: Uint8Array): Promise<boolean> {
  if (!isLowS(sig)) return false;
  const k = await p256Key(pub);
  return k !== null && crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, sig, m);
}

async function member(d: RosterDevice): Promise<RosterMember> {
  return { sig: d.sig, box: d.box, dk: await sha256(d.sig) };
}

function sameDevice(a: RosterDevice, b: RosterDevice): boolean {
  return bytesEqual(a.sig, b.sig) && bytesEqual(a.box, b.box);
}

// Exactly one box for each of `to`, and none for anybody else.
function boxesFor(to: readonly RosterMember[], boxes: RosterEntry['boxes']): boolean {
  const want = to;
  if (boxes.length !== want.length) return false;
  const seen = new Set<string>();
  for (const x of boxes) {
    const k = encodeBase64Url(x.to);
    if (seen.has(k) || !want.some((m) => bytesEqual(m.dk, x.to))) return false;
    seen.add(k);
  }
  return true;
}

async function headAfter(e: RosterEntry, epoch: number, members: RosterMember[]): Promise<RosterHead> {
  const msg = await entryMessage(e);
  return { root: e.root, seq: e.seq, hash: await sha256(msg), epoch, members };
}

// Where a chain may start: the first entry, or a checkpoint, which vouches for nothing before it.
// A chain from a checkpoint is taken only where the caller already trusts that entry: its own
// stored chain, or the one a link sealed under the secret the person carried.
async function verifyBase(e: RosterEntry): Promise<RosterHead> {
  if (bytesEqual(e.root, ZERO32)) refuse('root is zero');
  if (e.seq === 0) {
    if (!bytesEqual(e.prev, ZERO32) || e.op !== 'add' || e.epoch !== 0 || e.devices.length !== 1)
      refuse('first entry');
    const d = e.devices[0] as RosterDevice;
    if (!(await validDevice(d))) refuse('device key');
    const m = await member(d);
    if (!bytesEqual(m.dk, e.by)) refuse('the first entry is by the browser it adds');
    if (!boxesFor([m], e.boxes)) refuse('box');
    if (!(await signedBy(d.sig, await entryMessage(e), e.sig))) refuse('signature');
    return headAfter(e, 0, [m]);
  }
  if (e.seq % CHECKPOINT_EVERY !== 0 || e.op !== 'checkpoint') refuse('a chain begins at a checkpoint');
  const members: RosterMember[] = [];
  for (const d of e.devices) {
    if (!(await validDevice(d))) refuse('member key');
    const m = await member(d);
    if (members.some((x) => bytesEqual(x.dk, m.dk))) refuse('a member twice');
    members.push(m);
  }
  const by = members.find((m) => bytesEqual(m.dk, e.by));
  if (by === undefined || !boxesFor(members, e.boxes)) refuse('checkpoint');
  if (!(await signedBy(by.sig, await entryMessage(e), e.sig))) refuse('signature');
  return headAfter(e, e.epoch, members);
}

// The entry after head, by the rules every holder applies alike (see the engine's nextRoster).
async function nextRoster(h: RosterHead, e: RosterEntry): Promise<RosterHead> {
  if (!bytesEqual(e.root, h.root) || h.seq === 0xffffffff || e.seq !== h.seq + 1) refuse('sequence');
  if (!bytesEqual(e.prev, h.hash)) refuse('prev');
  if ((e.seq % CHECKPOINT_EVERY === 0) !== (e.op === 'checkpoint')) refuse('checkpoint place');
  const by = h.members.find((m) => bytesEqual(m.dk, e.by));
  if (by === undefined) refuse('by is not a member');
  if (!(await signedBy(by.sig, await entryMessage(e), e.sig))) refuse('signature');
  let members = h.members;
  let epoch = h.epoch;
  switch (e.op) {
    case 'add': {
      if (e.devices.length !== 1 || e.epoch !== epoch || members.length >= MAX_MEMBERS) refuse('add');
      const d = e.devices[0] as RosterDevice;
      if (!(await validDevice(d))) refuse('device');
      const added = await member(d);
      if (members.some((m) => bytesEqual(m.dk, added.dk))) refuse('already a member');
      if (!boxesFor([added], e.boxes)) refuse('box');
      members = [...members, added];
      break;
    }
    case 'remove': {
      if (e.devices.length !== 1 || epoch === 0xffffffff || e.epoch !== epoch + 1) refuse('remove');
      const d = e.devices[0] as RosterDevice;
      const gone = members.find((m) => sameDevice(m, d));
      if (gone === undefined) refuse('not a member');
      const rest = members.filter((m) => m !== gone);
      if (rest.length === 0) refuse('the last browser');
      if (!boxesFor(rest, e.boxes)) refuse('boxes');
      members = rest;
      epoch = e.epoch;
      break;
    }
    case 'checkpoint':
      if (e.epoch !== epoch || e.devices.length !== members.length) refuse('checkpoint');
      if (!members.every((m, i) => sameDevice(m, e.devices[i] as RosterDevice))) refuse('checkpoint set');
      if (!boxesFor(members, e.boxes)) refuse('boxes');
      break;
    case 'machine':
      if (e.epoch !== epoch || e.devices.length !== 0 || e.boxes.length !== 0 || e.machine === undefined)
        refuse('machine');
      break;
  }
  return headAfter(e, epoch, members);
}

async function extendParsed(head: RosterHead, entries: readonly RosterEntry[]): Promise<RosterHead> {
  let h = head;
  for (const e of entries) h = await nextRoster(h, e);
  return h;
}

function parseAll(entries: readonly string[]): RosterEntry[] {
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) refuse('too many entries');
  return entries.map(parseEntry);
}

// A whole chain, from its first entry or from a checkpoint (see verifyBase).
export async function verifyRoster(entries: readonly string[]): Promise<RosterHead> {
  const parsed = parseAll(entries);
  const [first, ...rest] = parsed;
  if (first === undefined) refuse('empty');
  return extendParsed(await verifyBase(first), rest);
}

// The entries that follow head, in order.
export async function extendRoster(head: RosterHead, entries: readonly string[]): Promise<RosterHead> {
  return extendParsed(head, parseAll(entries));
}

export async function chainHashes(entries: readonly string[]): Promise<Uint8Array[]> {
  return Promise.all(entries.map((t) => entryHash(parseEntry(t))));
}

export function seqOf(text: string): number {
  return parseEntry(text).seq;
}

// What a holder keeps: from the last checkpoint at least 32 behind the head, or the beginning.
export function trimRoster(entries: readonly string[]): string[] {
  if (entries.length === 0) return [];
  const parsed = entries.map(parseEntry);
  const head = (parsed.at(-1) as RosterEntry).seq;
  let from = 0;
  parsed.forEach((e, i) => {
    if (i > 0 && e.op === 'checkpoint' && head - e.seq >= CHECKPOINT_EVERY) from = i;
  });
  return entries.slice(from);
}

// The entries of chain after sequence seq; null when chain does not reach past it, or begins
// after the entry that follows it.
export function rosterAfter(chain: readonly string[], seq: number): string[] | null {
  const parsed = chain.map(parseEntry);
  const last = parsed.at(-1);
  const first = parsed[0];
  if (last === undefined || first === undefined || last.seq <= seq || first.seq > seq + 1) return null;
  const i = parsed.findIndex((e) => e.seq === seq + 1);
  return i < 0 ? null : chain.slice(i);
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

// How two chains of one roster stand to each other, compared entry by entry where their sequences
// overlap. 'gap': they share no sequence, so neither can be judged against the other.
export type Standing = 'same' | 'behind' | 'ahead' | 'fork' | 'gap';

export interface Hashed {
  seq: number;
  hash: Uint8Array;
}

export async function hashedChain(entries: readonly string[]): Promise<Hashed[]> {
  return Promise.all(
    entries.map(async (t) => {
      const e = parseEntry(t);
      return { seq: e.seq, hash: await entryHash(e) };
    }),
  );
}

// 'behind': ours ends earlier and agrees where both have entries; 'ahead': the reverse.
export function standing(ours: readonly Hashed[], theirs: readonly Hashed[]): Standing {
  const at = new Map(theirs.map((x) => [x.seq, x.hash]));
  let shared = 0;
  for (const x of ours) {
    const h = at.get(x.seq);
    if (h === undefined) continue;
    if (!bytesEqual(h, x.hash)) return 'fork';
    shared++;
  }
  const a = ours.at(-1)?.seq ?? -1;
  const b = theirs.at(-1)?.seq ?? -1;
  if (shared === 0) return 'gap';
  if (a === b) return 'same';
  return a < b ? 'behind' : 'ahead';
}
