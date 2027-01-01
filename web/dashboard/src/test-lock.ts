// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * What the tests of Lock share: a passkey, a machine that is locked, and a control plane that can be
 * told to lie. All of it signs and seals for real; only the hardware and the network are not there.
 *
 * Screens need none of that: fakeLock() gives them a view to draw and records what they ask.
 */

import { decodeBase64Url, encodeBase64Url, encodeDomain, encodeStr16 } from '@lem/runtime/lem-protocol.js';
import { ProblemError } from '@/api/client';
import { OperationUnsettled, type HeldSecret, type OperationOutcome } from '@/api/operations';
import type { LockResult } from '@/api/signaling';
import type {
  HeldGrant,
  HeldLink,
  HostKey,
  LockCreateRequest,
  LockReport,
  LockShare,
  LockTake,
  MachineSummary,
} from '@/api/types';
import type { AskDeps } from '@/lock/ask';
import { onceKey, openBox, reportMessage, sealBox } from '@/lock/box';
import { extend, newLock, openChain, type Chain, type History } from '@/lock/chain';
import { changeIn } from '@/lock/changes';
import { concat, same, sha256, text, u32, type LockError } from '@/lock/codec';
import { LockKeeper } from '@/lock/core';
import {
  OFF,
  type Create,
  type KeeperDeps,
  type Lock,
  type LockView,
  type Offer,
  type Passkeys,
} from '@/lock/keeper';
import { createdPasskey, decodeSigned } from '@/lock/passkey';
import { namesKeyId } from '@/lock/label';
import {
  operationMessage,
  secretMessage,
  signProof,
  verifyBrowser,
  type Binding,
  type OperationProof,
} from '@/lock/proof';
import type { Roster } from '@/lock/roster';
import { MAX_LIFE, verifyPass } from '@/lock/state';
import { decodeFirst, encodeFirst, ES256, type Passkey } from '@/lock/statements';
import {
  later,
  longer,
  newer,
  outdone,
  putAway,
  replaced,
  sameHistory,
  type KeptChain,
  type KeptRoster,
  type KnownMachine,
  type LockStore,
  type Me,
} from '@/lock/store';
import { begin } from '@/lock/touch';
import type { NamesKeyStore } from '@/lock/passkey-names';
import type { BrowserTrust, Trusting } from '@/lock/trust';
import { secretRequestHash, type OpBinding, type SecretBinding } from '@/machine/operate';

const ecdsa = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const buffer = (b: Uint8Array): ArrayBuffer => new Uint8Array(b).buffer;

function der(raw: Uint8Array): Uint8Array {
  const integer = (b: Uint8Array) => {
    let v = b.subarray(b.findIndex((x) => x !== 0));
    if ((v[0] ?? 0) > 0x7f) v = Uint8Array.of(0, ...v);
    return Uint8Array.of(2, v.length, ...v);
  };
  const both = concat(integer(raw.subarray(0, 32)), integer(raw.subarray(32)));
  return Uint8Array.of(0x30, both.length, ...both);
}

/** Closing the dialog, and letting it run out, look the same to a page. */
export const dismissed = () => new DOMException('not allowed', 'NotAllowedError');

/** navigator.credentials.create over an authenticator's create: as in a browser, the page's signal ends it. */
export const browserCreate = (create: Create, { publicKey, signal }: CredentialCreationOptions) =>
  Promise.race([
    create(publicKey as PublicKeyCredentialCreationOptions),
    new Promise<never>((_, reject) =>
      signal?.addEventListener('abort', () => reject(signal.reason as Error)),
    ),
  ]);

/**
 * An authenticator with one passkey, made by create() and used by touch(). Give the same one to two
 * browsers for a passkey that synced between them. refuse: the person closes the next dialog.
 */
export class FakeAuthenticator implements Passkeys {
  private keys: CryptoKeyPair | null = null;
  private lockId: ArrayBuffer | null = null;
  readonly credentialId = crypto.getRandomValues(new Uint8Array(16));
  aaguid = new Uint8Array(16);
  syncable = true;
  touches = 0;
  refuse = false;
  /** What its browser says beside what it has to: one may. */
  more = '';
  /** Where it is: 'cross-platform' for a phone. */
  attachment: 'platform' | 'cross-platform' = 'platform';
  /** Of each touch: the credentials it was asked for, none for any. */
  readonly asked: string[][] = [];
  created: PublicKeyCredentialCreationOptions | null = null;

  constructor(public origin = 'https://app.lem.test') {}

  private data = async (rpId: string, flags: number, ...rest: Uint8Array[]) =>
    concat(await sha256(text(rpId)), Uint8Array.of(flags, 0, 0, 0, 0), ...rest);

  private answered(): void {
    if (!this.refuse) return;
    this.refuse = false;
    throw dismissed();
  }

  create: Passkeys['create'] = async (o) => {
    this.answered();
    this.created = o;
    this.keys = await crypto.subtle.generateKey(ecdsa, false, ['sign', 'verify']);
    this.lockId = buffer(new Uint8Array(o.user.id as ArrayBuffer));
    const spki = await crypto.subtle.exportKey('spki', this.keys.publicKey);
    // User present, verified, perhaps may sync, and a credential.
    const id = [this.aaguid, Uint8Array.of(0, 16), this.credentialId];
    const data = await this.data(o.rp.id ?? '', this.syncable ? 0x4d : 0x45, ...id);
    return {
      rawId: buffer(this.credentialId),
      authenticatorAttachment: this.attachment,
      response: {
        getPublicKey: () => spki,
        getPublicKeyAlgorithm: () => ES256,
        getAuthenticatorData: () => buffer(data),
      },
    };
  };

