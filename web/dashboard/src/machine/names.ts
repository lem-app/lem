// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The names of an account's machines, terminals, apps and workspaces, which the control plane is
// given sealed. A machine seals its own names under a key made from its secret. The browsers
// seal two documents under the account key: `names` (what each machine is called, and the key that
// opens its names) and `workspace` (the layout). The control plane stores the account key wrapped
// once per machine, so any one machine that answers gives a new browser everything. Each byte
// string must match internal/protocol/names.go and account.go. A null is all a caller learns of
// why something does not open.

import {
  bytesEqual,
  decodeBase64Url,
  encodeBase64Url,
  encodeDomain,
  encodeStr16,
  isStrictPoint,
  validateOrigin,
} from '@lem/runtime/lem-protocol.js';
import { parseStrictJSON, validateType } from '@lem/runtime/lem-wire.js';
import type { WorkspaceState } from '@/api/types';
import { SCHEMA } from '@/api/wire';
import { concat, exact, sha256, u16, u32 } from './codec';
import { pad, unpad } from './operate';

const NONCE = 12;
const TAG = 16;
const KEY = 32;
const ID = 16;
const NAME_PADDED = 64;
const WRAP_MACHINE = 1;
// The machines of an account that have a wrap, and the longest set: exactly as many, with ids as
// they are minted.
export const MAX_WRAPS = 200;
const MAX_WRAPS_LEN = 19822;
// The machines in `names`: as many as fit with the longest names.
const MAX_MACHINES = 750;
const DOC_OVERHEAD = ID + 4 + NONCE + TAG;
const DOC_MIN = 4096;
const DOC_MAX = 131072;
const MAX_U32 = 0xffffffff;

export const SEALED_NAME_LEN = NONCE + NAME_PADDED + TAG;

export interface Account {
  cpOrigin: string;
  id: string;
}

// Which machine, and which of the secrets it has had.
export interface MachineRef {
  machineId: string;
  keyVersion: number;
  epoch: number;
}

// A machine whose secret this page was given (openSecret).
export interface HeldMachine extends MachineRef {
  km: CryptoKey;
}

export type NameKind = 'terminal' | 'app' | 'host' | 'service' | 'link';
const NAME_KINDS: readonly string[] = ['terminal', 'app', 'host', 'service', 'link'];
export type DocKind = 'names' | 'workspace';

function scope(a: Account): Uint8Array {
  validateOrigin(a.cpOrigin);
  return concat([encodeStr16(a.cpOrigin), encodeStr16(a.id)]);
}

function atLeast1(n: number, what: string): Uint8Array {
  if (n < 1) throw new Error(`${what} below 1`);
  return u32(n);
}

const refBytes = (m: MachineRef) =>
  concat([encodeStr16(m.machineId), atLeast1(m.keyVersion, 'key_version'), atLeast1(m.epoch, 'epoch')]);

const hkdf = (info: Uint8Array) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info });
const AES = { name: 'AES-GCM', length: 256 };
const gcm = (iv: Uint8Array, additionalData: Uint8Array) => ({ name: 'AES-GCM', iv, additionalData });
const freshNonce = () => crypto.getRandomValues(new Uint8Array(NONCE));

function machineInfo(domain: 'lem-names-v1' | 'lem-account-wrap-v1', a: Account, m: MachineRef): Uint8Array {
  validateOrigin(a.cpOrigin);
  return concat([encodeDomain(domain), encodeStr16(a.cpOrigin), refBytes(m)]);
}

async function seal(
  key: CryptoKey,
  plain: Uint8Array,
  ad: Uint8Array,
  nonce = freshNonce(),
): Promise<Uint8Array> {
  exact(nonce, NONCE, 'nonce');
  return concat([nonce, new Uint8Array(await crypto.subtle.encrypt(gcm(nonce, ad), key, plain))]);
}

async function open(key: CryptoKey, sealed: Uint8Array, ad: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.decrypt(gcm(sealed.slice(0, NONCE), ad), key, sealed.slice(NONCE)),
  );
}

