// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Adding a machine: this page shows a one-time install line, or the machine shows a link, and the
// two meet through the control plane. Half the line is a secret that this page sends to no
// server, and both messages are authenticated and sealed with keys made from it, so a relay that
// is not the control plane can drop a message and nothing else.

import { parseStrictJSON } from '@lem/runtime/lem-wire.js';
import { decodeBase64Url, encodeBase64Url, encodeStr16, shortCode } from '@lem/runtime/lem-protocol.js';
import { ProblemError } from '@/api/client';
import type { LinkClaim, LinkHello, MachineSummary } from '@/api/types';
import { LABEL_MAX_BYTES, plainName } from '@/lib/names';
import { LockStop, type Lock } from '@/lock/keeper';
import { ascii, concat, isNameText, sha256 } from './codec';

export const LINK_MS = 600_000;
export const POLL_MS = 1_000;
// A machine added a moment ago is listed before it is online.
export const STARTING_MS = 15_000;
// By then a machine that got its answer has confirmed, and connected.
export const ANSWER_MS = 20_000;
const AGAIN_MS = 2_000;
const RESPONDER = 'lem-link-v1 responder';
const INITIATOR = 'lem-link-v1 initiator';
const NONCE = 12;
const TAG = 16;

export interface LinkKeys {
  mac: CryptoKey;
  enc: CryptoKey;
}

export function linkToken(rid: Uint8Array, secret: Uint8Array): string {
  return `lem1_${encodeBase64Url(concat([rid, secret]))}`;
}

// shown: the secret is one a machine made and showed as a link, not one this page made. Its keys
// are its own, so a secret made for one way in opens nothing in the other.
export async function linkKeys(rid: Uint8Array, secret: Uint8Array, shown = false): Promise<LinkKeys> {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const hkdf = (info: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: rid, info: ascii(info) });
  const prefix = shown ? 'lem-link-v1 shown' : 'lem-link-v1';
  const [mac, enc] = await Promise.all([
    crypto.subtle.deriveKey(
      hkdf(`${prefix} mac`),
      base,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign', 'verify'],
    ),
    crypto.subtle.deriveKey(hkdf(`${prefix} enc`), base, { name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]),
  ]);
  return { mac, enc };
}

export async function seal(
  k: LinkKeys,
  label: 'responder' | 'initiator',
  rid: Uint8Array,
  plaintext: Uint8Array,
  nonce: Uint8Array = crypto.getRandomValues(new Uint8Array(NONCE)),
): Promise<Uint8Array> {
  const ad = concat([ascii(label === 'responder' ? RESPONDER : INITIATOR), rid]);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: ad },
    k.enc,
    plaintext,
  );
  return concat([nonce, new Uint8Array(ct)]);
}

async function open(
  k: LinkKeys,
  rid: Uint8Array,
  sealed: Uint8Array,
  label: 'responder' | 'initiator' = 'responder',
): Promise<Uint8Array | null> {
  if (sealed.length < NONCE + TAG) return null;
  try {
    const ad = concat([ascii(label === 'responder' ? RESPONDER : INITIATOR), rid]);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: sealed.subarray(0, NONCE), additionalData: ad },
      k.enc,
      sealed.subarray(NONCE),
    );
    return new Uint8Array(pt);
  } catch {
    return null;
  }
}

