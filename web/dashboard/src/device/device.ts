// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// This browser's own key. Machines admit a connection only on its signature over that very
// connection, and this page checks a machine only against the key it pinned when the person linked
// the two in the machine's terminal: the control plane can relay, and can neither stand in for the
// browser nor for the machine.

import { bytesEqual, decodeBase64Url, encodeBase64Url, permitHash } from '@lem/runtime/lem-protocol.js';
import {
  browserName,
  delegationMessage,
  deviceProofMessage,
  isNameText,
  keyFingerprint,
  sha256,
  ZERO32,
  ZERO65,
} from './codec';
import { packGrant } from './delegation';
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
  standing,
  trimRoster,
  verifyRoster,
  type RosterEntry,
  type RosterHead,
} from './roster';
import type { DeviceStore, MachinePin, StoredChain, StoredIdentity } from './store';

export type { MachinePin } from './store';

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
export const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;
export const ROSTER_LOCK = 'lem-roster';

export interface Identity {
  keys: CryptoKeyPair;
  pub: Uint8Array;
  // The box key the account key is sealed to; ZERO65 on the roster, and no pair, when set up before
  // box keys.
  box?: CryptoKeyPair;
  boxPub: Uint8Array;
  // Notices of entries up to this sequence were seen here.
  ack: number;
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

export async function signP1363(key: CryptoKey, msg: Uint8Array): Promise<Uint8Array> {
  const sig = new Uint8Array(await crypto.subtle.sign(SIG, key, msg));
  if (sig.length !== 64) throw new Error('not a P1363 signature');
  return sig;
}

export function genesisEntry(root: Uint8Array, pub: Uint8Array, dk: Uint8Array, sig: Uint8Array): string {
  return JSON.stringify({
    root: encodeBase64Url(root),
    seq: 0,
    prev: encodeBase64Url(ZERO32),
    op: 'add',
    device: { sig: encodeBase64Url(pub), box: encodeBase64Url(ZERO65) },
    epoch: 0,
    boxes: [],
    by: encodeBase64Url(dk),
    sig: encodeBase64Url(sig),
  });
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

async function loaded(s: StoredIdentity): Promise<Identity> {
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', s.keys.publicKey));
  const dk = await sha256(pub);
  return {
    keys: s.keys,
    pub,
    ...(s.box === undefined ? {} : { box: s.box }),
    boxPub: s.box === undefined ? ZERO65 : await boxPublic(s.box),
    ack: s.ack ?? s.seq,
    dk,
    root: s.root,
    seq: s.seq,
    head: s.head,
    entries: [...s.entries],
    fingerprint: keyFingerprint(dk),
    suffix: s.suffix,
  };
}

// Where the account's roster is kept between browsers: the control plane, which can withhold or
// replay it and can forge none of it.
export interface RosterSlot {
  roster(): Promise<{ version: number; entries?: string[] }>;
  putRoster(
    version: number,
    entries: string[],
  ): Promise<{ kind: 'stored'; version: number } | { kind: 'conflict'; version: number; entries: string[] }>;
}

// 'ok': this browser is on the roster and agrees with what it was shown. 'fork': two rosters
// went different ways from one entry, and this browser writes to neither. 'gap': the stored
// roster begins after this browser's ends. 'removed': a member removed this browser.
export type RosterState = 'ok' | 'fork' | 'gap' | 'removed';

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
      const run = async (): Promise<StoredIdentity> =>
        (await this.store.identity(this.userId)) ??
        (await this.store.keepIdentity(this.userId, await newIdentity(this.served, this.name)));
      const s = this.locks === null ? await run() : await this.locks.request(ROSTER_LOCK, run);
      // A record with no suffix is refused like a mismatch: taking the page's would let the server
      // choose it, and a new key would drop the roster and pins this one holds.
      if (s.suffix !== this.served) throw new OriginRefused(s.suffix, this.served);
      return loaded(s);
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
    const v = await loaded(s);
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
    let theirs: RosterHead;
    try {
      theirs = await verifyRoster(chain);
    } catch {
      throw new RosterRefused('foreign');
    }
    const theirHashes = await hashedChain(chain);
    const settle = async (id: Identity): Promise<{ id: Identity; rc?: string[]; behind?: true }> => {
      if (!bytesEqual(theirs.root, id.root)) throw new RosterRefused('foreign');
      switch (standing(await hashedChain(id.entries), theirHashes)) {
        case 'same':
          return { id };
        case 'ahead': {
          const rc = rosterAfter(id.entries, theirs.seq);
          if (rc === null) throw new RosterRefused('gap');
          return { id, rc };
        }
        case 'fork':
          this.setState('fork');
          throw new RosterRefused('fork');
        case 'gap':
          throw new RosterRefused('gap');
        case 'behind':
          return { id, behind: true };
      }
    };
    const first = await settle(await this.current());
    if (first.behind !== true) return first;
    // Read again under the lock: another tab may be growing the same roster.
    return this.underLock(async () => {
      const again = await settle(await this.current());
      if (again.behind !== true) return again;
      return { id: await this.extend(again.id, chain) };
    });
  }