  touch: Passkeys['touch'] = async (o) => {
    this.answered();
    if (this.keys === null) throw dismissed();
    this.touches++;
    this.asked.push(
      (o.allowCredentials ?? []).map((d) => encodeBase64Url(new Uint8Array(d.id as ArrayBuffer))),
    );
    const challenge = encodeBase64Url(new Uint8Array(o.challenge as ArrayBuffer));
    const client = text(
      JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin: this.origin,
        ...(this.more && { more: this.more }),
      }),
    );
    const auth = await this.data(o.rpId ?? '', 5);
    const signature = der(await signProof(this.keys.privateKey, concat(auth, await sha256(client))));
    return {
      rawId: buffer(this.credentialId),
      authenticatorAttachment: this.attachment,
      response: {
        authenticatorData: buffer(auth),
        clientDataJSON: buffer(client),
        signature: buffer(signature),
        userHandle: this.lockId,
      },
    };
  };
}

/** A browser's own key. */
export async function browserPair(): Promise<{ key: CryptoKey; browserKey: Uint8Array }> {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(ecdsa, false, ['sign', 'verify']);
  return { key: privateKey, browserKey: new Uint8Array(await crypto.subtle.exportKey('raw', publicKey)) };
}

export interface MadeLock {
  lockId: Uint8Array;
  history: History;
  passkey: Passkey;
  /** This lock's one passkey. */
  phone: FakeAuthenticator;
}

/**
 * A lock turned on at now (Unix seconds) by some other browser, or by the one with browserKey, whose pass
 * then lasts as long as one can. extra: more passkeys in its set, such as the owner's own in a lock that is
 * not theirs.
 */
export async function makeLock({
  accountId = 'u_1',
  origin = 'https://app.lem.test',
  now,
  extra = [],
  browserKey,
}: {
  accountId?: string;
  origin?: string;
  now: number;
  extra?: Passkey[];
  browserKey?: Uint8Array;
}): Promise<MadeLock> {
  const lock = await newLock();
  const { lockId } = lock;
  const rpId = new URL(origin).hostname;
  const phone = new FakeAuthenticator(origin);
  const options = {
    rp: { id: rpId, name: 'Lem' },
    user: { id: new Uint8Array(lockId), name: 'Lem', displayName: 'Lem' },
  } as unknown as PublicKeyCredentialCreationOptions;
  const passkey = createdPasskey(await phone.create(options), now);
  const pass = {
    lockId,
    accountId,
    browserKey: browserKey ?? (await browserPair()).browserKey,
    issuedAt: now,
    notAfter: now + (browserKey === undefined ? 60 : MAX_LIFE),
    epoch: lockId,
  };
  const state = { lockId, accountId, rpId, origins: [origin], passkeys: [passkey, ...extra], pass };
  const first = await begin(state, phone.touch);
  const genesis = await lock.genesis(encodeFirst(state));
  return { lockId, history: { first, genesis, changes: [] }, passkey, phone };
}

const OFFER_LIFE = 10 * 60;

export const headOf = (c: Chain): Uint8Array => c.heads.at(-1) ?? new Uint8Array();

/** What a proof over an operation is of, beside the machine: notAfter in milliseconds. */
export type Asked = Pick<OperationProof, 'requestHash' | 'key' | 'notAfter'>;

/** A machine as far as Lock goes: what it holds, what it reports, and what it was shown. */
export class LockedMachine {
  state: LockReport['state'] = 'off';
  chain: Chain | null = null;
  /** Null: it cannot read them. */
  shares: LockShare[] | null = [];
  sharesCut = false;
  /** Its engine and the control plane know the machines in a network. */
  networks = false;
  roster: { list: Roster; head: string; signed: string } | null = null;
  grants: HeldGrant[] = [];
  links: HeldLink[] = [];
  /** Added with a lock, whose chain it still waits for. */
  waits: { lockId: Uint8Array; head: Uint8Array } | null = null;
  /** The locks that were turned off here, by a Change or by hand: none of them starts again. */
  private readonly ended = new Set<string>();
  /** A lock it was handed and has not taken: in its memory only, and not for long. */
  offered: Chain | null = null;
  private offeredAt = 0;
  /** Its clock, in Unix seconds. */
  now = () => Date.now() / 1000;
  /** At most this many Changes in one report. */
  part = 8;
  /** An engine from before the passkeys of a lock had names. */
  old = false;
  /** What opens the names of its lock's passkeys, and the secret it hands that out under. */
  namesKey: Uint8Array | null = null;
  secret = crypto.getRandomValues(new Uint8Array(32));

  private constructor(
    readonly id: string,
    readonly cpOrigin: string,
    readonly accountId: string,
    readonly keyVersion: number,
    private readonly signer: CryptoKey,
    readonly machineKey: Uint8Array,
    private box: { priv: CryptoKey; pub: Uint8Array },
  ) {}

