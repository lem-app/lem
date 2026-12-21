// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// This browser's own key. Machines admit a connection only on its signature over that very
// connection, and this page checks a machine only against the key it pinned when the person linked
// the two in the machine's terminal: the control plane can relay, and can neither stand in for the
// browser nor for the machine.

import {
  bytesEqual,
  decodeBase64Url,
  encodeBase64Url,
  permitHash,
  verifyEd25519,
} from '@lem/runtime/lem-protocol.js';
import {
  browserName,
  delegationMessage,
  deviceProofMessage,
  isNameText,
  keyFingerprint,
  lowS,
  rosterAckMessage,
  sha256,
  ZERO32,
} from './codec';
import { ProblemError } from '@/api/client';
import { packGrant } from './delegation';
import { opProofMessage, secretProofMessage, type OpBinding, type SecretBinding } from './operate';
import { tabOrigin } from '@/lib/own-tab';
import {
  accountKeys,
  boxesFor,
  boxPublic,
  newAccountKey,
  newBoxKey,
  openNote,
  sealNote,
  type Note,
} from './account';
import {
  CHECKPOINT_EVERY,
  entryJson,
  entryMessage,
  extendRoster,
  hashedChain,
  isMember,
  parseEntry,
  rosterAfter,
  trimRoster,
  verifyRoster,
  type RosterEntry,
  type RosterHead,
} from './roster';
import type { DeviceStore, HeldSecret, MachinePin, StoredChain, StoredIdentity } from './store';

export type { HeldSecret, MachinePin } from './store';

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
export const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;
export const ROSTER_LOCK = 'lem-roster';
// How long forgetting this browser waits for its machines to confirm its removal before its keys go.
export const FORGET_WAIT_MS = 5_000;

export interface Identity {
  keys: CryptoKeyPair;
  pub: Uint8Array;
  // The box key the account key is sealed to.
  box: CryptoKeyPair;
  boxPub: Uint8Array;
  // Notices of entries up to this sequence were seen here, and those in seen after it.
  ack: number;
  seen: ReadonlySet<number>;
  dk: Uint8Array;
  root: Uint8Array;
  seq: number;
  head: Uint8Array;
  // The roster, first entry first, each text as signed.
  entries: string[];
  fingerprint: string;
  // The origin suffix pinned with the key: every frame and tab origin is made under it.
  suffix: string;
}

export interface ProofInput {
  cpOrigin: string;
  cid: string;
  machineId: string;
  keyVersion: number;
  permit: string;
  res: string;
  act: 'terminal.attach' | 'app.open';
  fpH: Uint8Array;
  fpB: Uint8Array;
  // The roster the machine holds, as its offer carried it; absent when it carried none.
  chain?: readonly string[];
}

// As the answer carries it. rc: the entries the machine lacks, when it is behind this browser.
// dg: from a resource's own tab, the browser's delegation to the tab's key, which made dp.
export interface DeviceProof {
  dk: string;
  dp: string;
  rs: number;
  rh: string;
  rc?: string[];
  dg?: string;
}

// As an operation request carries it. rc: every roster entry after the first, so a machine that is
// behind this browser can catch up; the machine passes over those it holds.
export interface OperationProof {
  dk: string;
  dp: string;
  rs: number;
  rh: string;
  ctr: number;
  rc?: string[];
}

// The machine holds a roster this browser cannot take: another account's set of browsers
// ('foreign'), or one that went another way from the same start ('fork').
// 'removed': this browser is no longer on the roster. 'gap': the two share no entry to compare,
// because one is more than a kept window behind the other.
export class RosterRefused extends Error {
  constructor(readonly why: 'foreign' | 'fork' | 'removed' | 'gap') {
    super(
      why === 'foreign'
        ? 'the machine holds another roster'
        : why === 'fork'
          ? 'roster conflict'
          : why === 'removed'
            ? 'this browser was removed'
            : 'the rosters share no entry',
    );
  }
}

// The page states another origin suffix than the one this browser's key was made under: its server
// put that value there, so nothing here is framed, opened, signed or asked for under it.
export class OriginRefused extends Error {
  constructor(
    readonly pinned: string,
    readonly served: string,
  ) {
    super('this page names another origin suffix than this browser was set up for');
  }
}

// This browser already holds a machine's key or another browser on its roster: joining another
// roster would drop what it has, so it does not.
export class AlreadySetUp extends Error {
  constructor() {
    super('this browser is already set up');
  }
}

// A machine's hello this browser does not pin: its key is pinned already under another machine id
// ('taken'), or the machine id holds another key and the person did not start a link of that very
// machine ('pinned'). A hello names its machine id itself, so neither is taken on its word.
export class PinRefused extends Error {
  constructor(readonly why: 'taken' | 'pinned') {
    super(
      why === 'taken' ? 'that key is pinned as another machine' : 'that machine is pinned to another key',
    );
  }
}

// What a connection needs of this browser.
export interface ConnectionDevice {
  pin(machineId: string): Promise<MachinePin | null>;
  prove(p: ProofInput): Promise<DeviceProof>;
}

// M_dev over this connection, signed under the roster head named by dk, seq and head.
export async function proofMessage(
  p: ProofInput,
  id: { dk: Uint8Array; seq: number; head: Uint8Array },
): Promise<Uint8Array> {
  return deviceProofMessage({
    cpOrigin: p.cpOrigin,
    cid: p.cid,
    machineId: p.machineId,
    keyVersion: p.keyVersion,
    permitHash: await permitHash(p.permit),
    res: p.res,
    act: p.act,
    fpH: p.fpH,
    fpB: p.fpB,
    dk: id.dk,
    rosterSeq: id.seq,
    head: id.head,
  });
}

export interface DelegateInput {
  cpOrigin: string;
  // The tab's label and the origins' port: its origin is made here, under the pinned suffix.
  tLabel: string;
  originPort: string;
  // The binding of the tab's key and its open's secret.
  binding: Uint8Array;
  machineId: string;
  res: string;
  // The machine as this browser pinned it: the tab checks the machine's offer against it.
  pin: MachinePin;
}

// Every P-256 signature leaves here with a low s: the verifiers refuse the other.
export async function signP1363(key: CryptoKey, msg: Uint8Array): Promise<Uint8Array> {
  const sig = new Uint8Array(await crypto.subtle.sign(SIG, key, msg));
  if (sig.length !== 64) throw new Error('not a P1363 signature');
  return lowS(sig);
}