async function orNull<T>(f: () => Promise<T | null>): Promise<T | null> {
  try {
    return await f();
  } catch {
    return null;
  }
}

// ignoreBOM: a decoder that drops a leading U+FEFF would take a name the engine refuses.
const text = (b: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b);

function label(s: string): string {
  validateType(SCHEMA, 'label', s);
  return s;
}

// The names one machine sealed.

// The key that opens a machine's names, as the bytes `names` keeps for when the machine is offline.
export async function nameKeyBytes(a: Account, m: HeldMachine): Promise<Uint8Array> {
  const k = await crypto.subtle.deriveKey(hkdf(machineInfo('lem-names-v1', a, m)), m.km, AES, true, [
    'decrypt',
  ]);
  return new Uint8Array(await crypto.subtle.exportKey('raw', k));
}

// A page only opens names: the machine seals them. 'encrypt' is for the tests, which play one.
export function nameKey(raw: Uint8Array, use: 'decrypt' | 'encrypt' = 'decrypt'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', exact(raw, KEY, 'name key'), 'AES-GCM', false, [use]);
}

// As a browser keeps it: nothing can export it, and it opens names and nothing else.
export interface HeldNameKey extends MachineRef {
  key: CryptoKey;
}

export async function nameKeyOf(a: Account, m: HeldMachine): Promise<HeldNameKey> {
  const { machineId, keyVersion, epoch } = m;
  const raw = await nameKeyBytes(a, m);
  try {
    return { machineId, keyVersion, epoch, key: await nameKey(raw) };
  } finally {
    raw.fill(0);
  }
}

// The resource is bound in, so the control plane cannot show one name as another's.
function nameData(a: Account, m: MachineRef, kind: NameKind, id: string): Uint8Array {
  if (!NAME_KINDS.includes(kind)) throw new Error('no such kind of name');
  return concat([
    encodeDomain('lem-sealed-name-v1'),
    scope(a),
    refBytes(m),
    encodeStr16(kind),
    encodeStr16(id),
  ]);
}

export async function sealName(
  key: CryptoKey,
  a: Account,
  m: MachineRef,
  kind: NameKind,
  id: string,
  name: string,
  nonce?: Uint8Array,
): Promise<string> {
  const p = new Uint8Array(NAME_PADDED);
  p.set(new TextEncoder().encode(label(name)));
  return encodeBase64Url(await seal(key, p, nameData(a, m, kind, id), nonce));
}

export function openName(
  key: CryptoKey,
  a: Account,
  m: MachineRef,
  kind: NameKind,
  id: string,
  sealed: string,
): Promise<string | null> {
  return orNull(async () => {
    const p = await open(
      key,
      exact(decodeBase64Url(sealed), SEALED_NAME_LEN, 'name'),
      nameData(a, m, kind, id),
    );
    let n = p.length;
    while (n > 0 && p[n - 1] === 0) n--;
    return label(text(p.slice(0, n)));
  });
}

// What stands where a name is not known yet, or never will be here.
export function placeholder(kind: 'machine' | 'terminal' | 'app' | 'service', id: string): string {
  const what = { machine: 'Machine', terminal: 'Terminal', app: 'App', service: 'Service' }[kind];
  return `${what} · ${id.slice(-4).toLowerCase()}`;
}

// The account key, and the set of its wraps the control plane keeps.

export interface Seen {
  version: number;
  sum: Uint8Array;
}

// What a browser keeps of an account (names-store.ts). No key in it can be exported, and the account
// key itself is only here sealed under `own`, a key this browser made for that alone: it is what
// lets a machine met later be given its wrap with no other machine on. `own` never leaves this
// browser, and is no part of the set the control plane keeps.
export interface HeldAccount {
  account: Account;
  generation: number;
  id: Uint8Array;
  names: CryptoKey;
  workspace: CryptoKey;
  own: { key: CryptoKey; sealed: Uint8Array };
  // The newest version of each document read or written here.
  seen: Record<DocKind, Seen | null>;
  // Under Lock: the set of wraps as it was when a machine that a person vouched for opened it here, and the
  // lock it was on, or 'nobody' where only another machine has. A wrap that anyone added since is not in it,
  // and what was given out between two locks makes it nothing under the second.
  vouched?: { wraps: Uint8Array; lock: Uint8Array } | 'nobody';
  // A machine that knew the key was removed, and the key is still to be replaced.
  removed?: boolean;
}