  static async make(
    id: string,
    { cpOrigin = 'https://app.lem.test', accountId = 'u_1', keyVersion = 1 } = {},
  ): Promise<LockedMachine> {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    return new LockedMachine(id, cpOrigin, accountId, keyVersion, pair.privateKey, pub, await onceKey());
  }

  get lockKey(): Uint8Array {
    return this.box.pub;
  }

  /** Counts its secrets: an operation sealed to one before this opens nothing here. */
  epoch = 1;

  // Lock going on or off, or every pass ending, makes a new secret, and the lock key is made from it.
  private async renew(): Promise<void> {
    this.epoch++;
    this.secret = crypto.getRandomValues(new Uint8Array(32));
    this.box = await onceKey();
  }

  /** The same machine after it made its lock key anew. */
  async withLockKey(): Promise<LockedMachine> {
    const { id, cpOrigin, accountId, keyVersion, signer, machineKey } = this;
    const m = new LockedMachine(id, cpOrigin, accountId, keyVersion, signer, machineKey, await onceKey());
    return Object.assign(m, { state: this.state, chain: this.chain, now: this.now });
  }

  get hostKey(): HostKey {
    return { pub: encodeBase64Url(this.machineKey), key_version: this.keyVersion };
  }

  private get binding(): SecretBinding {
    return { cpOrigin: this.cpOrigin, machineId: this.id, keyVersion: this.keyVersion };
  }

  sign = async (message: Uint8Array): Promise<Uint8Array> =>
    new Uint8Array(await crypto.subtle.sign('Ed25519', this.signer, new Uint8Array(message)));

  async lock(lockId: Uint8Array, h: History): Promise<void> {
    this.chain = await openChain(lockId, h);
    this.state = 'on';
  }

  /** The plaintext of a lock member, or null for one that is not sealed to this machine. */
  shown = (lock: string): Promise<Uint8Array | null> =>
    openBox('lem-lock-shown-v1', this.binding, this.box.priv, this.box.pub, decodeBase64Url(lock));

  /** Lock was here before, on or on its way. */
  private get knewLock(): boolean {
    return this.state !== 'off' || this.chain !== null || this.ended.size > 0;
  }

  /** What lem lock off does. */
  async unlock(): Promise<void> {
    if (!this.knewLock) return;
    const lockId = this.chain?.state.lockId ?? this.waits?.lockId;
    if (lockId !== undefined) this.ended.add(encodeBase64Url(lockId));
    this.state = 'off';
    this.chain = null;
    this.waits = null;
    this.namesKey = null;
    this.endAccess();
    await this.renew();
  }

  private endAccess(): void {
    this.roster = null;
    this.grants = this.grants.map((g) => ({ ...g, ended: true }));
    this.links = this.links.map((l) => ({ ...l, ended: true }));
  }

  /** It is added with a lock that is on at this head elsewhere. */
  async join(lockId: Uint8Array, head: Uint8Array): Promise<void> {
    if (this.chain !== null) throw new Error('it keeps the chain of a lock');
    const { knewLock } = this;
    this.waits = { lockId, head };
    this.state = 'joining';
    this.ended.delete(encodeBase64Url(lockId));
    if (knewLock) await this.renew();
  }

  hadEnded = (lockId: string): boolean => this.ended.has(lockId);

  private told(): Pick<LockReport, 'shares' | 'shares_cut'> {
    if (this.shares === null) return {};
    return { shares: this.shares, ...(this.sharesCut ? { shares_cut: true as const } : {}) };
  }

  report(from: number): LockReport {
    const key = encodeBase64Url(this.lockKey);
    if (this.state === 'joining' && this.waits !== null)
      return {
        state: 'joining',
        key,
        lock_id: encodeBase64Url(this.waits.lockId),
        head: encodeBase64Url(this.waits.head),
        ...this.told(),
        // Nobody comes in before the chain is there.
        ...(this.shares === null ? {} : { shares: this.shares.map((s) => ({ ...s, ended: true as const })) }),
      };
    if (this.chain === null || this.state === 'unreadable') return { state: this.state, key, ...this.told() };
    const { state, heads, first, genesis, changes } = this.chain;
    // A First is number 1, so the Change after number n is the nth.
    const at = Math.max(from, 1) - 1;
    const next = changes.slice(at, at + this.part);
    const last = at + next.length >= changes.length;
    return {
      state: this.state,
      key,
      lock_id: encodeBase64Url(state.lockId),
      head: encodeBase64Url(heads.at(-1) ?? new Uint8Array()),
      seq: state.seq,
      ...(from === 0 ? { first: encodeBase64Url(first), genesis: encodeBase64Url(genesis) } : {}),
      changes: next.map(encodeBase64Url),
      ...(last ? {} : { more: true as const }),
      ...(last ? this.told() : {}),
    };
  }

  private async named(): Promise<Pick<LockReport, 'reads' | 'names_key'>> {
    if (this.old) return {};
    if (this.namesKey === null || this.state !== 'on' || this.chain === null) return { reads: 2 };
    const at = { ...this.binding, epoch: this.epoch };
    const names_key = encodeBase64Url(
      await wrapNamesKey(this.secret, at, this.chain.state.lockId, this.namesKey),
    );
    return { reads: 2, names_key };
  }