// Strict JSON with exactly these members, or null.
function sealedObject(
  pt: Uint8Array,
  keys: readonly string[],
  depth: number,
): Record<string, unknown> | null {
  let v: unknown;
  try {
    v = parseStrictJSON(new TextDecoder('utf-8', { fatal: true }).decode(pt), depth);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const have = Object.keys(o);
  if (have.length !== keys.length || !keys.every((x) => Object.hasOwn(o, x))) return null;
  return o;
}

export interface MachineKeys {
  pub: Uint8Array;
  machineId: string;
  keyVersion: number;
}

// E[32] ‖ str16 machine_id ‖ u32 key_version, nothing more. A machine not enrolled yet has
// neither: an empty id and key version 0, both or neither.
export function parseMachineKeys(b: Uint8Array): MachineKeys | null {
  if (b.length < 32 + 2 + 4) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = dv.getUint16(32);
  if (n > 255 || b.length !== 32 + 2 + n + 4) return null;
  let machineId = '';
  for (const c of b.subarray(34, 34 + n)) {
    if (c < 0x21 || c > 0x7e) return null;
    machineId += String.fromCharCode(c);
  }
  const keyVersion = dv.getUint32(34 + n);
  if ((n === 0) !== (keyVersion === 0)) return null;
  return { pub: b.slice(0, 32), machineId, keyVersion };
}

// A machine that has no id and key version yet: the reply names the ones it is to take.
export function isEnrolling(m: MachineKeys): boolean {
  return m.machineId === '' && m.keyVersion === 0;
}

export interface CheckedHello {
  keys: Uint8Array;
  machine: MachineKeys;
  hostname: string;
}

function bytesOf(s: string): Uint8Array | null {
  try {
    return decodeBase64Url(s);
  } catch {
    return null;
  }
}

// Null for anything that is not the machine's own hello for this rid. Nothing is read from it
// before its MAC is checked.
export async function checkHello(k: LinkKeys, rid: Uint8Array, h: LinkHello): Promise<CheckedHello | null> {
  if (h.kind !== 'machine') return null;
  const keys = bytesOf(h.keys);
  const mac = bytesOf(h.mac);
  const sealed = bytesOf(h.sealed);
  if (keys === null || mac === null || sealed === null || mac.length !== 32) return null;
  const msg = concat([ascii(RESPONDER), rid, encodeStr16('machine'), keys, await sha256(sealed)]);
  if (!(await crypto.subtle.verify('HMAC', k.mac, mac, msg))) return null;
  const machine = parseMachineKeys(keys);
  if (machine === null) return null;
  const pt = await open(k, rid, sealed);
  if (pt === null) return null;
  const o = sealedObject(pt, ['hostname'], 2);
  if (o === null || typeof o.hostname !== 'string' || !isNameText(o.hostname)) return null;
  return { keys, machine, hostname: o.hostname };
}

// The enrollment a machine not enrolled yet is to confirm: the id and key version the control
// plane fixed for it, and the account it joins.
export interface LinkEnrol {
  machine_id: string;
  key_version: number;
  owner: string;
  tenant: string;
  // The lock this browser checked, for the machine to hold everybody to from its first moment. An
  // engine from before Lock refuses the whole reply.
  lock?: { lock_id: string; head: string };
}

// To the machine: this browser's name for itself, which its terminal shows, and the enrollment it
// is to confirm.
export function replyPlaintext(name: string, enrol: LinkEnrol): string {
  return JSON.stringify({
    name,
    enrol: {
      machine_id: enrol.machine_id,
      key_version: enrol.key_version,
      owner: enrol.owner,
      tenant: enrol.tenant,
      ...(enrol.lock === undefined ? {} : { lock: { lock_id: enrol.lock.lock_id, head: enrol.lock.head } }),
    },
  });
}

export async function buildReply(
  k: LinkKeys,
  rid: Uint8Array,
  keys: Uint8Array,
  name: string,
  enrol: LinkEnrol,
  nonce?: Uint8Array,
): Promise<{ mac: Uint8Array; sealed: Uint8Array }> {
  const sealed = await seal(
    k,
    'initiator',
    rid,
    new TextEncoder().encode(replyPlaintext(name, enrol)),
    nonce,
  );
  const msg = concat([ascii(INITIATOR), rid, keys, await sha256(sealed)]);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, msg));
  return { mac, sealed };
}

export interface LinkApi {
  openLink(rid: string): Promise<void>;
  linkHello(rid: string): Promise<LinkHello | null>;
  replyLink(rid: string, mac: string, sealed: string): Promise<void>;
}

// Fixed words.
export const LINK_TEXT = {
  limit: 'Too many links are open. Wait a few minutes and try again.',
  failed: 'Lem could not start linking. Try again.',
} as const;