interface Wrap extends MachineRef {
  sealed: Uint8Array;
}

interface WrapSet {
  generation: number;
  id: Uint8Array;
  wraps: Wrap[];
}

class Reader {
  private readonly b: Uint8Array;
  private at = 0;

  constructor(b: Uint8Array) {
    this.b = b;
  }

  take(n: number): Uint8Array {
    if (n > this.b.length - this.at) throw new Error('too short');
    this.at += n;
    return this.b.slice(this.at - n, this.at);
  }

  private uint(n: number): number {
    return this.take(n).reduce((v, c) => v * 256 + c, 0);
  }

  u8 = () => this.uint(1);
  u16 = () => this.uint(2);
  u32 = () => this.uint(4);

  str16(): string {
    const s = String.fromCharCode(...this.take(this.u16()));
    encodeStr16(s);
    return s;
  }

  done(): void {
    if (this.at !== this.b.length) throw new Error('too long');
  }
}

function need(ok: boolean, what: string): void {
  if (!ok) throw new Error(what);
}

// u32 generation ‖ key id ‖ u16 count ‖ the wraps, by machine id, one each. None at all is a set
// too: an account whose last machine was removed.
function parseWraps(b: Uint8Array): WrapSet {
  need(b.length <= MAX_WRAPS_LEN, 'wraps too long');
  const r = new Reader(b);
  const s: WrapSet = { generation: r.u32(), id: r.take(ID), wraps: [] };
  const n = r.u16();
  need(s.generation >= 1 && n <= MAX_WRAPS, 'generation or count');
  let last = '';
  for (let i = 0; i < n; i++) {
    need(r.u8() === WRAP_MACHINE, 'kind of wrap');
    const w: Wrap = {
      machineId: r.str16(),
      keyVersion: r.u32(),
      epoch: r.u32(),
      sealed: r.take(NONCE + KEY + TAG),
    };
    need(w.keyVersion >= 1 && w.epoch >= 1 && w.machineId > last, 'order');
    last = w.machineId;
    s.wraps.push(w);
  }
  r.done();
  return s;
}

function encodeWraps(s: WrapSet): Uint8Array {
  const sorted = [...s.wraps].sort((x, y) => (x.machineId < y.machineId ? -1 : 1));
  const out = concat([
    u32(s.generation),
    s.id,
    u16(sorted.length),
    ...sorted.flatMap((w) => [Uint8Array.of(WRAP_MACHINE), refBytes(w), w.sealed]),
  ]);
  parseWraps(out);
  return out;
}

const sameRef = (x: MachineRef, y: MachineRef) =>
  x.machineId === y.machineId && x.keyVersion === y.keyVersion && x.epoch === y.epoch;

const keyScope = (a: Account, generation: number) => concat([scope(a), atLeast1(generation, 'generation')]);

const wrappingKey = (a: Account, m: HeldMachine) =>
  crypto.subtle.deriveKey(hkdf(machineInfo('lem-account-wrap-v1', a, m)), m.km, AES, false, [
    'wrapKey',
    'unwrapKey',
  ]);

const wrapData = (a: Account, generation: number, id: Uint8Array, m: MachineRef) =>
  concat([
    encodeDomain('lem-sealed-wrap-v1'),
    keyScope(a, generation),
    id,
    Uint8Array.of(WRAP_MACHINE),
    refBytes(m),
  ]);

const ownData = (a: Account, generation: number, id: Uint8Array) =>
  concat([encodeDomain('lem-browser-wrap-v1'), keyScope(a, generation), id]);

