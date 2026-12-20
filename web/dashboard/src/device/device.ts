// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// This browser's own key. Machines admit a connection only on its signature over that very
// connection, and this page checks a machine only against the key it pinned when the person linked
// the two in the machine's terminal: the control plane can relay, and can neither stand in for the
// browser nor for the machine.

import { encodeBase64Url, permitHash } from '@lem/runtime/lem-protocol.js';
import {
  browserName,
  concat,
  deviceProofMessage,
  keyFingerprint,
  rosterGenesisMessage,
  sha256,
  ZERO32,
  ZERO65,
} from './codec';
import type { DeviceStore, MachinePin, StoredIdentity } from './store';

export type { MachinePin } from './store';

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
  entry: string;
  fingerprint: string;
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
}

// As the answer carries it.
export interface DeviceProof {
  dk: string;
  dp: string;
  rs: number;
  rh: string;
}

// What a connection needs of this browser.
export interface ConnectionDevice {
  pin(machineId: string): Promise<MachinePin | null>;
  prove(p: ProofInput): Promise<DeviceProof>;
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

// A new key, and a roster with it as the one member.
export async function newIdentity(): Promise<StoredIdentity> {
  const keys = await crypto.subtle.generateKey(ALG, false, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const dk = await sha256(pub);
  const root = crypto.getRandomValues(new Uint8Array(32));
  const m = rosterGenesisMessage(root, pub, dk);
  const sig = await signP1363(keys.privateKey, m);
  return { keys, entry: genesisEntry(root, pub, dk, sig), root, head: await sha256(concat([m, sig])) };
}

async function loaded(s: StoredIdentity): Promise<Identity> {
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', s.keys.publicKey));
  const dk = await sha256(pub);
  return {
    keys: s.keys,
    pub,
    dk,
    root: s.root,
    seq: 0,
    head: s.head,
    entry: s.entry,
    fingerprint: keyFingerprint(dk),
  };
}

type Locks = Pick<LockManager, 'request'>;

function defaultLocks(): Locks | null {
  return typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : null;
}

export class Device implements ConnectionDevice {
  readonly name: string;
  private id: Promise<Identity> | null = null;
  private pinned: Map<string, MachinePin> | null = null;
  private loading: Promise<Map<string, MachinePin>> | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly userId: string,
    private readonly store: DeviceStore,
    opts: { locks?: Locks | null; name?: string } = {},
  ) {
    this.locks = opts.locks === undefined ? defaultLocks() : opts.locks;
    this.name = opts.name ?? browserName(typeof navigator === 'undefined' ? '' : navigator.userAgent);
  }

  private readonly locks: Locks | null;

  // Made once per browser profile and user: two tabs signing in at once take turns under the lock,
  // and without locks the store's first write wins and both use it.
  identity(): Promise<Identity> {
    this.id ??= (async () => {
      const run = async (): Promise<StoredIdentity> =>
        (await this.store.identity(this.userId)) ??
        (await this.store.keepIdentity(this.userId, await newIdentity()));
      const s = this.locks === null ? await run() : await this.locks.request(ROSTER_LOCK, run);
      return loaded(s);
    })();
    this.id.catch(() => {
      this.id = null;
    });
    return this.id;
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

  // Undefined until the pins were read.
  pinNow(machineId: string): MachinePin | null | undefined {
    if (this.pinned === null) {
      void this.loadPins().catch(() => {});
      return undefined;
    }
    return this.pinned.get(machineId) ?? null;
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

  async prove(p: ProofInput): Promise<DeviceProof> {
    const id = await this.identity();
    const msg = deviceProofMessage({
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
    const dp = await signP1363(id.keys.privateKey, msg);
    return { dk: encodeBase64Url(id.dk), dp: encodeBase64Url(dp), rs: id.seq, rh: encodeBase64Url(id.head) };
  }
}