  private async keepNamesKey(key: Uint8Array): Promise<void> {
    const state = this.chain?.state;
    if (this.old || state?.namesKeyId === undefined || !state.locked) return;
    if (same(await namesKeyId(state.lockId, key), state.namesKeyId)) this.namesKey = key;
  }

  /** As the engine's gate does (internal/engine/gate/chain.go), refusal for refusal. */
  async take(t: LockTake): Promise<LockReport['refused']> {
    this.dropOffer();
    if (this.state === 'unreadable' || this.state === 'unwritable') return this.state;
    try {
      const isOff = this.state === 'off';
      // It may keep the chain of a lock that is over: what a part goes on from says which one it is for.
      if (isOff && (t.first !== undefined || this.goesOn(t))) return await this.takeOffer(t);
      if (this.waits === null && this.chain === null) return 'gap';
      const refused = await (this.waits === null ? this.takeChanges(t) : this.arrive(t));
      if (refused === undefined && t.names_key !== undefined)
        await this.keepNamesKey(decodeBase64Url(t.names_key));
      if (refused === undefined && t.roster !== undefined)
        this.rosterRefused = await this.takeRoster(t.roster);
      return refused;
    } catch {
      return 'refused';
    }
  }

  private rosterRefused: LockReport['roster_refused'];

  private async takeRoster(signed: string): Promise<LockReport['roster_refused']> {
    if (this.chain === null) return 'gap';
    // Not at the top: scripts/lock-same.sh runs this file on a tree that may have no such module.
    const { follows, rosterHead, verifyRoster } = await import('@/lock/roster');
    const list = await verifyRoster(this.chain.state, decodeBase64Url(signed)).catch(() => null);
    if (list === null) return 'refused';
    try {
      if (this.roster !== null && !follows(list, this.roster.list)) return undefined;
    } catch (e) {
      return (e as LockError).code === 'fork' ? 'fork' : 'refused';
    }
    this.roster = { list, head: encodeBase64Url(await rosterHead(list)), signed };
    return undefined;
  }

  /** What a report has of access between machines, for whoever asks for it. */
  private between(q: Pick<LockCreateRequest, 'machines' | 'roster'>, more: boolean): Partial<LockReport> {
    if (!this.networks) return {};
    const { roster } = this;
    return {
      ...(q.roster !== undefined && {
        roster_seq: roster?.list.seq ?? 0,
        ...(roster !== null && { roster_head: roster.head }),
        ...(roster !== null && !more && q.roster.head !== roster.head && { roster: roster.signed }),
        ...(this.rosterRefused !== undefined && { roster_refused: this.rosterRefused }),
      }),
      ...(q.machines === true && !more && { machine_grants: this.grants, links: this.links }),
    };
  }

  private dropOffer(): void {
    if (this.now() - this.offeredAt > OFFER_LIFE) this.offered = null;
  }

  private hold(c: Chain): void {
    this.offered = c;
    this.offeredAt = this.now();
  }

  /** Whether these are the next part of the lock it was handed. */
  private goesOn(t: LockTake): boolean {
    const { offered } = this;
    if (offered === null) return false;
    const [first] = t.changes;
    if (first === undefined) return same(headOf(offered), decodeBase64Url(t.head));
    const { prev } = changeIn(decodeBase64Url(first));
    return offered.heads.some((h) => same(h, prev));
  }

  /** Throws for a chain that does not end at this head, or that it could not keep. */
  private sound(c: Chain, head: string): Chain {
    if (!same(headOf(c), decodeBase64Url(head))) throw new Error('head');
    if (c.state.accountId !== this.accountId) throw new Error('account');
    if (this.old && c.state.namesKeyId !== undefined) throw new Error('names');
    return c;
  }

  private async whole(lockId: Uint8Array, t: LockTake): Promise<Chain> {
    const [first, genesis] = [decodeBase64Url(t.first ?? ''), decodeBase64Url(t.genesis ?? '')];
    const c = await openChain(lockId, { first, genesis, changes: t.changes.map(decodeBase64Url) });
    return this.sound(c, t.head);
  }

  /** The chain with those it lacks after it, or the same one when it has them all. */
  private async longer(c: Chain, t: LockTake): Promise<Chain | 'gap' | 'fork'> {
    const lacks: Uint8Array[] = [];
    for (const change of t.changes.map(decodeBase64Url)) {
      if (lacks.length === 0) {
        const at = c.heads.findIndex((h) => same(h, changeIn(change).prev));
        if (at < 0) return 'gap';
        const mine = c.changes[at];
        if (mine !== undefined) {
          if (!same(decodeSigned(mine).statement, decodeSigned(change).statement)) return 'fork';
          continue;
        }
      }
      lacks.push(change);
    }
    return lacks.length === 0 ? c : this.sound(await extend(c, lacks), t.head);
  }

  private async takeOffer(t: LockTake): Promise<LockReport['refused']> {
    if (t.first !== undefined) {
      const { lockId } = decodeFirst(decodeSigned(decodeBase64Url(t.first)).statement);
      if (this.ended.has(encodeBase64Url(lockId))) return 'ended';
      this.hold(await this.whole(lockId, t));
      return undefined;
    }
    if (this.offered === null) return 'gap';
    const next = await this.longer(this.offered, t);
    if (typeof next === 'string') return next;
    this.hold(next);
    return undefined;
  }