async function wrap(by: CryptoKey, a: CryptoKey, ad: Uint8Array, nonce = freshNonce()): Promise<Uint8Array> {
  exact(nonce, NONCE, 'nonce');
  return concat([nonce, new Uint8Array(await crypto.subtle.wrapKey('raw', a, by, gcm(nonce, ad)))]);
}

// The account key out of a wrap, never as bytes: to derive with, which nothing can export, or to
// wrap again, which WebCrypto does only with a key that could be. The second is dropped as soon as
// the wrap is made.
const unwrap = (by: CryptoKey, sealed: Uint8Array, ad: Uint8Array, to: 'derive' | 'wrap') =>
  crypto.subtle.unwrapKey(
    'raw',
    sealed.slice(NONCE),
    by,
    gcm(sealed.slice(0, NONCE), ad),
    to === 'derive' ? 'HKDF' : AES,
    to === 'wrap',
    to === 'derive' ? ['deriveKey', 'deriveBits'] : ['encrypt'],
  );

export async function keyId(a: Account, generation: number, hk: CryptoKey): Promise<Uint8Array> {
  const info = concat([encodeDomain('lem-account-id-v1'), keyScope(a, generation)]);
  return new Uint8Array(await crypto.subtle.deriveBits(hkdf(info), hk, ID * 8));
}

export function docKey(a: Account, generation: number, hk: CryptoKey, doc: DocKind): Promise<CryptoKey> {
  const info = concat([encodeDomain('lem-account-doc-v1'), keyScope(a, generation), encodeStr16(doc)]);
  return crypto.subtle.deriveKey(hkdf(info), hk, AES, false, ['encrypt', 'decrypt']);
}

export async function wrapFor(
  a: Account,
  generation: number,
  id: Uint8Array,
  key: CryptoKey,
  m: HeldMachine,
  nonce?: Uint8Array,
): Promise<Wrap> {
  const sealed = await wrap(await wrappingKey(a, m), key, wrapData(a, generation, id, m), nonce);
  return { machineId: m.machineId, keyVersion: m.keyVersion, epoch: m.epoch, sealed };
}

export { encodeWraps };

const newKey = (extractable: boolean, use: KeyUsage[]) =>
  crypto.subtle.generateKey(AES, extractable, use) as Promise<CryptoKey>;

// How the key this browser holds stands to the set the control plane gave:
// - current: the same key;
// - replaced: the account says it has a newer one. Nothing more is written under this one, and
//   `unlock` takes the newer when a machine opens it; until then this one still opens what is here;
// - refused: an older key, or another of the same generation. Never taken, and never written over.
// A generation is only what the control plane says until `unlock` opened the set, and then only that
// whoever made it knew one machine's secret: a machine the control plane itself added has one too.
export function standing(held: HeldAccount, wraps: Uint8Array): 'current' | 'replaced' | 'refused' {
  let s: WrapSet;
  try {
    s = parseWraps(wraps);
  } catch {
    return 'refused';
  }
  if (s.generation === held.generation && bytesEqual(s.id, held.id)) return 'current';
  return s.generation > held.generation ? 'replaced' : 'refused';
}

// The generation of a stored set, for a browser that holds no key and has to start over above it.
// Only said, as in `standing`; null for what is no set.
export function storedGeneration(wraps: Uint8Array): number | null {
  try {
    return parseWraps(wraps).generation;
  } catch {
    return null;
  }
}

// The account key out of m's wrap, once it is the one the set names; null when m has none. Throws
// when it does not open.
async function openWrap(a: Account, m: HeldMachine, s: WrapSet) {
  const w = s.wraps.find((x) => sameRef(x, m));
  if (w === undefined) return null;
  const by = await wrappingKey(a, m);
  const ad = wrapData(a, s.generation, s.id, m);
  const hk = await unwrap(by, w.sealed, ad, 'derive');
  need(bytesEqual(await keyId(a, s.generation, hk), s.id), 'not the key it says');
  return { hk, toWrap: () => unwrap(by, w.sealed, ad, 'wrap') };
}