// Adding a machine not enrolled yet. Either this page makes the secret and shows it in an install
// line (start), or the machine made it and showed it as a link the person opened here (open). The
// machine's first message must check out under that secret and say it is not enrolled; the control
// plane then files it under this account (claim) and fixes its id, and the reply names that id,
// key version, owner and tenant under the secret, so the machine confirms exactly the enrollment
// this browser asked for.

export interface Line {
  rid: Uint8Array;
  secret: Uint8Array;
}

export interface EnrolApi extends LinkApi {
  machines(): Promise<{ machines: MachineSummary[] }>;
  claimLink(rid: string, tenantId: string, alias: string): Promise<LinkClaim>;
}

// A machine that did not settle whether there is a lock. changed: it answered under another key than its own.
export interface Unheard {
  machine: MachineSummary;
  why: 'offline' | 'silent' | 'old' | 'changed';
}

export interface Unsure {
  s: 'unsure';
  hostname: string;
  code: string;
  // Empty: it was not down to any one of them.
  unheard: readonly Unheard[];
  noneOnline: boolean;
  // again: asked once more, with no better answer.
  asked: 'once' | 'checking' | 'again';
}

export type EnrolState =
  | { s: 'opening' }
  | { s: 'reauth' }
  | { s: 'waiting'; command: string; token: string }
  // code: of the machine's key, which its terminal shows too.
  | { s: 'confirm'; hostname: string; code: string }
  // This browser needs a touch before it may name the lock: resume() goes on.
  | { s: 'unlock'; hostname: string; code: string }
  // What the machines said leaves open whether there is a lock: retry() asks again, withoutLock() goes on.
  | Unsure
  | { s: 'adding'; hostname: string; code: string }
  // name: the one the control plane saved, with a number where another machine had it first.
  | {
      s: 'added';
      hostname: string;
      name: string;
      machineId: string;
      // null: it was, and the account's list cannot be read any more.
      up: 'connecting' | 'online' | 'offline' | null;
    }
  // It was sent its answer and has not confirmed.
  | { s: 'silent'; name: string }
  // The same, and the account's list, which would say, cannot be read.
  | { s: 'unread'; name: string }
  | { s: 'removed'; name: string }
  // Another account added it first.
  | { s: 'claimed'; hostname: string }
  | { s: 'expired' }
  | { s: 'bad' }
  | { s: 'failed'; text: string };

export const ENROL_TEXT = {
  bad: "The machine's answer did not check out. Nothing was added.",
  failed: 'Lem could not add the machine. Try again.',
  replyFailed: 'Lem could not send the machine its answer. Nothing was added.',
} as const;

const onScreen = (): Promise<void> =>
  document.visibilityState === 'visible'
    ? Promise.resolve()
    : new Promise((r) => document.addEventListener('visibilitychange', () => r(), { once: true }));

// The control plane's machine id (token.NewID): prefix, then an upper-case Crockford ULID.
const MACHINE_ID_RE = /^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

// What the control plane may call the machine: the name it gave itself, as far as it is plain.
export function aliasOf(hostname: string): string {
  return plainName(hostname, LABEL_MAX_BYTES).trim() || 'machine';
}

// The install line with the token: given to the installer as its own argument.
export function enrolCommand(installCommand: string | null, token: string): string {
  // Not an argument: the token would show in the machine's process list.
  if (installCommand === null) return `LEM_TOKEN=${token} lem enroll`;
  return installCommand.includes(' -s -- ')
    ? `${installCommand} ${token}`
    : `${installCommand} -s -- ${token}`;
}

export type EnrolLock = Pick<Lock, 'view' | 'look' | 'forNew' | 'added' | 'forget'>;

interface Pending {
  k: LinkKeys;
  rid: Uint8Array;
  ridText: string;
  hello: CheckedHello;
  code: string;
  alias: string;
}

export class EnrolFlow {
  private state: EnrolState = { s: 'opening' };
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private started = false;
  private pending: Pending | null = null;
  // When the question about Lock began, whose first try waits STARTING_MS for a machine to come online.
  private asking = 0;
  // The install line's, for a sign-in to bring back.
  line: Line | null = null;