  /** For a machine that was added with a lock: nothing is kept before the head it was added with is there. */
  private async arrive(t: LockTake): Promise<LockReport['refused']> {
    const { waits, offered } = this;
    if (waits === null) return undefined;
    let next: Chain | 'gap' | 'fork';
    if (t.first !== undefined) next = await this.whole(waits.lockId, t);
    else if (offered === null || !same(offered.state.lockId, waits.lockId)) return 'gap';
    else next = await this.longer(offered, t);
    if (typeof next === 'string') return next;
    if (!next.heads.some((h) => same(h, waits.head))) {
      this.hold(next);
      return 'gap';
    }
    this.chain = next;
    this.waits = null;
    this.offered = null;
    this.state = 'on';
    if (!next.state.locked) this.end(next);
    return undefined;
  }

  private end(c: Chain): void {
    this.state = 'off';
    this.namesKey = null;
    this.endAccess();
    this.ended.add(encodeBase64Url(c.state.lockId));
  }

  private async takeChanges(t: LockTake): Promise<LockReport['refused']> {
    const was = this.chain;
    if (was === null) return 'gap';
    const next = await this.longer(was, t);
    if (typeof next === 'string') return next;
    if (next === was) return undefined;
    this.chain = next;
    const none = new Uint8Array();
    if (!same(next.state.namesKeyId ?? none, was.state.namesKeyId ?? none)) this.namesKey = null;
    if (!next.state.locked) this.end(next);
    if (!next.state.locked || !same(next.state.epoch, was.state.epoch)) {
      this.endAccess();
      await this.renew();
    }
    return undefined;
  }

  /** Whether what was shown is a pass that is good at this chain's head, and that browser's proof of it. */
  private async proves(c: Chain, shown: Uint8Array, message: (b: Binding) => Promise<Uint8Array>) {
    if (shown.length <= 97 || shown[0] !== 1) return false;
    const [head, sig, signed] = [shown.slice(1, 33), shown.slice(33, 97), shown.slice(97)];
    const pass = await verifyPass(c.state, signed, this.now()).catch(() => null);
    if (pass === null || !same(head, headOf(c))) return false;
    const { accountId } = this;
    const m = await message({ ...this.binding, accountId, head, pass: decodeSigned(signed).statement });
    return verifyBrowser(pass.browserKey, m, sig);
  }

  /** Whether it gives its secret, for this one-time key. */
  async gives(epk: Uint8Array, shown: Uint8Array | null): Promise<boolean> {
    if (this.state === 'off') return true;
    if (this.state !== 'on' || this.chain === null || shown === null) return false;
    return this.proves(this.chain, shown, async (b) =>
      secretMessage({ ...b, requestHash: await secretRequestHash(epk) }),
    );
  }

  /** lock.start, as the operation it came in, with the pass that was shown for that. */
  async start(args: { lock_id: string; head: string; genesis: string }, o: Asked, shown: Uint8Array) {
    this.dropOffer();
    if (this.state !== 'off' || this.ended.has(args.lock_id)) return false;
    const { offered } = this;
    const [id, head] = [decodeBase64Url(args.lock_id), decodeBase64Url(args.head)];
    const isOffered = offered !== null && same(offered.state.lockId, id) && same(headOf(offered), head);
    const { first, changes } = isOffered ? offered : { first: shown.slice(97), changes: [] };
    const chain = await openChain(id, { first, genesis: decodeBase64Url(args.genesis), changes })
      .then((c) => this.sound(c, args.head))
      .catch(() => null);
    if (chain === null || !chain.state.locked) return false;
    if (!(await this.proves(chain, shown, (b) => operationMessage({ ...b, ...o })))) return false;
    this.chain = chain;
    this.offered = null;
    this.state = 'on';
    this.endAccess();
    await this.renew();
    return true;
  }

  async answer(
    request: Uint8Array,
    q: Pick<LockCreateRequest, 'names' | 'machines' | 'roster'> = {},
  ): Promise<{ sealed: Uint8Array; sig: Uint8Array }> {
    const from = new DataView(request.buffer, request.byteOffset).getUint32(65);
    let refused: LockReport['refused'];
    this.rosterRefused = undefined;
    if (request.length > 69) {
      const take = await openBox(
        'lem-lock-take-v1',
        this.binding,
        this.box.priv,
        this.box.pub,
        request.slice(69),
      );
      refused =
        take === null
          ? 'unreadable'
          : await this.take(JSON.parse(new TextDecoder().decode(take)) as LockTake);
    }
    const report = this.report(from);
    const doc = {
      ...report,
      ...(q.names ? await this.named() : {}),
      ...this.between(q, report.more === true),
      ...(refused === undefined ? {} : { refused }),
    };
    return this.seal(request, doc);
  }

  /** Any report at all, signed as this machine's answer to the request. */
  async seal(request: Uint8Array, doc: LockReport): Promise<{ sealed: Uint8Array; sig: Uint8Array }> {
    const plain = text(JSON.stringify(doc));
    const sealed = await sealBox('lem-lock-answer-v1', this.binding, request.slice(0, 65), plain);
    return { sealed, sig: await this.sign(await reportMessage(this.binding, request, sealed)) };
  }
}