  // Takes what of chain follows id's head, checked entry by entry against it. Under the lock.
  private async extend(id: Identity, chain: readonly string[]): Promise<Identity> {
    const after = rosterAfter(chain, id.seq) ?? [];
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

  // Where the account's roster is kept: set once the page has its signed-in API.
  useSlot(slot: RosterSlot): void {
    this.slot = slot;
  }

  rosterState(): RosterState {
    return this.stateNow;
  }

  private setState(s: RosterState): void {
    if (this.stateNow === s) return;
    this.stateNow = s;
    this.emit();
  }

  private async judgeMembership(id: Identity): Promise<void> {
    if (this.stateNow === 'fork' || this.stateNow === 'gap') return;
    this.setState(isMember(await this.headOf(id), id.dk) ? 'ok' : 'removed');
  }

  // This browser's roster against the one kept for the account: takes what extends it, stores what
  // the slot lacks, and reports a roster that went another way. Run at load and after each write.
  async sync(): Promise<RosterState> {
    if (this.slot === null) return this.stateNow;
    await this.identity();
    for (let i = 0; i < 3; i++) {
      const got = await this.slot.roster();
      const theirs = got.entries ?? [];
      const id = await this.current();
      let push = theirs.length === 0;
      if (!push) {
        let st;
        try {
          const head = await verifyRoster(theirs);
          if (!bytesEqual(head.root, id.root)) throw new Error('another root');
          st = standing(await hashedChain(id.entries), await hashedChain(theirs));
        } catch {
          // Not a roster of this account, or one that does not check: the control plane's error or
          // its doing. Nothing of it is taken; this browser's own is written over it.
          st = 'ahead' as const;
        }
        if (st === 'fork') {
          this.setState('fork');
          return 'fork';
        }
        if (st === 'gap') {
          const theirFirst = parseEntry(theirs[0] as string).seq;
          if (theirFirst > id.seq) {
            this.setState('gap');
            return 'gap';
          }
          push = true;
        }
        if (st === 'behind') {
          await this.underLock(async () => {
            const cur = await this.current();
            const again = standing(await hashedChain(cur.entries), await hashedChain(theirs));
            if (again === 'behind') await this.extend(cur, theirs);
          });
        }
        if (st === 'ahead') push = true;
      }
      if (push) {
        const r = await this.slot.putRoster(got.version, id.entries);
        if (r.kind === 'conflict') continue;
      }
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
    const out = await this.underLock(async () => {
      const cur = await this.current();
      let head = await this.headOf(cur);
      if (!isMember(head, cur.dk)) throw new RosterRefused('removed');
      const keys = await accountKeys(cur.entries, cur);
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
        if (a === undefined && head.members.some((m) => !bytesEqual(m.box, ZERO65)))
          throw new Error('this browser holds no account key to write a checkpoint with');
        await append({
          op: 'checkpoint',
          devices: head.members.map((m) => ({ sig: m.sig, box: m.box })),
          epoch: head.epoch,
          boxes: a === undefined ? [] : await boxesFor(a, head.members, head.root, head.epoch),
        });
      }
      await append(await build(head, cur, keys));
      return this.replace(cur, {
        entries: trimRoster([...cur.entries, ...texts]),
        root: head.root,
        seq: head.seq,
        head: head.hash,
      });
    });
    // The other browsers and the machines learn of it from the slot; a failure here leaves it to
    // the next sync, and to this browser's next connection, which carries it to the machine.
    await this.sync().catch(() => {});
    return out;
  }

  // Adds another browser's key to this browser's roster, signed by this browser, with the account
  // key boxed to its box key. A browser that holds no account key (set up before box keys) adds it
  // without one: there is nothing to give it.
  async addBrowser(sig: Uint8Array, box: Uint8Array, name?: string): Promise<Identity> {
    return this.write(async (head, _id, keys) => {
      const a = keys.get(head.epoch);
      const dev = { sig, box: a === undefined ? ZERO65 : box };
      const seq = head.seq + 1;
      return {
        op: 'add',
        devices: [dev],
        epoch: head.epoch,
        boxes: a === undefined ? [] : await boxesFor(a, [dev], head.root, head.epoch),
        ...(a === undefined
          ? {}
          : { note: await sealNote(a, head.root, seq, { ...(name ? { name } : {}), at: Date.now() }) }),
      };
    });
  }

  // Removes a browser: a new epoch, and a new account key boxed to every browser that stays, so
  // the removed one learns no key from here on. Refused for the last browser.
  async removeBrowser(dk: Uint8Array): Promise<Identity> {
    return this.write(async (head) => {
      const gone = head.members.find((m) => bytesEqual(m.dk, dk));
      if (gone === undefined) throw new Error('that browser is not on the roster');
      const rest = head.members.filter((m) => m !== gone);
      if (rest.length === 0) throw new Error('the last browser stays');
      const a = newAccountKey();
      const epoch = head.epoch + 1;
      return {
        op: 'remove',
        devices: [{ sig: gone.sig, box: gone.box }],
        epoch,
        boxes: await boxesFor(a, rest, head.root, epoch),
        note: await sealNote(a, head.root, head.seq + 1, { at: Date.now() }),
      };
    });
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
      if (e.seq <= id.ack || bytesEqual(e.by, id.dk) || e.op === 'checkpoint') continue;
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

  // The notices up to seq were seen.
  async acknowledge(seq: number): Promise<void> {
    await this.store.acknowledge(this.userId, seq);
    const s = await this.store.identity(this.userId);
    if (s !== null) await this.remember({ ...s, suffix: (await this.identity()).suffix });
  }

  // Removes this browser from the roster when another browser stays on it, then its keys, roster
  // and pins from this profile. 'removed': the account's roster no longer lists it. 'kept': it
  // could not be removed (the last browser, or the roster not written): its key is gone from here,
  // and it stays listed until another browser removes it.
  async forget(): Promise<'removed' | 'kept'> {
    let out: 'removed' | 'kept' = 'kept';
    try {
      const id = await this.current();
      const head = await this.headOf(id);
      if (!isMember(head, id.dk)) out = 'removed';
      else if (head.members.length > 1) {
        await this.removeBrowser(id.dk);
        // Written to the slot by removeBrowser's sync; read back, so "removed" is what is stored.
        if (this.slot !== null) {
          const got = await this.slot.roster();
          const stored = got.entries ?? [];
          if (stored.length > 0 && !isMember(await verifyRoster(stored), id.dk)) out = 'removed';
        }
      }
    } catch {
      out = 'kept';
    }
    this.forgotten = true;
    await this.store.forget(this.userId);
    this.id = null;
    this.pinned = null;
    this.emit();
    return out;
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
      await this.setPin(machineId, pin);
      return had === undefined || changed;
    }).then(async (isNew) => {
      // The pin stands whether or not the roster takes the entry: the other browsers then learn of
      // the machine at their next link of it instead.
      if (isNew) await this.recordMachine(machineId, pin).catch(() => {});
    });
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