async function signEntry(keys: CryptoKeyPair, e: Omit<RosterEntry, 'sig'>): Promise<string> {
  return entryJson({ ...e, sig: await signP1363(keys.privateKey, await entryMessage(e)) });
}

// A new key and box key, and a roster with them as the one member, the account's first key boxed
// to itself and its name sealed under that key; pinned to suffix.
export async function newIdentity(suffix: string, name = 'This browser'): Promise<StoredIdentity> {
  const keys = await crypto.subtle.generateKey(ALG, false, ['sign', 'verify']);
  const box = await newBoxKey();
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const dev = { sig: pub, box: await boxPublic(box) };
  const dk = await sha256(pub);
  const root = crypto.getRandomValues(new Uint8Array(32));
  const a = newAccountKey();
  const text = await signEntry(keys, {
    root,
    seq: 0,
    prev: ZERO32,
    op: 'add',
    devices: [dev],
    epoch: 0,
    boxes: await boxesFor(a, [dev], root, 0),
    by: dk,
    note: await sealNote(a, root, 0, { name, at: Date.now() }),
  });
  const head = await verifyRoster([text]);
  return { keys, box, entries: [text], root, seq: 0, head: head.hash, suffix, ack: 0 };
}

async function loaded(s: StoredIdentity & { box: CryptoKeyPair }): Promise<Identity> {
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', s.keys.publicKey));
  const dk = await sha256(pub);
  return {
    keys: s.keys,
    pub,
    box: s.box,
    boxPub: await boxPublic(s.box),
    ack: s.ack ?? s.seq,
    seen: new Set(s.seen ?? []),
    dk,
    root: s.root,
    seq: s.seq,
    head: s.head,
    entries: [...s.entries],
    fingerprint: keyFingerprint(dk),
    suffix: s.suffix,
  };
}

function withBox(s: StoredIdentity): StoredIdentity & { box: CryptoKeyPair } {
  if (s.box === undefined) throw new Error('this browser has no box key');
  return s as StoredIdentity & { box: CryptoKeyPair };
}

// Where the account's roster is kept between browsers: the control plane, which can withhold or
// replay it and can forge none of it.
// putRoster with replace stores any chain that verifies, from a session that signed in again
// recently; it throws a ProblemError reauth_required from one that did not.
export interface RosterSlot {
  roster(): Promise<{ version: number; entries?: string[]; acks?: RosterAck[] }>;
  putRoster(
    version: number,
    entries: string[],
    replace?: boolean,
  ): Promise<{ kind: 'stored'; version: number } | { kind: 'conflict'; version: number; entries: string[] }>;
}

// A restore asks for a fresh sign-in first.
export class StepUpNeeded extends Error {
  constructor() {
    super('a fresh sign-in is needed to restore the list of browsers');
    this.name = 'StepUpNeeded';
  }
}

// A machine's signed roster head (roster.ack), as the control plane relays and stores it.
export interface RosterAck {
  machine_id: string;
  rs: number;
  rh: string;
  kv: number;
  pn: number;
  sig: string;
}

// Sends the account's stored roster to one machine: the page's signaling socket.
export interface RosterCourier {
  deliver(machineId: string): Promise<void>;
}

export interface MachineConfirmation {
  machineId: string;
  hostname: string;
  confirmed: boolean;
  // Its signed head is at a sequence this browser holds, with another hash: the machine took a
  // roster that went another way, one the account's browsers never wrote together.
  other: boolean;
}

// The latest removal on the roster and, for each machine this browser pinned, whether that machine
// said under its own key that it holds a roster with the removal in it.
export interface RemovalStatus {
  seq: number;
  // Null when the removal is older than the entries this browser keeps.
  fingerprint: string | null;
  name: string | null;
  machines: MachineConfirmation[];
}

// 'ok': this browser is on the roster and agrees with what it was shown. 'fork': two rosters
// went different ways from one entry, and this browser writes to neither. 'gap': the stored
// roster begins after this browser's ends. 'foreign': the stored roster does not connect to this
// browser's at all, and nothing of it is believed. 'removed': a member removed this browser.
export type RosterState = 'ok' | 'fork' | 'gap' | 'foreign' | 'removed';

// How a chain from elsewhere stands to the one this browser holds, judged only by whether it
// extends this browser's own: 'behind' carries the entries that do.
type Relation = { kind: 'same' | 'ahead' | 'fork' | 'gap' | 'foreign' } | { kind: 'behind'; after: string[] };

// How often a write reads the stored roster again after another write took its place. Each try
// is a read, a signature and a write: against a member writing once a second (its whole budget
// at the control plane), a try is lost only when that write lands inside it, so ten tries all
// lost is about p^10 for p the try's share of a second (about 0.2 on a slow link: 1 in 10^7).
export const WRITE_TRIES = 10;

// The stored roster kept changing under a write, which was therefore not made.
const toHexKey = (b: Uint8Array) => encodeBase64Url(b);

export class RosterNotStored extends Error {
  constructor() {
    super('Not saved: your list of browsers kept changing. Try again.');
  }
}

export interface BrowserRow {
  dk: Uint8Array;
  fingerprint: string;
  name: string | null;
  me: boolean;
  // From the entry that added it, when this browser holds that entry and can read its note.
  addedAt: number | null;
  addedBy: string | null;
}

// An entry another browser made since this browser last looked.
export interface RosterNotice {
  seq: number;
  op: 'add' | 'machine' | 'remove';
  // A browser's key fingerprint, or a machine's id.
  subject: string;
  subjectDk?: Uint8Array;
  name: string | null;
  at: number | null;
  by: string;
  // Still on the roster: the one action, Remove, applies.
  removable: boolean;
}

type Locks = Pick<LockManager, 'request'>;

function defaultLocks(): Locks | null {
  return typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : null;
}

export class Device implements ConnectionDevice {
  readonly name: string;
  // The suffix this page was served with: compared with the pinned one, never used on its own.
  readonly served: string;
  private id: Promise<Identity> | null = null;
  private pinned: Map<string, MachinePin> | null = null;
  private loading: Promise<Map<string, MachinePin>> | null = null;
  private readonly listeners = new Set<() => void>();
  private slot: RosterSlot | null;
  private stateNow: RosterState = 'ok';
  // Set once forget ran: this page makes no new key; the next sign-in does.
  private forgotten = false;
  private courier: RosterCourier | null = null;
  // Each machine's latest head that verified under the key pinned for it.
  private readonly acks = new Map<string, { pn: number; rs: number; rh: Uint8Array }>();