/** The control plane between a page and its machines. Honest until a lie is set. */
export class FakeControlPlane implements Pick<AskDeps, 'api' | 'signaling'> {
  readonly machines = new Map<string, LockedMachine>();
  /** Each lock.request it was given. */
  readonly requests: LockCreateRequest[] = [];
  private readonly waiting = new Map<string, (m: LockResult) => void>();
  /** Which key it names for a machine. */
  nameKey: (m: LockedMachine) => HostKey = (m) => m.hostKey;
  /** What it passes on of a machine's answer, in order: that, others in its place, or nothing. */
  relay: (m: LockResult, q: LockCreateRequest) => LockResult[] | Promise<LockResult[]> = (m) => [m];

  /** With what it refuses a request instead of taking it. */
  refuse: (q: LockCreateRequest) => 'engine_outdated' | 'rate_limited' | null = () => null;

  /** Which requests it takes and never passes on, so that nobody answers. */
  drop: (q: LockCreateRequest) => boolean = () => false;

  /** now: the clock of every machine it reaches, in Unix seconds. */
  constructor(
    machines: readonly LockedMachine[],
    readonly now: () => number,
  ) {
    for (const m of machines) this.machines.set(m.id, m);
  }

  readonly api: AskDeps['api'] = {
    createLock: async (q) => {
      this.requests.push(q);
      const code = this.refuse(q);
      if (code !== null) throw new ProblemError({ type: 'about:blank', title: code, status: 409, code });
      const m = this.machines.get(q.machine_id);
      if (m === undefined || this.drop(q)) throw new Error('not found');
      m.now = this.now;
      void this.pass(m, q);
      return { key: q.key, host_key: this.nameKey(m) };
    },
  };

  readonly signaling: AskDeps['signaling'] = {
    ready: () => Promise.resolve(),
    onLock: (key, fn) => {
      this.waiting.set(key, fn);
      return () => this.waiting.delete(key);
    },
  };

  private async pass(m: LockedMachine, q: LockCreateRequest): Promise<void> {
    const { sealed, sig } = await m.answer(decodeBase64Url(q.request), q);
    const out = await this.relay(
      {
        v: 1,
        id: 'msg_1',
        type: 'lock.result',
        machine_id: q.machine_id,
        key: q.key,
        sealed: encodeBase64Url(sealed),
        sig: encodeBase64Url(sig),
      },
      q,
    );
    for (const r of out) this.waiting.get(r.key)?.(r);
  }
}

/** As the engine seals it (protocol/lock-messages-v1.json holds both to one text). */
export async function wrapNamesKey(
  secret: Uint8Array,
  m: OpBinding,
  lockId: Uint8Array,
  key: Uint8Array,
  iv = crypto.getRandomValues(new Uint8Array(12)),
): Promise<Uint8Array> {
  const info = concat(
    encodeDomain('lem-lock-names-wrap-v1'),
    encodeStr16(m.cpOrigin),
    encodeStr16(m.machineId),
    u32(m.keyVersion),
    u32(m.epoch),
  );
  const hk = await crypto.subtle.importKey('raw', buffer(secret), 'HKDF', false, ['deriveKey']);
  const wrap = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: buffer(info) },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const params = { name: 'AES-GCM', iv: buffer(iv), additionalData: buffer(lockId) };
  return concat(iv, new Uint8Array(await crypto.subtle.encrypt(params, wrap, buffer(key))));
}

/** What a browser keeps of names keys. */
export class MemoryNamesStore implements NamesKeyStore {
  readonly keys = new Map<string, Uint8Array>();
  lockNamesKey = async (id: Uint8Array) => this.keys.get(encodeBase64Url(id)) ?? null;
  keepLockNamesKey = async (id: Uint8Array, key: Uint8Array) => void this.keys.set(encodeBase64Url(id), key);
  dropLockNamesKey = async (id: Uint8Array) => void this.keys.delete(encodeBase64Url(id));
}

/** localStorage for a test without a page. */
export function memoryStorage(): Storage {
  const m = new Map<string, string>();
  const s: Record<string, unknown> = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => {
      m.set(k, v);
      Object.defineProperty(s, k, { value: v, enumerable: true, configurable: true });
    },
    removeItem: (k: string) => {
      m.delete(k);
      Reflect.deleteProperty(s, k);
    },
  };
  for (const k of Object.keys(s)) Object.defineProperty(s, k, { enumerable: false });
  return s as unknown as Storage;
}

/** What the person says of the browser, one page or more. */
export class FakeTrust implements Trusting {
  private readonly watchers = new Set<() => void>();
  constructor(private last: BrowserTrust = { is: 'trusted', session: 'sd_1', asked: 0 }) {}
  now = () => this.last;
  watch = (fn: () => void) => {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  };
  say(t: BrowserTrust): void {
    this.last = t;
    for (const fn of [...this.watchers]) fn();
  }
}