  // owner and tenant: the session's, which the reply names and the machine confirms.
  constructor(
    private readonly api: EnrolApi,
    // This browser's name for itself, which the machine's terminal shows.
    private readonly name: string,
    private readonly owner: { user: string; tenant: string },
    private readonly lock: EnrolLock,
    private readonly random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
    private readonly shown: () => Promise<void> = onScreen,
  ) {}

  get snapshot(): EnrolState {
    return this.state;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(s: EnrolState): void {
    if (this.stopped) return;
    this.state = s;
    for (const fn of this.listeners) fn();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
  }

  private clearTimers(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.deadline !== null) clearTimeout(this.deadline);
    this.timer = null;
    this.deadline = null;
  }

  private end(s: EnrolState): void {
    this.set(s);
    this.stop();
  }

  // The install line: this page makes the secret, and keeps it in memory. Only a removal that needs a
  // sign-in writes it to this tab's storage, until the dialog closes or the tab loads again, at the latest.
  async start(installCommand: string | null): Promise<void> {
    if (this.started) return;
    this.started = true;
    const rid = this.random(16);
    const secret = this.random(16);
    this.line = { rid, secret };
    const k = await linkKeys(rid, secret);
    const ridText = encodeBase64Url(rid);
    try {
      await this.api.openLink(ridText);
    } catch (e) {
      const code = e instanceof ProblemError ? e.problem.code : null;
      if (code === 'reauth_required') this.end({ s: 'reauth' });
      else this.end({ s: 'failed', text: code === 'limit_reached' ? LINK_TEXT.limit : LINK_TEXT.failed });
      return;
    }
    if (this.stopped) return;
    const token = linkToken(rid, secret);
    this.set({ s: 'waiting', command: enrolCommand(installCommand, token), token });
    this.wait(k, rid, ridText);
  }

  // A link the machine showed: its secret, under the shown keys.
  async open(rid: Uint8Array, secret: Uint8Array): Promise<void> {
    if (this.started) return;
    this.started = true;
    const k = await linkKeys(rid, secret, true);
    this.wait(k, rid, encodeBase64Url(rid));
  }