  constructor(
    readonly userId: string,
    private readonly store: DeviceStore,
    opts: { suffix: string; locks?: Locks | null; name?: string; slot?: RosterSlot },
  ) {
    this.slot = opts.slot ?? null;
    this.served = opts.suffix;
    this.locks = opts.locks === undefined ? defaultLocks() : opts.locks;
    this.name = opts.name ?? browserName(typeof navigator === 'undefined' ? '' : navigator.userAgent);
  }

  private readonly locks: Locks | null;

  // Made once per browser profile and user: two tabs signing in at once take turns under the lock,
  // and without locks the store's first write wins and both use it. Refused with OriginRefused
  // when the page names another suffix than the kept one, whichever tab made it.
  identity(): Promise<Identity> {
    if (this.forgotten) return Promise.reject(new Error('this browser was forgotten'));
    this.id ??= (async () => {
      const run = async (): Promise<StoredIdentity> => {
        const had = await this.store.identity(this.userId);
        if (had !== null && had.box !== undefined) return had;
        // A record from before box keys is on no roster that verifies now, nor are the machines it
        // pinned: nothing of it can be used, and a new key starts in its place.
        if (had !== null) await this.store.forget(this.userId);
        return this.store.keepIdentity(this.userId, await newIdentity(this.served, this.name));
      };
      const s = this.locks === null ? await run() : await this.locks.request(ROSTER_LOCK, run);
      // A record with no suffix is refused like a mismatch: taking the page's would let the server
      // choose it, and a new key would drop the roster and pins this one holds.
      if (s.suffix !== this.served) throw new OriginRefused(s.suffix, this.served);
      return loaded(withBox(s));
    })();
    this.id.catch(() => {
      this.id = null;
    });
    return this.id;
  }