// The account key, through one machine. held: what this browser has, if anything; a set that would
// take it back to an older key is refused.
export function unlock(
  a: Account,
  m: HeldMachine,
  wraps: Uint8Array,
  held: HeldAccount | null,
): Promise<HeldAccount | null> {
  return orNull(async () => {
    const s = parseWraps(wraps);
    const stands = held === null ? 'replaced' : standing(held, wraps);
    if (stands === 'refused') return null;
    const key = await openWrap(a, m, s);
    if (key === null) return null;
    const own = await newKey(false, ['wrapKey', 'unwrapKey']);
    return {
      account: { cpOrigin: a.cpOrigin, id: a.id },
      generation: s.generation,
      id: s.id,
      names: await docKey(a, s.generation, key.hk, 'names'),
      workspace: await docKey(a, s.generation, key.hk, 'workspace'),
      own: {
        key: own,
        sealed: await wrap(own, await key.toWrap(), ownData(a, s.generation, s.id)),
      },
      seen: held !== null && stands === 'current' ? held.seen : { names: null, workspace: null },
    };
  });
}

// Whether the set lists a wrap for m, which any page can ask. It may still not open: `wrapOpens`
// tells, once the page has the machine's secret, and `addWrap` puts a good one in its place.
export function hasWrap(wraps: Uint8Array, m: MachineRef): boolean {
  try {
    return parseWraps(wraps).wraps.some((w) => sameRef(w, m));
  } catch {
    return false;
  }
}

// Which machines the set has a wrap for, and under which of their secrets.
export function wrapRefs(wraps: Uint8Array): MachineRef[] {
  try {
    return parseWraps(wraps).wraps.map(({ machineId, keyVersion, epoch }) => ({
      machineId,
      keyVersion,
      epoch,
    }));
  } catch {
    return [];
  }
}

export async function wrapOpens(held: HeldAccount, wraps: Uint8Array, m: HeldMachine): Promise<boolean> {
  if (standing(held, wraps) !== 'current') return false;
  return (await orNull(() => openWrap(held.account, m, parseWraps(wraps)))) !== null;
}

// The set with a wrap for m, in place of any it had; null when the set is not of the key held here,
// so a key the account has replaced never gets back in, and when it is full. That machine then gives
// no new browser the names, which are still written.
export function addWrap(held: HeldAccount, wraps: Uint8Array, m: HeldMachine): Promise<Uint8Array | null> {
  return orNull(async () => {
    if (standing(held, wraps) !== 'current') return null;
    const { account: a, generation, id, own } = held;
    const key = await unwrap(own.key, own.sealed, ownData(a, generation, id), 'wrap');
    const mine = await wrapFor(a, generation, id, key, m);
    const others = parseWraps(wraps).wraps.filter((w) => w.machineId !== m.machineId);
    return encodeWraps({ generation, id, wraps: [...others, mine] });
  });
}

// For a machine the user removed. It could have opened the account until now, and the key is still
// the one it knew.
export function dropWrap(held: HeldAccount, wraps: Uint8Array, machineId: string): Uint8Array | null {
  if (standing(held, wraps) !== 'current') return null;
  const s = parseWraps(wraps);
  return encodeWraps({ ...s, wraps: s.wraps.filter((w) => w.machineId !== machineId) });
}

export interface NewAccountKey {
  wraps: Uint8Array;
  names: Uint8Array;
  workspace: Uint8Array | null;
}

// An account's first key, or its next (generation and version above those stored). It gives only
// what to store, never the key: whichever browser's set the control plane kept, each then takes the
// key from the stored set with `unlock`, so two that began at once end with one. Throws with no
// machine to wrap for, as nobody could ever open what it made, and with more than MAX_WRAPS.
export async function newAccountKey(
  a: Account,
  machines: readonly HeldMachine[],
  names: readonly MachineNames[],
  workspace: WorkspaceState | null,
  { generation = 1, version = 1 } = {},
): Promise<NewAccountKey> {
  if (machines.length === 0) throw new Error('no machine to wrap the account key for');
  const key = await newKey(true, ['encrypt']);
  const by = await newKey(false, ['wrapKey', 'unwrapKey']);
  const none = new Uint8Array(0);
  const hk = await unwrap(by, await wrap(by, key, none), none, 'derive');
  const id = await keyId(a, generation, hk);
  const wraps = await Promise.all(machines.map((m) => wrapFor(a, generation, id, key, m)));
  const put = async (doc: DocKind, plain: Uint8Array) =>
    sealDoc(await docKey(a, generation, hk, doc), a, id, doc, version, plain);
  return {
    wraps: encodeWraps({ generation, id, wraps }),
    names: await put('names', encodeNames(names)),
    workspace: workspace === null ? null : await put('workspace', encodeWorkspace(workspace)),
  };
}