/** One page of a browser: the real thing, on fakes. timers: by hand, or none ever fires. */
export function lockPage(
  cp: FakeControlPlane,
  // take: whether the control plane has room for this many more requests.
  {
    take,
    ...o
  }: Partial<KeeperDeps> & {
    store: LockStore;
    clock: () => number;
    take?: (n: number) => boolean;
  },
): LockKeeper {
  // The machines' secrets, as the page keeps them.
  const secrets = new Map<string, number>();
  const lock: LockKeeper = new LockKeeper({
    api: cp.api,
    signaling: cp.signaling,
    cpOrigin: 'https://app.lem.test',
    accountId: 'u_1',
    rpId: 'app.lem.test',
    offered: true,
    trust: new FakeTrust(),
    timers: { set: () => null, clear: () => {} },
    now: () => o.clock() * 1000,
    run: async (id, doc): Promise<OperationOutcome> => {
      const m = cp.machines.get(id);
      const kept = secrets.get(id);
      if (take?.(kept === undefined ? 2 : 1) === false)
        throw new OperationUnsettled('Too many requests', false, 'rate_limited');
      if (kept === undefined) await lock.secret(id, new Uint8Array(65));
      const held = kept ?? m?.epoch ?? 0;
      secrets.set(id, held);
      // It does not open there, and the machine cannot say so.
      if (held !== m?.epoch) throw new Error('no answer');
      const asked = {
        requestHash: await sha256(text(doc.key)),
        key: doc.key,
        notAfter: (o.clock() + 60) * 1000,
      };
      const shown = await lock.operation(id, asked);
      const plain = shown === undefined ? null : ((await m?.shown(shown)) ?? null);
      if (m === undefined || doc.kind !== 'lock.start') throw new Error('no such operation');
      const isOver = m.state !== 'off' || m.hadEnded(doc.args.lock_id);
      if (!isOver && (plain === null || !(await m.start(doc.args, asked, plain)))) throw new Error('refused');
      if (isOver)
        return { ok: false, error: { code: 'permission_denied', message: 'refused', retryable: false } };
      return { ok: true };
    },
    renewed: (id) => void secrets.delete(id),
    names: new MemoryNamesStore(),
    secret: async (id): Promise<HeldSecret> => {
      const m = cp.machines.get(id);
      // As the engine does: with Lock on, only to a browser that shows a pass.
      const epk = new Uint8Array(65);
      const shown = await lock.secret(id, epk);
      const plain = shown === undefined ? null : ((await m?.shown(shown)) ?? null);
      if (m === undefined || !(await m.gives(epk, plain))) throw new Error('refused');
      const key = await crypto.subtle.importKey('raw', buffer(m.secret), 'HKDF', false, ['deriveKey']);
      return { key, epoch: m.epoch, pub: m.machineKey, keyVersion: m.keyVersion };
    },
    ...o,
  });
  return lock;
}

/** Keeps to the same two rules as the real one, which are the real one's own functions. */
export class MemoryLockStore implements LockStore {
  private readonly chains = new Map<string, KeptChain>();
  private readonly pendings = new Map<string, Uint8Array>();
  private readonly mes = new Map<string, Me>();
  private readonly known = new Map<string, KnownMachine>();
  private readonly over = new Map<string, KeptChain[]>();
  private readonly at = (account: string, id: string) => `${account} ${id}`;
  private readonly watchers = new Set<() => void>();

  loseChain = (a: string) => this.chains.delete(a);
  chain = async (a: string) => this.chains.get(a) ?? null;
  pending = async (a: string) => this.pendings.get(a) ?? null;
  me = async (a: string) => this.mes.get(a) ?? null;
  machine = async (a: string, id: string) => this.known.get(this.at(a, id)) ?? null;
  /** In the order of their IDs, as IndexedDB gives them. */
  machines = async (a: string) =>
    [...this.known.values()]
      .filter((m) => m.account === a)
      .sort((m, n) => (m.machineId < n.machineId ? -1 : 1));
  anyones = async (id: string) => [...this.known.values()].filter((m) => m.machineId === id);
  ended = async (a: string) => this.over.get(a) ?? [];
  replaceChain = async (next: KeptChain, over: Uint8Array | null) => {
    const old = this.chains.get(next.account);
    const c = replaced(old ?? null, next, over);
    if (c === old) return c;
    if (old !== undefined && !same(old.lockId, c.lockId))
      this.over.set(c.account, putAway(this.over.get(c.account) ?? [], old));
    this.chains.set(c.account, c);
    this.pendings.delete(c.account);
    return c;
  };
  keepChain = async (c: KeptChain, me?: Me) => {
    const next = longer(this.chains.get(c.account) ?? null, c);
    this.chains.set(c.account, next);
    if (me !== undefined && sameHistory(next, c) && !outdone(this.mes.get(c.account) ?? null, me))
      this.mes.set(c.account, me);
    return next;
  };
  keepMachine = async (m: KnownMachine) => {
    const next = later(await this.machine(m.account, m.machineId), m);
    this.known.set(this.at(m.account, m.machineId), next);
    return next;
  };
  keepPending = async (a: string, change: Uint8Array, on: Pick<KeptChain, 'lockId' | 'changes'>) => {
    if (!sameHistory(this.chains.get(a) ?? null, on)) return 'over';
    const kept = this.pendings.get(a);
    if (kept !== undefined) return same(kept, change) ? 'kept' : 'other';
    this.pendings.set(a, change);
    return 'kept';
  };
  dropPending = async (a: string, change: Uint8Array) => {
    const kept = this.pendings.get(a);
    if (kept !== undefined && same(kept, change)) this.pendings.delete(a);
  };
  keepMe = async (a: string, me: Me, on: Pick<KeptChain, 'lockId' | 'changes'>) => {
    if (!sameHistory(this.chains.get(a) ?? null, on)) return false;
    this.mes.set(a, me);
    return true;
  };
  dropMachine = async (a: string, id: string) => void this.known.delete(this.at(a, id));
  watch = (fn: () => void) => {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  };
  /** Another page wrote. */
  wrote = () => this.watchers.forEach((fn) => fn());
  forgetMe = async () => this.mes.clear();
  dropMe = async (a: string, me: Me) => {
    const kept = this.mes.get(a);
    if (kept !== undefined && same(kept.pass, me.pass)) this.mes.delete(a);
  };
  private readonly rosters = new Map<string, KeptRoster>();
  roster = async (a: string) => this.rosters.get(a) ?? null;
  keepRoster = async (a: string, r: KeptRoster, on: Pick<KeptChain, 'lockId' | 'changes'>) => {
    if (!sameHistory(this.chains.get(a) ?? null, on)) return null;
    const next = newer(this.rosters.get(a) ?? null, r);
    this.rosters.set(a, next);
    return next;
  };
  forget = async (a: string) => {
    this.rosters.delete(a);
    this.mes.delete(a);
    this.over.delete(a);
    if (this.pendings.has(a)) return true;
    this.chains.delete(a);
    for (const m of await this.machines(a)) this.known.delete(this.at(a, m.machineId));
    return false;
  };
}