  private underLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.locks === null ? fn() : this.locks.request(ROSTER_LOCK, fn);
  }

  private async remember(s: StoredIdentity): Promise<Identity> {
    if (s.suffix !== this.served) throw new OriginRefused(s.suffix, this.served);
    const v = await loaded(withBox(s));
    this.id = Promise.resolve(v);
    this.emit();
    return v;
  }

  // The roster as stored now: another tab may have grown it since this page read it.
  async current(): Promise<Identity> {
    const id = await this.identity();
    const s = await this.store.identity(this.userId);
    if (s === null || bytesEqual(s.head, id.head)) return id;
    return this.remember({ ...s, suffix: id.suffix });
  }

  // The pinned suffix, which every frame and tab origin of this browser is made under.
  async originSuffix(): Promise<string> {
    return (await this.identity()).suffix;
  }

  private async replace(from: Identity, to: StoredChain): Promise<Identity> {
    if (!(await this.store.replaceChain(this.userId, from.head, to))) {
      throw new Error('the roster changed in another tab');
    }
    const s = await this.store.identity(this.userId);
    if (s === null) throw new Error('the roster was not stored');
    return this.remember({ ...s, suffix: from.suffix });
  }

  // The machine's roster against this browser's, compared by sequence: the same, or one ahead of
  // the other. What follows this browser's head is taken only as an extension of it, so a chain
  // from elsewhere never replaces what this browser trusts; what the machine lacks is returned for
  // the answer to carry.
  async reconcile(chain: readonly string[]): Promise<{ id: Identity; rc?: string[] }> {
    let theirSeq: number;
    try {
      theirSeq = parseEntry(chain.at(-1) as string).seq;
    } catch {
      throw new RosterRefused('foreign');
    }
    const settle = async (id: Identity): Promise<{ id: Identity; rc?: string[]; after?: string[] }> => {
      const r = await this.relate(id, chain);
      switch (r.kind) {
        case 'same':
          return { id };
        case 'ahead': {
          const rc = rosterAfter(id.entries, theirSeq);
          if (rc === null) throw new RosterRefused('gap');
          return { id, rc };
        }
        case 'behind':
          return { id, after: r.after };
        case 'fork':
          this.setState('fork');
          throw new RosterRefused('fork');
        default:
          throw new RosterRefused(r.kind);
      }
    };
    const first = await settle(await this.current());
    if (first.after === undefined) return first;
    // Read again under the lock: another tab may be growing the same roster.
    return this.underLock(async () => {
      const again = await settle(await this.current());
      if (again.after === undefined) return again;
      return { id: await this.take(again.id, again.after) };
    });
  }

  // theirs against id's chain. The newest entry both hold, by sequence and hash, is where they
  // meet; what theirs has after it counts only when it extends id's chain at that entry, checked
  // entry by entry from id's own trusted entries. A chain that meets id's nowhere, or does not
  // extend it from where it meets, is not this browser's: never a fork, never taken.
  private async relate(id: Identity, theirs: readonly string[]): Promise<Relation> {
    if (theirs.length === 0) return { kind: 'ahead' };
    let theirH: { seq: number; hash: Uint8Array }[];
    try {
      if (theirs.some((t) => !bytesEqual(parseEntry(t).root, id.root))) return { kind: 'foreign' };
      theirH = await hashedChain(theirs);
    } catch {
      return { kind: 'foreign' };
    }
    const mine = await hashedChain(id.entries);
    const held = new Map(mine.map((h) => [h.seq, h.hash]));
    let meet = -1;
    for (let i = theirH.length - 1; i >= 0 && meet < 0; i--) {
      const h = theirH[i] as { seq: number; hash: Uint8Array };
      const m = held.get(h.seq);
      if (m !== undefined && bytesEqual(m, h.hash)) meet = i;
    }
    if (meet < 0) return { kind: (theirH[0] as { seq: number }).seq > id.seq ? 'gap' : 'foreign' };
    const at = (theirH[meet] as { seq: number }).seq;
    const mineAt = mine.findIndex((h) => h.seq === at);
    const theirAfter = theirs.slice(meet + 1);
    const ownAfter = id.entries.length - mineAt - 1;
    if (theirAfter.length === 0) return { kind: ownAfter === 0 ? 'same' : 'ahead' };
    try {
      const base =
        ownAfter === 0 ? await this.headOf(id) : await verifyRoster(id.entries.slice(0, mineAt + 1));
      await extendRoster(base, theirAfter);
    } catch {
      return { kind: 'foreign' };
    }
    return ownAfter === 0 ? { kind: 'behind', after: theirAfter } : { kind: 'fork' };
  }

  // Takes entries that follow id's head, checked entry by entry against it. Under the lock.
  private async take(id: Identity, after: readonly string[]): Promise<Identity> {
    const next = await extendRoster(await this.headOf(id), after);
    const out = await this.replace(id, {
      entries: trimRoster([...id.entries, ...after]),
      root: next.root,
      seq: next.seq,
      head: next.hash,
    });
    await this.adoptMachines(out, after);
    return out;
  }

  // A machine a member pinned is pinned here too, where this browser has no pin for that id: the
  // pin is the member's signed word, not the control plane's.
  private async adoptMachines(id: Identity, texts: readonly string[]): Promise<void> {
    const keys = await accountKeys(id.entries, id);
    let added = false;
    for (const t of texts) {
      const e = parseEntry(t);
      if (e.op !== 'machine' || e.machine === undefined || bytesEqual(e.by, id.dk)) continue;
      const note = await this.noteOf(e, keys);
      const hostname = note?.name !== undefined && isNameText(note.name) ? note.name : e.machine.id;
      const pin = { pub: encodeBase64Url(e.machine.key), key_version: e.machine.mkv, hostname };
      if (await this.store.addPin(this.userId, e.machine.id, pin)) added = true;
    }
    if (added) {
      this.pinned = await this.store.pins(this.userId);
      this.emit();
    }
  }

  private async noteOf(e: RosterEntry, keys: Map<number, Uint8Array>): Promise<Note | null> {
    const a = keys.get(e.epoch);
    return a === undefined || e.note === undefined ? null : openNote(a, e.root, e.seq, e.note);
  }

  // The head of a stored chain, verified once per head: every chain was verified before it was
  // stored, so this is the members and epoch it ends at, not a new judgement of it.
  private verified: RosterHead | null = null;
  private async headOf(id: Identity): Promise<RosterHead> {
    if (this.verified !== null && bytesEqual(this.verified.hash, id.head)) return this.verified;
    const h = await verifyRoster(id.entries);
    this.verified = h;
    return h;
  }

  // The account keys this browser opens from a chain, once per head: a write's retries need them
  // again at once.
  private opened: { head: Uint8Array; keys: Map<number, Uint8Array> } | null = null;
  private async keysOf(id: Identity): Promise<Map<number, Uint8Array>> {
    if (this.opened !== null && bytesEqual(this.opened.head, id.head)) return this.opened.keys;
    const keys = await accountKeys(id.entries, id);
    this.opened = { head: id.head, keys };
    return keys;
  }

  // Where the account's roster is kept: set once the page has its signed-in API.
  useSlot(slot: RosterSlot): void {
    this.slot = slot;
  }

  // How the stored roster is sent to a machine: set once the page has its signaling socket.
  useCourier(courier: RosterCourier): void {
    this.courier = courier;
  }

  // A machine's roster head, taken only when it verifies under the key this browser pinned for that
  // machine and key version, over this browser's own root: the control plane relays
  // acknowledgements and can make none, and one of another account's roster says nothing here. A
  // machine's head only moves forward between replaces of its roster, and pn counts those, so an
  // older one than held is dropped: replaying one from before cannot take a confirmation back, or
  // stand in for what the machine holds since lem approve --replace.
  private pulledFor = -1;
  async takeAck(a: RosterAck): Promise<boolean> {
    const pin = (await this.loadPins()).get(a.machine_id);
    if (pin === undefined || pin.key_version !== a.kv) return false;
    let rh: Uint8Array;
    let sig: Uint8Array;
    try {
      rh = decodeBase64Url(a.rh);
      sig = decodeBase64Url(a.sig);
      if (rh.length !== 32) return false;
    } catch {
      return false;
    }
    const id = await this.current();
    const msg = rosterAckMessage(a.machine_id, a.kv, a.pn, id.root, a.rs, rh);
    if (!(await verifyEd25519(decodeBase64Url(pin.pub), msg, sig))) return false;
    // A machine holds more of this roster than this page: another browser wrote to it, perhaps a
    // removal, after which this page's held secrets no longer open. Read once per head.
    if (a.rs > id.seq && a.rs > this.pulledFor) {
      this.pulledFor = a.rs;
      void this.sync().catch(() => {});
    }
    const had = this.acks.get(a.machine_id);
    if (
      had !== undefined &&
      (had.pn > a.pn || (had.pn === a.pn && (had.rs > a.rs || (had.rs === a.rs && bytesEqual(had.rh, rh)))))
    )
      return true;
    this.acks.set(a.machine_id, { pn: a.pn, rs: a.rs, rh });
    this.emit();
    return true;
  }

  // The latest removal this browser holds, and which of its machines confirmed it: a machine whose
  // verified head is at or after the removal, with the hash this browser's own roster has there.
  // A machine that never answered, or answered with an older head or another roster's, is not.
  async removal(): Promise<RemovalStatus | null> {
    const id = await this.current();
    let last: RosterEntry | null = null;
    for (const t of id.entries) {
      const e = parseEntry(t);
      if (e.op === 'remove') last = e;
    }
    const gone = last?.devices[0];
    const hashed = await hashedChain(id.entries);
    // A removal older than the entries kept still happened: the epoch says so. A machine confirms
    // it only with a head among the entries kept, all of which come after it.
    const seq =
      last !== null && gone !== undefined
        ? last.seq
        : (await this.headOf(id)).epoch > 0
          ? (hashed[0] as { seq: number }).seq
          : null;
    if (seq === null) return null;
    const hashes = new Map(hashed.map((h) => [h.seq, h.hash]));
    const machines: MachineConfirmation[] = [];
    for (const [machineId, pin] of await this.allPins()) {
      const a = this.acks.get(machineId);
      const at = a === undefined ? undefined : hashes.get(a.rs);
      const same = at !== undefined && a !== undefined && bytesEqual(at, a.rh);
      machines.push({
        machineId,
        hostname: pin.hostname,
        confirmed: a !== undefined && a.rs >= seq && same,
        other: at !== undefined && !same,
      });
    }
    machines.sort((x, y) => x.hostname.localeCompare(y.hostname));
    const dk = gone === undefined || last === null ? null : await sha256(gone.sig);
    return {
      seq,
      fingerprint: dk === null ? null : keyFingerprint(dk),
      name: dk === null ? null : ((await this.namesOf(id)).get(encodeBase64Url(dk)) ?? null),
      machines,
    };
  }

  // Asks for the stored roster to be sent to each machine that has not confirmed the latest
  // removal. A machine that is off gets it at its next connection, which carries the roster too.
  async deliverRemoval(): Promise<void> {
    const st = await this.removal();
    const courier = this.courier;
    if (st === null || courier === null) return;
    await Promise.all(
      st.machines.filter((m) => !m.confirmed).map((m) => courier.deliver(m.machineId).catch(() => {})),
    );
  }

  private async namesOf(id: Identity): Promise<Map<string, string>> {
    const keys = await accountKeys(id.entries, id);
    const names = new Map<string, string>();
    for (const t of id.entries) {
      const e = parseEntry(t);
      const dev = e.devices[0];
      if (e.op !== 'add' || dev === undefined) continue;
      const note = await this.noteOf(e, keys);
      if (note?.name !== undefined) names.set(encodeBase64Url(await sha256(dev.sig)), note.name);
    }
    return names;
  }

  rosterState(): RosterState {
    return this.stateNow;
  }

  // A browser that holds more than its own first entry, or a machine: what it holds is the
  // account's, and nothing in the account's slot may stand in for it.
  private async linked(id: Identity): Promise<boolean> {
    return id.seq > 0 || (await this.loadPins()).size > 0;
  }

  // Whether this browser can put its own list back where the account's is kept.
  async canRestore(): Promise<boolean> {
    return this.slot !== null && this.stateNow === 'foreign' && (await this.linked(await this.current()));
  }

  // Puts this browser's chain in the account's slot over what is there, which no browser of the
  // account continues (or nothing, where this chain starts at a checkpoint). The control plane
  // stores it only for a session that signed in again recently. Nothing a browser or machine
  // holds changes by it: each takes only what extends its own.
  async restore(): Promise<RosterState> {
    const slot = this.slot;
    if (slot === null || !(await this.canRestore())) return this.stateNow;
    return this.underLock(async () => {
      for (let i = 0; i < WRITE_TRIES; i++) {
        const got = await slot.roster();
        const cur = await this.current();
        const theirs = got.entries ?? [];
        const rel = await this.relate(cur, theirs);
        // Another browser of the account restored it meanwhile, or the host stopped serving
        // another: the ordinary path from here.
        if (rel.kind !== 'foreign' && theirs.length > 0) break;
        let r;
        try {
          r = await slot.putRoster(got.version, cur.entries, true);
        } catch (e) {
          if (e instanceof ProblemError && e.problem.code === 'reauth_required') throw new StepUpNeeded();
          throw e;
        }
        if (r.kind === 'conflict') continue;
        this.stateNow = 'ok';
        await this.judgeMembership(cur);
        this.emit();
        return this.stateNow;
      }
      return this.stateNow;
    }).then(async (st) => (st === 'foreign' ? this.sync() : st));
  }

  private setState(s: RosterState): void {
    if (this.stateNow === s) return;
    this.stateNow = s;
    this.emit();
  }

  private async judgeMembership(id: Identity): Promise<void> {
    if (this.stateNow === 'fork') return;
    this.setState(isMember(await this.headOf(id), id.dk) ? 'ok' : 'removed');
  }

  // This browser's roster against the one kept for the account: takes what extends this browser's,
  // stores this browser's where the account's is a part of it, and reports one that went another
  // way. A browser of one that was never linked writes nothing: the account's roster is not its.
  async sync(): Promise<RosterState> {
    if (this.slot === null) return this.stateNow;
    await this.identity();
    for (let i = 0; i < WRITE_TRIES; i++) {
      const got = await this.slot.roster();
      for (const a of got.acks ?? []) await this.takeAck(a);
      const theirs = got.entries ?? [];
      const id = await this.current();
      const rel = await this.relate(id, theirs);
      // An empty slot takes a chain only from its first entry: one kept from a checkpoint is, for
      // what this browser can do, as if the slot held another account's.
      const unstorable = theirs.length === 0 && id.seq > 0 && parseEntry(id.entries[0] as string).seq !== 0;
      if (rel.kind === 'fork' || rel.kind === 'gap' || rel.kind === 'foreign' || unstorable) {
        const kind: RosterState = unstorable ? 'foreign' : (rel.kind as RosterState);
        if (kind === 'foreign' && !(await this.linked(id))) return this.stateNow;
        this.setState(kind);
        return kind;
      }
      if (rel.kind === 'behind') {
        await this.underLock(async () => {
          const cur = await this.current();
          const again = await this.relate(cur, theirs);
          if (again.kind === 'behind') await this.take(cur, again.after);
        });
      }
      // Never a first entry alone: a browser stores its roster once it holds something to share.
      if (rel.kind === 'ahead' && id.seq > 0) {
        const r = await this.slot.putRoster(got.version, id.entries);
        if (r.kind === 'conflict') continue;
      }
      if (this.stateNow === 'gap' || this.stateNow === 'foreign') this.stateNow = 'ok';
      await this.judgeMembership(await this.current());
      return this.stateNow;
    }
    return this.stateNow;
  }

  // Appends entries this browser signs, on the stored chain under the lock: a checkpoint first
  // where the next sequence is one, then op. build is given the head it extends and the account
  // keys this browser holds.
  private async write(
    build: (
      head: RosterHead,
      id: Identity,
      keys: Map<number, Uint8Array>,
    ) => Promise<Omit<RosterEntry, 'sig' | 'root' | 'seq' | 'prev' | 'by'>>,
  ): Promise<Identity> {
    if (this.stateNow !== 'ok')
      throw new RosterRefused(this.stateNow === 'removed' ? 'removed' : this.stateNow);
    await this.identity();
    // Read the stored roster, take what extends this browser's, build on that head, store it over
    // the version read, and keep it here only once stored: an entry the account's roster does not
    // hold is not made, so nothing here says done before it is.
    return this.underLock(async () => {
      for (let i = 0; i < WRITE_TRIES; i++) {
        let cur = await this.current();
        let version = 0;
        if (this.slot !== null) {
          const got = await this.slot.roster();
          const rel = await this.relate(cur, got.entries ?? []);
          if (rel.kind === 'fork' || rel.kind === 'gap' || rel.kind === 'foreign') {
            if (!(rel.kind === 'foreign' && !(await this.linked(cur)))) this.setState(rel.kind);
            throw new RosterRefused(rel.kind);
          }
          if (rel.kind === 'behind') cur = await this.take(cur, rel.after);
          version = got.version;
        }
        let head = await this.headOf(cur);
        if (!isMember(head, cur.dk)) {
          this.setState('removed');
          throw new RosterRefused('removed');
        }
        const keys = await this.keysOf(cur);
        const texts: string[] = [];
        const append = async (body: Omit<RosterEntry, 'sig' | 'root' | 'seq' | 'prev' | 'by'>) => {
          const text = await signEntry(cur.keys, {
            root: head.root,
            seq: head.seq + 1,
            prev: head.hash,
            by: cur.dk,
            ...body,
          });
          head = await extendRoster(head, [text]);
          texts.push(text);
        };
        if ((head.seq + 1) % CHECKPOINT_EVERY === 0) {
          const a = keys.get(head.epoch);
          if (a === undefined)
            throw new Error('this browser holds no account key to write a checkpoint with');
          await append({
            op: 'checkpoint',
            devices: head.members.map((m) => ({ sig: m.sig, box: m.box })),
            epoch: head.epoch,
            boxes: await boxesFor(a, head.members, head.root, head.epoch),
          });
        }
        await append(await build(head, cur, keys));
        const entries = trimRoster([...cur.entries, ...texts]);
        if (this.slot !== null && (await this.slot.putRoster(version, entries)).kind === 'conflict') continue;
        return this.replace(cur, { entries, root: head.root, seq: head.seq, head: head.hash });
      }
      throw new RosterNotStored();
    });
  }

  // Adds another browser's key to this browser's roster, signed by this browser, with the account
  // key boxed to its box key.
  async addBrowser(sig: Uint8Array, box: Uint8Array, name?: string): Promise<Identity> {
    return this.write(async (head, _id, keys) => {
      const a = keys.get(head.epoch);
      if (a === undefined) throw new Error('this browser holds no account key to add a browser with');
      const dev = { sig, box };
      return {
        op: 'add',
        devices: [dev],
        epoch: head.epoch,
        boxes: await boxesFor(a, [dev], head.root, head.epoch),
        note: await sealNote(a, head.root, head.seq + 1, { ...(name ? { name } : {}), at: Date.now() }),
      };
    });
  }

  // Removes a browser: a new epoch, and a new account key boxed to every browser that stays, so
  // the removed one learns no key from here on. Refused for the last browser.
  async removeBrowser(dk: Uint8Array): Promise<Identity> {
    // The new key and its boxes depend only on the epoch and who stays: made once and kept across
    // tries, so a try lost to another write is redone with one signature, not a box per member.
    let made: { key: string; a: Uint8Array; boxes: RosterEntry['boxes'] } | null = null;
    const out = await this.write(async (head) => {
      const gone = head.members.find((m) => bytesEqual(m.dk, dk));
      if (gone === undefined) throw new Error('that browser is not on the roster');
      const rest = head.members.filter((m) => m !== gone);
      if (rest.length === 0) throw new Error('the last browser stays');
      const epoch = head.epoch + 1;
      const key = [toHexKey(head.root), epoch, ...rest.map((m) => toHexKey(m.dk))].join(':');
      if (made?.key !== key) {
        const a = newAccountKey();
        made = { key, a, boxes: await boxesFor(a, rest, head.root, epoch) };
      }
      return {
        op: 'remove',
        devices: [{ sig: gone.sig, box: gone.box }],
        epoch,
        boxes: made.boxes,
        note: await sealNote(made.a, head.root, head.seq + 1, { at: Date.now() }),
      };
    });
    // Not done until the machines have it: each is sent the stored roster now, and answers with
    // its head under its own key.
    await this.deliverRemoval().catch(() => {});
    return out;
  }

  // Records a machine this browser pinned, so the account's other browsers pin it and are told.
  private async recordMachine(machineId: string, pin: MachinePin): Promise<void> {
    await this.write(async (head, _id, keys) => {
      const a = keys.get(head.epoch);
      const seq = head.seq + 1;
      return {
        op: 'machine',
        devices: [],
        machine: { id: machineId, key: decodeBase64Url(pin.pub), mkv: pin.key_version },
        epoch: head.epoch,
        boxes: [],
        ...(a === undefined
          ? {}
          : { note: await sealNote(a, head.root, seq, { name: pin.hostname, at: Date.now() }) }),
      };
    });
  }

  // The browsers on the roster now, this one first.
  async browsers(): Promise<BrowserRow[]> {
    const id = await this.current();
    const head = await this.headOf(id);
    const keys = await accountKeys(id.entries, id);
    const added = new Map<string, { at: number | null; by: Uint8Array; name: string | null }>();
    const names = new Map<string, string>();
    for (const t of id.entries) {
      const e = parseEntry(t);
      if (e.op !== 'add') continue;
      const dk = await sha256((e.devices[0] as { sig: Uint8Array }).sig);
      const note = await this.noteOf(e, keys);
      const k = encodeBase64Url(dk);
      if (note?.name !== undefined) names.set(k, note.name);
      added.set(k, { at: note?.at ?? null, by: e.by, name: note?.name ?? null });
    }
    const rows = head.members.map((m): BrowserRow => {
      const k = encodeBase64Url(m.dk);
      const me = bytesEqual(m.dk, id.dk);
      const a = added.get(k);
      const by = a === undefined || bytesEqual(a.by, m.dk) ? null : a.by;
      return {
        dk: m.dk,
        fingerprint: keyFingerprint(m.dk),
        name: me ? this.name : (names.get(k) ?? null),
        me,
        addedAt: a?.at ?? null,
        addedBy: by === null ? null : (names.get(encodeBase64Url(by)) ?? keyFingerprint(by)),
      };
    });
    return rows.sort((x, y) => Number(y.me) - Number(x.me));
  }

  // What other browsers changed since this one last looked, oldest first: from the roster's own
  // signed entries, never the control plane's word.
  async notices(): Promise<RosterNotice[]> {
    const id = await this.current();
    const head = await this.headOf(id);
    const keys = await accountKeys(id.entries, id);
    const names = new Map<string, string>();
    const out: RosterNotice[] = [];
    for (const t of id.entries) {
      const e = parseEntry(t);
      const note = await this.noteOf(e, keys);
      const dev = e.devices[0];
      const dk = dev === undefined ? null : await sha256(dev.sig);
      if (e.op === 'add' && dk !== null && note?.name !== undefined)
        names.set(encodeBase64Url(dk), note.name);
      if (e.seq <= id.ack || id.seen.has(e.seq) || bytesEqual(e.by, id.dk) || e.op === 'checkpoint') continue;
      const by = names.get(encodeBase64Url(e.by)) ?? keyFingerprint(e.by);
      if (e.op === 'machine' && e.machine !== undefined) {
        out.push({
          seq: e.seq,
          op: 'machine',
          subject: e.machine.id,
          name: note?.name ?? null,
          at: note?.at ?? null,
          by,
          removable: true,
        });
      } else if (dk !== null) {
        out.push({
          seq: e.seq,
          op: e.op as 'add' | 'remove',
          subject: keyFingerprint(dk),
          subjectDk: dk,
          name: names.get(encodeBase64Url(dk)) ?? null,
          at: note?.at ?? null,
          by,
          removable: e.op === 'add' && isMember(head, dk) && !bytesEqual(dk, id.dk),
        });
      }
    }
    return out;
  }

  // The notice of the entry at seq was seen; those before it stay until each is.
  async acknowledge(seq: number): Promise<void> {
    await this.store.see(this.userId, seq);
    const s = await this.store.identity(this.userId);
    if (s !== null) await this.remember({ ...s, suffix: (await this.identity()).suffix });
  }

  // Removes this browser from the roster when another browser stays on it, waits up to waitMs for
  // its machines to confirm, then deletes its keys, roster and pins from this profile.
  // 'removed': the account's roster no longer lists it, and machines says which machines confirmed
  // it before the keys went. 'failed': the removal was not stored, and nothing here is deleted, so
  // the person can try again: deleting the key first would leave the browser, and the pop-out
  // tabs it delegated to, admitted with nobody able to sign its removal from here; so too while
  // the account's roster cannot be read as this browser's (foreign, a gap or a fork). 'kept': the
  // last browser: its key is deleted and its listing stays.
  async forget(
    waitMs = FORGET_WAIT_MS,
  ): Promise<{ out: 'removed' | 'kept' | 'failed'; machines: MachineConfirmation[] }> {
    let out: 'removed' | 'kept' = 'kept';
    let machines: MachineConfirmation[] = [];
    const id = await this.current();
    const head = await this.headOf(id);
    if (!isMember(head, id.dk)) out = 'removed';
    // The account's roster cannot be read as this browser's, which the host alone can cause:
    // nothing is deleted, as when the removal is not stored.
    else if (this.stateNow !== 'ok' && this.stateNow !== 'removed') return { out: 'failed', machines };
    else if (head.members.length > 1) {
      try {
        // Resolves only once the account's roster holds the removal.
        await this.removeBrowser(id.dk);
      } catch {
        return { out: 'failed', machines };
      }
      out = 'removed';
      machines = await this.confirmedWithin(waitMs);
    }
    this.forgotten = true;
    await this.store.forget(this.userId);
    this.id = null;
    this.pinned = null;
    this.acks.clear();
    this.emit();
    return { out, machines };
  }

  // The machines' confirmations of the latest removal, once all are in or ms has passed.
  private async confirmedWithin(ms: number): Promise<MachineConfirmation[]> {
    const deadline = Date.now() + ms;
    for (;;) {
      const st = await this.removal();
      const left = deadline - Date.now();
      if (st === null || st.machines.every((m) => m.confirmed) || left <= 0) return st?.machines ?? [];
      await new Promise<void>((resolve) => {
        let off = (): void => {};
        const t = setTimeout(() => {
          off();
          resolve();
        }, left);
        off = this.subscribe(() => {
          clearTimeout(t);
          off();
          resolve();
        });
      });
    }
  }

  // Whether this browser may join another's roster: only while it holds nothing to lose, its own
  // roster of one and no machine's key.
  async canJoin(): Promise<boolean> {
    const id = await this.current();
    const head = await this.headOf(id);
    if (head.members.length !== 1 || !isMember(head, id.dk)) return false;
    return (await this.store.pins(this.userId)).size === 0;
  }

  // This browser joins another browser's roster: the one place a chain is replaced by one that
  // does not extend it. Only a browser with nothing to lose joins (canJoin), so what is dropped is
  // its own roster of one; the machines it is given are pinned where it has no pin, never over one.
  // suffix: the one the adding browser sealed to it, which must be this browser's own.
  async joinRoster(
    entries: readonly string[],
    machines: readonly [string, MachinePin][],
    suffix: string,
  ): Promise<Identity> {
    const head = await verifyRoster(entries);
    const own = await this.identity();
    if (suffix !== own.suffix) throw new OriginRefused(own.suffix, suffix);
    if (!isMember(head, own.dk)) throw new Error('this browser is not on that roster');
    const id = await this.underLock(async () => {
      // Looked at again under the lock, against what is stored now.
      if (!(await this.canJoin())) throw new AlreadySetUp();
      return this.replace(await this.current(), {
        entries: [...entries],
        root: head.root,
        seq: head.seq,
        head: head.hash,
      });
    });
    for (const [machineId, pin] of machines) await this.store.addPin(this.userId, machineId, pin);
    // What happened before it joined is not news to it.
    await this.store.acknowledge(this.userId, head.seq);
    // Read back: what is stored is what this page uses.
    this.pinned = await this.store.pins(this.userId);
    this.emit();
    return id;
  }

  private loadPins(): Promise<Map<string, MachinePin>> {
    if (this.pinned !== null) return Promise.resolve(this.pinned);
    this.loading ??= this.store.pins(this.userId).then(
      (m) => {
        this.pinned ??= m;
        this.loading = null;
        this.emit();
        return this.pinned;
      },
      (e: unknown) => {
        this.loading = null;
        throw e;
      },
    );
    return this.loading;
  }

  async pin(machineId: string): Promise<MachinePin | null> {
    return (await this.loadPins()).get(machineId) ?? null;
  }

  async allPins(): Promise<Map<string, MachinePin>> {
    return new Map(await this.loadPins());
  }

  // Undefined until the pins were read.
  pinNow(machineId: string): MachinePin | null | undefined {
    if (this.pinned === null) {
      void this.loadPins().catch(() => {});
      return undefined;
    }
    return this.pinned.get(machineId) ?? null;
  }

  // The link ceremony's pin, under the roster lock, so two tabs' ceremonies are judged one after
  // the other. replaces: the pin the person was shown and chose to replace. Without it, or when the
  // pin held now is another, a machine id that is pinned keeps its key.
  async pinMachine(machineId: string, pin: MachinePin, opts: { replaces?: MachinePin } = {}): Promise<void> {
    await this.underLock(async (): Promise<boolean> => {
      const pins = await this.store.pins(this.userId);
      for (const [id, p] of pins) if (id !== machineId && p.pub === pin.pub) throw new PinRefused('taken');
      const had = pins.get(machineId);
      const changed = had !== undefined && (had.pub !== pin.pub || had.key_version !== pin.key_version);
      const shown =
        had !== undefined && opts.replaces?.pub === had.pub && opts.replaces.key_version === had.key_version;
      if (changed && !shown) throw new PinRefused('pinned');
      // Linked again, the machine may have made a new secret: the next operation asks it.
      await this.store.dropSecret(this.userId, machineId);
      await this.setPin(machineId, pin);
      return had === undefined || changed;
    }).then(async (isNew) => {
      // The pin stands whether or not the roster takes the entry: the other browsers then learn of
      // the machine at their next link of it instead.
      if (isNew) await this.recordMachine(machineId, pin).catch(() => {});
    });
  }

  // The machine's secret as this browser holds it, or null: then it asks the machine for it. One
  // asked for before a removal this browser now holds is dropped: the machine replaced it when it
  // took the removal, so an operation sealed under it would not run.
  async secret(machineId: string): Promise<HeldSecret | null> {
    const held = await this.store.secret(this.userId, machineId);
    if (held === null || (held.ae ?? 0) === (await this.accountEpoch())) return held;
    await this.store.dropSecret(this.userId, machineId);
    return null;
  }

  // Moved by each removal only.
  async accountEpoch(): Promise<number> {
    return (await this.headOf(await this.current())).epoch;
  }

  keepSecret(machineId: string, s: HeldSecret): Promise<void> {
    return this.store.keepSecret(this.userId, machineId, s);
  }

  dropSecret(machineId: string): Promise<void> {
    return this.store.dropSecret(this.userId, machineId);
  }

  // Only on the machine's signed word: a count the host made up is never taken here.
  countPast(machineId: string, n: number): Promise<void> {
    return this.store.countPast(this.userId, machineId, n);
  }

  async setPin(machineId: string, pin: MachinePin): Promise<void> {
    await this.store.setPin(this.userId, machineId, pin);
    const m = await this.loadPins();
    m.set(machineId, { ...pin });
    this.emit();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  // Signed under the head this browser holds once the machine's roster, if it sent one, was taken
  // into account; throws RosterRefused when it cannot be.
  async prove(p: ProofInput): Promise<DeviceProof> {
    const { id, rc } = p.chain === undefined ? { id: await this.current() } : await this.reconcile(p.chain);
    if (!isMember(await this.headOf(id), id.dk)) {
      this.setState('removed');
      throw new RosterRefused('removed');
    }
    const msg = await proofMessage(p, id);
    const dp = await signP1363(id.keys.privateKey, msg);
    return {
      dk: encodeBase64Url(id.dk),
      dp: encodeBase64Url(dp),
      rs: id.seq,
      rh: encodeBase64Url(id.head),
      ...(rc === undefined || rc.length === 0 ? {} : { rc }),
    };
  }

  // A new counter for every call, so a proof is never made twice for one counter: the machine takes
  // each once. One call per operation: each sending of it carries the same proof.
  async proveOperation(b: OpBinding, requestHash: Uint8Array): Promise<OperationProof> {
    const id = await this.current();
    const ctr = await this.store.takeCounter(this.userId, b.machineId);
    const msg = opProofMessage({ ...b, requestHash, dk: id.dk, rosterSeq: id.seq, head: id.head, ctr });
    const dp = await signP1363(id.keys.privateKey, msg);
    const rc = id.entries.slice(1);
    return {
      dk: encodeBase64Url(id.dk),
      dp: encodeBase64Url(dp),
      rs: id.seq,
      rh: encodeBase64Url(id.head),
      ctr,
      ...(rc.length === 0 ? {} : { rc }),
    };
  }

  // The proof for a request for the machine's secret: for this request's own key, with a counter
  // from the same count as operations, so the machine takes each once.
  async proveSecret(b: SecretBinding, epk: Uint8Array): Promise<OperationProof> {
    const id = await this.current();
    const ctr = await this.store.takeCounter(this.userId, b.machineId);
    const msg = secretProofMessage({ ...b, epk, dk: id.dk, rosterSeq: id.seq, head: id.head, ctr });
    const dp = await signP1363(id.keys.privateKey, msg);
    const rc = id.entries.slice(1);
    return {
      dk: encodeBase64Url(id.dk),
      dp: encodeBase64Url(dp),
      rs: id.seq,
      rh: encodeBase64Url(id.head),
      ctr,
      ...(rc.length === 0 ? {} : { rc }),
    };
  }

  // Lets a resource's own tab, which runs at another origin and cannot use this key, connect to
  // that one resource on that one machine with the tab's key: the machine admits it for as long as
  // this browser is on its roster. Signed under the roster as stored now; the tab brings that
  // roster to the machine.
  async delegate(o: DelegateInput): Promise<{ d: Uint8Array; entries: string[]; tOrigin: string }> {
    const id = await this.current();
    if (decodeBase64Url(o.pin.pub).length !== 32) throw new Error('not a machine key');
    const notAfterMs = 0;
    // Under the pinned suffix only: the page's own value is the server's word.
    const tOrigin = tabOrigin(o.tLabel, { originSuffix: id.suffix, originPort: o.originPort });
    const msg = delegationMessage({
      cpOrigin: o.cpOrigin,
      tOrigin,
      binding: o.binding,
      machineId: o.machineId,
      res: o.res,
      notAfterMs,
      dk: id.dk,
      rosterSeq: id.seq,
      head: id.head,
    });
    const sig = await signP1363(id.keys.privateKey, msg);
    const d = packGrant({
      sig,
      notAfterMs,
      dk: id.dk,
      seq: id.seq,
      head: id.head,
      machinePub: o.pin.pub,
      keyVersion: o.pin.key_version,
    });
    return { d, entries: [...id.entries], tOrigin };
  }
}
