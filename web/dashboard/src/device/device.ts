// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// This browser's own key. Machines admit a connection only on its signature over that very
// connection, and this page checks a machine only against the key it pinned when the person linked
// the two in the machine's terminal: the control plane can relay, and can neither stand in for the
// browser nor for the machine.

import { bytesEqual, decodeBase64Url, encodeBase64Url, permitHash } from '@lem/runtime/lem-protocol.js';
import {
  browserName,
  concat,
  delegationMessage,
  deviceProofMessage,
  keyFingerprint,
  rosterGenesisMessage,
  sha256,
  ZERO32,
  ZERO65,
} from './codec';
import { packGrant } from './delegation';
import { opProofMessage, secretProofMessage, type OpBinding, type SecretBinding } from './operate';
import { tabOrigin } from '@/lib/own-tab';
import {
  chainHashes,
  entryJson,
  entryMessage,
  extendRoster,
  isMember,
  standing,
  verifyRoster,
  type RosterEntry,
} from './roster';
import type { DeviceStore, HeldSecret, MachinePin, StoredChain, StoredIdentity } from './store';

export type { HeldSecret, MachinePin } from './store';

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
export const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;
export const ROSTER_LOCK = 'lem-roster';

export interface Identity {
  keys: CryptoKeyPair;
  pub: Uint8Array;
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
export class RosterRefused extends Error {
  constructor(readonly why: 'foreign' | 'fork') {
    super(why === 'foreign' ? 'the machine holds another roster' : 'roster conflict');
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

// A new key, and a roster with it as the one member, pinned to suffix.
export async function newIdentity(suffix: string): Promise<StoredIdentity> {
  const keys = await crypto.subtle.generateKey(ALG, false, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const dk = await sha256(pub);
  const root = crypto.getRandomValues(new Uint8Array(32));
  const m = rosterGenesisMessage(root, pub, dk);
  const sig = await signP1363(keys.privateKey, m);
  return {
    keys,
    entries: [genesisEntry(root, pub, dk, sig)],
    root,
    seq: 0,
    head: await sha256(concat([m, sig])),
    suffix,
  };
}

async function loaded(s: StoredIdentity): Promise<Identity> {
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', s.keys.publicKey));
  const dk = await sha256(pub);
  return {
    keys: s.keys,
    pub,
    dk,
    root: s.root,
    seq: s.seq,
    head: s.head,
    entries: [...s.entries],
    fingerprint: keyFingerprint(dk),
    suffix: s.suffix,
  };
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

  constructor(
    readonly userId: string,
    private readonly store: DeviceStore,
    opts: { suffix: string; locks?: Locks | null; name?: string },
  ) {
    this.served = opts.suffix;
    this.locks = opts.locks === undefined ? defaultLocks() : opts.locks;
    this.name = opts.name ?? browserName(typeof navigator === 'undefined' ? '' : navigator.userAgent);
  }

  private readonly locks: Locks | null;

  // Made once per browser profile and user: two tabs signing in at once take turns under the lock,
  // and without locks the store's first write wins and both use it. Refused with OriginRefused
  // when the page names another suffix than the kept one, whichever tab made it.
  identity(): Promise<Identity> {
    this.id ??= (async () => {
      const run = async (): Promise<StoredIdentity> =>
        (await this.store.identity(this.userId)) ??
        (await this.store.keepIdentity(this.userId, await newIdentity(this.served)));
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

  // The machine's roster against this browser's: the same, or one a prefix of the other. A longer
  // one is taken; what the machine lacks is returned for the answer to carry.
  async reconcile(chain: readonly string[]): Promise<{ id: Identity; rc?: string[] }> {
    let theirs;
    try {
      theirs = await verifyRoster(chain);
    } catch {
      throw new RosterRefused('foreign');
    }
    const theirHashes = await chainHashes(chain);
    const settle = async (id: Identity): Promise<{ id: Identity; rc?: string[]; behind?: true }> => {
      if (!bytesEqual(theirs.root, id.root)) throw new RosterRefused('foreign');
      switch (standing(await chainHashes(id.entries), theirHashes)) {
        case 'same':
          return { id };
        case 'ahead':
          return { id, rc: id.entries.slice(chain.length) };
        case 'fork':
          throw new RosterRefused('fork');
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
      const id = await this.replace(again.id, {
        entries: [...chain],
        root: theirs.root,
        seq: theirs.seq,
        head: theirs.hash,
      });
      return { id };
    });
  }

  // Adds another browser's key to this browser's roster, signed by this browser. Under the lock and
  // on the stored chain, so two tabs adding at once make one chain, not two entries of one seq.
  async addBrowser(sig: Uint8Array, box: Uint8Array): Promise<Identity> {
    await this.identity();
    return this.underLock(async () => {
      const cur = await this.current();
      const head = await verifyRoster(cur.entries);
      const e: Omit<RosterEntry, 'sig'> = {
        root: cur.root,
        seq: cur.seq + 1,
        prev: cur.head,
        op: 'add',
        device: { sig, box },
        epoch: head.epoch,
        boxes: [],
        by: cur.dk,
      };
      const text = entryJson({ ...e, sig: await signP1363(cur.keys.privateKey, await entryMessage(e)) });
      // Refuses a key already on it, a full roster or a key that is not a point.
      const next = await extendRoster(head, [text]);
      return this.replace(cur, {
        entries: [...cur.entries, text],
        root: next.root,
        seq: next.seq,
        head: next.hash,
      });
    });
  }

  // Whether this browser may join another's roster: only while it holds nothing to lose, its own
  // roster of one and no machine's key.
  async canJoin(): Promise<boolean> {
    const id = await this.current();
    const head = await verifyRoster(id.entries);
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
    await this.underLock(async () => {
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
    });
  }

  // The machine's secret as this browser holds it, or null: then it asks the machine for it.
  secret(machineId: string): Promise<HeldSecret | null> {
    return this.store.secret(this.userId, machineId);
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