// The two documents.

const docData = (a: Account, id: Uint8Array, doc: DocKind, version: number) =>
  concat([encodeDomain('lem-sealed-doc-v1'), scope(a), encodeStr16(doc), id, atLeast1(version, 'version')]);

// A power of two, so the control plane sees one of six sizes.
function docLen(n: number): number {
  for (let size = DOC_MIN; size <= DOC_MAX; size *= 2) if (n <= size - DOC_OVERHEAD - 4) return size;
  throw new Error('the document is too long');
}

export async function sealDoc(
  key: CryptoKey,
  a: Account,
  id: Uint8Array,
  doc: DocKind,
  version: number,
  plain: Uint8Array,
  nonce?: Uint8Array,
): Promise<Uint8Array> {
  const p = pad(plain, docLen(plain.length) - DOC_OVERHEAD);
  return concat([id, u32(version), await seal(key, p, docData(a, id, doc, version), nonce)]);
}

export interface Opened<T> {
  value: T;
  // To keep in place of the one it was opened with: it has seen this version.
  held: HeldAccount;
}

const withSeen = (held: HeldAccount, doc: DocKind, s: Seen): HeldAccount => ({
  ...held,
  seen: { ...held.seen, [doc]: s },
});

// Refuses a version below the newest seen, and other bytes under that version. It does not find
// every fork: a control plane that keeps two histories can pass a browser from one to the other at a
// higher version, and a write of the first is lost with nothing to show for it.
function openDoc<T>(
  held: HeldAccount,
  doc: DocKind,
  blob: Uint8Array,
  read: (plain: Uint8Array) => T,
): Promise<Opened<T> | null> {
  return orNull(async () => {
    need(blob.length >= DOC_MIN && blob.length <= DOC_MAX, 'size');
    const r = new Reader(blob);
    need(bytesEqual(r.take(ID), held.id), 'another key');
    const version = r.u32();
    const sum = await sha256(blob);
    const last = held.seen[doc];
    if (last !== null) {
      const again = version === last.version && bytesEqual(sum, last.sum);
      need(version > last.version || again, 'older than one seen, or another of that version');
    }
    const ad = docData(held.account, held.id, doc, version);
    const plain = unpad(await open(held[doc], blob.slice(ID + 4), ad));
    need(docLen(plain.length) === blob.length, 'padding');
    return { value: read(plain), held: withSeen(held, doc, { version, sum }) };
  });
}

export interface SealedDoc {
  blob: Uint8Array;
  // To keep once the control plane has stored the blob, and not before.
  held: HeldAccount;
}

// wraps, stored: the set and the document as stored now, null for no document. A document is written
// only under the key the set is of, so a browser left with a replaced key writes nothing; and only
// over the one this browser last read or wrote, so one it never read is not lost to it. What was
// seen is told by every page of the browser, so this one opens it too: a page of an older build may
// not be able to read what a newer one wrote. The version is no count of the seals under one key: a
// write refused is sealed again at the same version. Random nonces allow 2^32 (NIST SP 800-38D,
// 8.3), far above what people's changes make.
async function nextDoc(
  held: HeldAccount,
  wraps: Uint8Array,
  stored: Uint8Array | null,
  doc: DocKind,
  plain: Uint8Array,
): Promise<SealedDoc | null> {
  if (standing(held, wraps) !== 'current') return null;
  const last = held.seen[doc];
  const known = stored === null ? last === null : last !== null && bytesEqual(await sha256(stored), last.sum);
  if (!known) return null;
  const read: (b: Uint8Array) => unknown = doc === 'names' ? parseNames : parseWorkspace;
  if (stored !== null && (await openDoc(held, doc, stored, read)) === null) return null;
  const version = (last?.version ?? 0) + 1;
  if (version > MAX_U32) return null;
  const blob = await sealDoc(held[doc], held.account, held.id, doc, version, plain);
  return { blob, held: withSeen(held, doc, { version, sum: await sha256(blob) }) };
}