export interface FakeLock extends Lock {
  /** Draws this view from now on. */
  show(v: Partial<LockView>): void;
  /** What a screen asked, in order, by name. */
  readonly calls: { what: keyof Lock; args: readonly unknown[] }[];
  /** What the next call of that name does instead of nothing. */
  answer<K extends keyof Lock>(what: K, fn: Lock[K]): void;
}

/** For screens: Lock off until show() says otherwise, and every call kept. */
export function fakeLock(first: Partial<LockView> = {}): FakeLock {
  let view: LockView = { ...OFF, ...first };
  const listeners = new Set<() => void>();
  const calls: FakeLock['calls'] = [];
  const answers = new Map<keyof Lock, (...args: never[]) => unknown>();
  const call =
    (what: keyof Lock, otherwise: unknown) =>
    (...args: unknown[]) => {
      calls.push({ what, args });
      const fn = answers.get(what) as ((...a: unknown[]) => unknown) | undefined;
      return fn === undefined ? Promise.resolve(otherwise) : fn(...args);
    };
  return {
    get view() {
      return view;
    },
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    show: (v: Partial<LockView>) => {
      view = { ...view, ...v };
      for (const fn of listeners) fn();
    },
    calls,
    answer: (what: keyof Lock, fn: unknown) => {
      answers.set(what, fn as (...args: never[]) => unknown);
    },
    machine: call('machine', null),
    connection: call('connection', undefined),
    operation: call('operation', undefined),
    secret: call('secret', undefined),
    heed: call('heed', undefined),
    unlock: call('unlock', 'done'),
    // As if each machine that is there had locked.
    turnOn: (k: unknown, name: unknown, list: readonly MachineSummary[], created: unknown) => {
      const ids = (online: boolean) => list.filter((m) => m.online === online).map((m) => m.machine_id);
      return call('turnOn', { locked: ids(true), notLocked: ids(false) })(k, name, list, created);
    },
    change: call('change', 'done'),
    signNetwork: call('signNetwork', 'done'),
    lockMachine: call('lockMachine', undefined),
    taken: call('taken', undefined),
    trust: call('trust', true),
    accept: call('accept', undefined),
    saw: call('saw', undefined),
    review: (news) => void calls.push({ what: 'review', args: [news] }),
    newPasskey: (name: string, here = false) => {
      calls.push({ what: 'newPasskey', args: [name, here] });
      return {} as PublicKeyCredentialCreationOptions;
    },
    made: call('made', undefined),
    // Nothing signed has it, unless a test says otherwise.
    leave: (id: Uint8Array) => {
      calls.push({ what: 'leave', args: [id] });
      return (answers.get('leave') as Lock['leave'] | undefined)?.(id) ?? true;
    },
    leaveNew: call('leaveNew', undefined),
    answered: (o: Offer) => {
      calls.push({ what: 'answered', args: [o] });
      if (view.offer === o) {
        view = { ...view, offer: null };
        for (const fn of listeners) fn();
      }
    },
    delegate: call('delegate', null),
    look: call('look', 'none'),
    // Told with every reading of the machine list: no screen's own asking, so not among the calls.
    online: (list: readonly MachineSummary[]) =>
      void (answers.get('online') as Lock['online'] | undefined)?.(list),
    forNew: () => null,
    forget: call('forget', undefined),
    added: call('added', undefined),
    close: () => {},
  } as FakeLock;
}

/** The browser's own locks, shared by its pages. */
export class WebLocks {
  private held: { name: string; mode: string }[] = [];
  request = async (name: string, o: LockOptions, run: (lock: object | null) => Promise<unknown>) => {
    const mode = o.mode ?? 'exclusive';
    const taken = () =>
      this.held.some((h) => h.name === name && (mode === 'exclusive' || h.mode === 'exclusive'));
    if (taken() && o.ifAvailable) return run(null);
    while (taken()) await new Promise((r) => setTimeout(r));
    const h = { name, mode };
    this.held.push(h);
    try {
      return await run(h);
    } finally {
      this.held = this.held.filter((x) => x !== h);
    }
  };
}