  // The install line of before a sign-in.
  async reopen(line: Line): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.line = line;
    this.wait(await linkKeys(line.rid, line.secret), line.rid, encodeBase64Url(line.rid));
  }

  // Until the machine says who it is. Nothing is added until add().
  private wait(k: LinkKeys, rid: Uint8Array, ridText: string): void {
    this.deadline = setTimeout(() => this.end({ s: 'expired' }), LINK_MS);
    const poll = async (): Promise<void> => {
      this.timer = null;
      if (this.stopped) return;
      let h: LinkHello | null;
      try {
        h = await this.api.linkHello(ridText);
      } catch (e) {
        if (e instanceof ProblemError && e.problem.code === 'not_found') {
          this.end({ s: 'expired' });
          return;
        }
        h = null;
      }
      if (this.stopped) return;
      if (h === null) {
        this.timer = setTimeout(() => void poll(), POLL_MS);
        return;
      }
      const ok = await checkHello(k, rid, h);
      if (this.stopped) return;
      // The relay keeps only the first hello, so this secret can bring no other.
      if (ok === null || !isEnrolling(ok.machine)) {
        this.end({ s: 'bad' });
        return;
      }
      this.clearTimers();
      const code = await shortCode(ok.machine.pub);
      if (this.stopped) return;
      this.pending = { k, rid, ridText, hello: ok, code, alias: aliasOf(ok.hostname) };
      this.asking = Date.now();
      this.set({ s: 'confirm', hostname: ok.hostname, code });
    };
    void poll();
  }

  // The person said add, by this name. waited: before a sign-in, for a machine that may be starting.
  async add(name?: string, waited = false): Promise<void> {
    if (this.state.s !== 'confirm' || this.pending === null) return;
    if (waited) this.asking = 0;
    if (name !== undefined) this.pending.alias = name;
    await this.enrol();
  }

  // This browser was unlocked.
  async resume(): Promise<void> {
    if (this.state.s !== 'unlock') return;
    await this.enrol();
  }

  async retry(): Promise<void> {
    if (this.state.s !== 'unsure' || this.state.asked === 'checking') return;
    this.asking = Date.now();
    this.set({ ...this.state, asked: 'checking' });
    await this.enrol();
  }

  // The person removed one that could not say. With none left there is nobody to wait for.
  async removed(machineId: string): Promise<void> {
    if (this.state.s !== 'unsure') return;
    const unheard = this.state.unheard.filter((u) => u.machine.machine_id !== machineId);
    this.set({ ...this.state, unheard });
    if (unheard.length === 0) await this.retry();
  }

  // The person said to add it though Lock could not be checked.
  async withoutLock(): Promise<void> {
    if (this.state.s === 'unsure') await this.enrol(true);
  }

  // A browser that knows no lock asks the machines, as before turning one on. Null: there is none.
  private async unsure(): Promise<Pick<Unsure, 'unheard' | 'noneOnline'> | null> {
    const { offered, kept } = this.lock.view;
    if (!offered && kept === 'none') return null;
    const nobody = { unheard: [], noneOnline: false };
    const until = this.asking + STARTING_MS;
    let machines: MachineSummary[] = [];
    try {
      for (;;) {
        const list = await this.api.machines().catch(() => null);
        if (list === null) return nobody;
        machines = list.machines.filter((m) => m.status === 'active');
        // One that is there and says nothing may be locked, whatever the others say.
        const said = await this.lock.look(machines, true);
        // The others say there is no lock: one that is away may have it, or one no longer on the list, where
        // this browser knew a lock.
        const none = said === 'none' && !this.lock.view.mayRetire;
        if (none && machines.every((m) => m.online)) return null;
        // Added a moment ago, it has yet to connect for the first time.
        const starting = none && machines.every((m) => m.online || m.last_seen === undefined);
        const wait = said === 'silent' || starting;
        if (!wait || this.stopped || Date.now() >= until) return this.unheard(machines);
        await new Promise((r) => setTimeout(r, AGAIN_MS));
      }
    } catch (e) {
      if (e instanceof LockStop && e.what === 'busy') return nobody;
      if (e instanceof LockStop && e.what === 'old') return this.unheard(machines);
      throw e;
    }
  }

  // Those that are online and did not say; where there is none, those that are not online.
  private unheard(machines: readonly MachineSummary[]): Pick<Unsure, 'unheard' | 'noneOnline'> {
    const online = machines.filter((m) => m.online);
    const silent = online.flatMap((machine): Unheard[] => {
      const v = this.lock.view.machines.get(machine.machine_id);
      if (v === undefined || v.stands === 'offline') return [{ machine, why: 'silent' }];
      if (v.stands === 'changed') return [{ machine, why: 'changed' }];
      return v.stands === 'unlocked' && !v.off ? [{ machine, why: 'old' }] : [];
    });
    const offline = machines
      .filter((m) => !m.online)
      .sort((a, b) => (b.last_seen ?? 0) - (a.last_seen ?? 0))
      .map((machine): Unheard => ({ machine, why: 'offline' }));
    return { unheard: silent.length > 0 ? silent : offline, noneOnline: online.length === 0 };
  }

  private unsay(machineId: string): void {
    this.lock.forget(machineId).catch(() => {});
  }

  private async enrol(without = false): Promise<void> {
    const p = this.pending;
    if (p === null || this.stopped) return;
    this.pending = null;
    const { hostname } = p.hello;
    const { code } = p;
    const { state } = this;
    const again = state.s === 'unsure' && state.asked === 'checking';
    if (!again) this.set({ s: 'adding', hostname, code });
    let known: ReturnType<Lock['forNew']>;
    try {
      known = this.lock.forNew();
      if (known === null && !without) {
        const unsure = await this.unsure();
        known = this.lock.forNew();
        if (known === null && unsure !== null) {
          this.pending = p;
          this.set({ s: 'unsure', hostname, code, ...unsure, asked: again ? 'again' : 'once' });
          return;
        }
      }
    } catch (e) {
      if (e instanceof LockStop && e.what === 'unlock') {
        this.pending = p;
        this.set({ s: 'unlock', hostname, code });
      } else this.end({ s: 'failed', text: e instanceof LockStop ? e.message : ENROL_TEXT.failed });
      return;
    }
    if (this.stopped) return;
    if (again) this.set({ s: 'adding', hostname, code });
    let claim: LinkClaim;
    try {
      claim = await this.api.claimLink(p.ridText, this.owner.tenant, p.alias);
    } catch (e) {
      const code = e instanceof ProblemError ? e.problem.code : null;
      this.end(
        code === 'reauth_required'
          ? { s: 'reauth' }
          : code === 'conflict'
            ? { s: 'claimed', hostname }
            : code === 'not_found'
              ? { s: 'expired' }
              : { s: 'failed', text: ENROL_TEXT.failed },
      );
      return;
    }
    if (this.stopped) return;
    // The control plane picks the id and version: a new machine's key is at version 1.
    if (
      claim.key_version !== 1 ||
      typeof claim.machine_id !== 'string' ||
      !MACHINE_ID_RE.test(claim.machine_id)
    ) {
      this.end({ s: 'bad' });
      return;
    }
    // Before the machine is told: an ID this browser knows by another key is no new machine.
    try {
      await this.lock.added(claim.machine_id, p.hello.machine.pub, claim.key_version);
    } catch (e) {
      if (e instanceof LockStop && e.what !== 'identity') this.end({ s: 'failed', text: e.message });
      else this.end({ s: 'bad' });
      return;
    }
    if (this.stopped) {
      this.unsay(claim.machine_id);
      return;
    }
    const notSent = () => {
      this.unsay(claim.machine_id);
      this.end({ s: 'failed', text: ENROL_TEXT.replyFailed });
    };
    let reply: { mac: Uint8Array; sealed: Uint8Array };
    try {
      reply = await buildReply(p.k, p.rid, p.hello.keys, this.name, {
        machine_id: claim.machine_id,
        key_version: claim.key_version,
        owner: this.owner.user,
        tenant: this.owner.tenant,
        ...(known === null
          ? {}
          : { lock: { lock_id: encodeBase64Url(known.id), head: encodeBase64Url(known.head) } }),
      });
    } catch {
      notSent();
      return;
    }
    try {
      await this.api.replyLink(p.ridText, encodeBase64Url(reply.mac), encodeBase64Url(reply.sealed));
    } catch (e) {
      // conflict: this account answered it already, before the page was loaded again. With no word from
      // the control plane the answer may have arrived. In both the account's list says.
      if (e instanceof ProblemError && e.problem.code !== 'conflict') {
        notSent();
        return;
      }
    }
    await this.follow({ hostname, name: claim.alias, machineId: claim.machine_id });
  }

  // The account lists a machine once it has confirmed, and only then is it added.
  private async follow(m: { hostname: string; name: string; machineId: string }) {
    let since = Date.now();
    do {
      const hidden = Date.now();
      await this.shown();
      since += Date.now() - hidden;
      if (this.stopped) return;
      const list = await this.api.machines().catch(() => null);
      const late = Date.now() - since >= ANSWER_MS;
      const wasListed = this.state.s === 'added';
      const it = list?.machines.find((x) => x.machine_id === m.machineId);
      if (it?.status === 'active') {
        if (it.online) return this.end({ s: 'added', ...m, up: 'online' });
        this.set({ s: 'added', ...m, up: late ? 'offline' : 'connecting' });
      } else if (list !== null && (wasListed || it !== undefined))
        return this.end({ s: 'removed', name: m.name });
      else if (late && wasListed) this.set({ s: 'added', ...m, up: null });
      else if (late && list !== null) this.set({ s: 'silent', name: m.name });
      else if (late && this.state.s === 'adding') this.set({ s: 'unread', name: m.name });
      await new Promise((r) => setTimeout(r, late ? AGAIN_MS : POLL_MS));
    } while (Date.now() - since < LINK_MS);
    this.stop();
  }
}