// One machine in `names`. epoch 0 and no key until a browser has had the machine's secret.
export interface MachineNames extends MachineRef {
  nameKey: Uint8Array | null;
  // The key the machine signs with; null until a browser has met it.
  pub: Uint8Array | null;
  name: string;
}

// u16 count ‖ the machines by id, each: str16 machine_id ‖ u32 key_version ‖ u32 epoch ‖ name
// key[32] ‖ E[32] ‖ u16 length ‖ name.
export function encodeNames(ms: readonly MachineNames[]): Uint8Array {
  const sorted = [...ms].sort((x, y) => (x.machineId < y.machineId ? -1 : 1));
  const parts = sorted.flatMap((m) => {
    const name = new TextEncoder().encode(label(m.name));
    return [
      encodeStr16(m.machineId),
      u32(m.keyVersion),
      u32(m.epoch),
      exact(m.nameKey ?? new Uint8Array(KEY), KEY, 'name key'),
      exact(m.pub ?? new Uint8Array(KEY), KEY, 'machine key'),
      u16(name.length),
      name,
    ];
  });
  const out = concat([u16(sorted.length), ...parts]);
  // What this writes, every reader takes.
  parseNames(out);
  return out;
}

const isZero = (b: Uint8Array) => b.every((c) => c === 0);

function parseNames(b: Uint8Array): MachineNames[] {
  const r = new Reader(b);
  const n = r.u16();
  need(n <= MAX_MACHINES, 'count');
  const out: MachineNames[] = [];
  let last = '';
  for (let i = 0; i < n; i++) {
    const machineId = r.str16();
    const keyVersion = r.u32();
    const epoch = r.u32();
    const key = r.take(KEY);
    const pub = r.take(KEY);
    const name = label(text(r.take(r.u16())));
    const none = isZero(key);
    const unmet = isZero(pub);
    need(machineId > last && keyVersion >= 1 && (epoch === 0) === none, 'machine');
    need(unmet || isStrictPoint(pub), 'machine key');
    last = machineId;
    out.push({ machineId, keyVersion, epoch, nameKey: none ? null : key, pub: unmet ? null : pub, name });
  }
  r.done();
  return out;
}

function encodeWorkspace(s: WorkspaceState): Uint8Array {
  validateType(SCHEMA, 'workspace_state', s);
  return new TextEncoder().encode(JSON.stringify(s));
}

function parseWorkspace(b: Uint8Array): WorkspaceState {
  const v = parseStrictJSON(text(b), SCHEMA.max_depth);
  validateType(SCHEMA, 'workspace_state', v);
  return v as WorkspaceState;
}

export const openNames = (held: HeldAccount, blob: Uint8Array) => openDoc(held, 'names', blob, parseNames);

export const openWorkspace = (held: HeldAccount, blob: Uint8Array) =>
  openDoc(held, 'workspace', blob, parseWorkspace);

// Null when it must not be written (nextDoc); rejects when what is given is not valid.
export const sealNames = async (
  held: HeldAccount,
  wraps: Uint8Array,
  stored: Uint8Array | null,
  ms: readonly MachineNames[],
) => nextDoc(held, wraps, stored, 'names', encodeNames(ms));

export const sealWorkspace = async (
  held: HeldAccount,
  wraps: Uint8Array,
  stored: Uint8Array | null,
  s: WorkspaceState,
) => nextDoc(held, wraps, stored, 'workspace', encodeWorkspace(s));
