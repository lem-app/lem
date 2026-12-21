// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Linking a machine: this page shows a one-time line, the person runs it in the machine's terminal,
// and the two meet through the control plane. Half the line is a secret that never leaves this page
// and that terminal, and every message is authenticated and sealed with keys made from it, so the
// relay can drop a message and nothing else: a machine key it put in would fail the check here,
// and a browser it put in would fail the check in the terminal.

import { parseStrictJSON, sanitizeText } from '@lem/runtime/lem-wire.js';
import {
  decodeBase64Url,
  encodeBase64Url,
  encodeStr16,
  humanFingerprint,
} from '@lem/runtime/lem-protocol.js';
import { ProblemError } from '@/api/client';
import type { LinkClaim, LinkHello, LinkReply } from '@/api/types';
import { ascii, concat, isNameText, keyFingerprint, sha256, u32 } from './codec';
import { AlreadySetUp, PinRefused, type Device, type Identity, type MachinePin } from './device';
import {
  isMember,
  p256Key,
  verifyRoster,
  entryJson,
  parseEntry,
  MAX_ENTRIES,
  type RosterHead,
} from './roster';

export const LINK_MS = 600_000;
export const POLL_MS = 1_000;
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

export interface CheckedBrowser {
  keys: Uint8Array;
  sig: Uint8Array;
  box: Uint8Array;
  dk: Uint8Array;
  name: string;
  fingerprint: string;
}

// The hello of a browser being added: its signing key and box key, and its name for itself. Null
// for anything else, a machine's hello included. Nothing is read before its MAC is checked.
export async function checkBrowserHello(
  k: LinkKeys,
  rid: Uint8Array,
  h: LinkHello,
): Promise<CheckedBrowser | null> {
  if (h.kind !== 'browser') return null;
  const keys = bytesOf(h.keys);
  const mac = bytesOf(h.mac);
  const sealed = bytesOf(h.sealed);
  if (keys === null || mac === null || sealed === null || mac.length !== 32) return null;
  const msg = concat([ascii(RESPONDER), rid, encodeStr16('browser'), keys, await sha256(sealed)]);
  if (!(await crypto.subtle.verify('HMAC', k.mac, mac, msg))) return null;
  if (keys.length !== 130) return null;
  const sig = keys.slice(0, 65);
  const box = keys.slice(65);
  if ((await p256Key(sig)) === null) return null;
  // Every member has a box key: the account key is boxed to it when this browser adds it.
  if ((await p256Key(box)) === null) return null;
  const pt = await open(k, rid, sealed);
  if (pt === null) return null;
  const o = sealedObject(pt, ['name'], 2);
  if (o === null || typeof o.name !== 'string' || !isNameText(o.name)) return null;
  const dk = await sha256(sig);
  return { keys, sig, box, dk, name: o.name, fingerprint: keyFingerprint(dk) };
}

// A browser's own hello, to the link another browser of the account shows.
export async function buildBrowserHello(
  k: LinkKeys,
  rid: Uint8Array,
  keys: Uint8Array,
  name: string,
  nonce?: Uint8Array,
): Promise<{ mac: Uint8Array; sealed: Uint8Array }> {
  const sealed = await seal(k, 'responder', rid, new TextEncoder().encode(JSON.stringify({ name })), nonce);
  const msg = concat([ascii(RESPONDER), rid, encodeStr16('browser'), keys, await sha256(sealed)]);
  return { mac: new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, msg)), sealed };
}

export interface ReplyIdentity {
  name: string;
  dk: Uint8Array;
  root: Uint8Array;
  seq: number;
  head: Uint8Array;
  entries: readonly string[];
  // The origin suffix this browser pinned: a browser being added pins the same, so its server
  // cannot choose one for it either.
  suffix: string;
}

export interface PinnedMachine extends MachinePin {
  machine_id: string;
}

// The enrollment a machine not enrolled yet is to confirm: the id and key version the control
// plane fixed for it, and the account it joins.
export interface LinkEnrol {
  machine_id: string;
  key_version: number;
  owner: string;
  tenant: string;
}

// To a machine: who this browser is and the roster, and to one not enrolled yet the enrollment it
// is to confirm. To a browser being added, also the machines it is to trust, each as this browser
// pinned it, and the origin suffix it pinned.
export function replyPlaintext(
  id: Pick<ReplyIdentity, 'name' | 'dk' | 'entries' | 'suffix'>,
  machines?: readonly PinnedMachine[],
  enrol?: LinkEnrol,
): string {
  return JSON.stringify({
    name: id.name,
    dk: encodeBase64Url(id.dk),
    roster: id.entries.map((e) => JSON.parse(e) as unknown),
    floors: [],
    ...(enrol === undefined
      ? {}
      : {
          enrol: {
            machine_id: enrol.machine_id,
            key_version: enrol.key_version,
            owner: enrol.owner,
            tenant: enrol.tenant,
          },
        }),
    ...(machines === undefined
      ? {}
      : {
          machines: machines.map((m) => ({
            machine_id: m.machine_id,
            pub: m.pub,
            key_version: m.key_version,
            hostname: m.hostname,
          })),
          suffix: id.suffix,
        }),
  });
}

function replyMac(
  rid: Uint8Array,
  keys: Uint8Array,
  head: { root: Uint8Array; seq: number; head: Uint8Array },
  dk: Uint8Array,
  sealedHash: Uint8Array,
): Uint8Array {
  return concat([ascii(INITIATOR), rid, keys, head.root, u32(head.seq), head.head, dk, sealedHash]);
}

export async function buildReply(
  k: LinkKeys,
  rid: Uint8Array,
  keys: Uint8Array,
  id: ReplyIdentity,
  nonce?: Uint8Array,
  machines?: readonly PinnedMachine[],
  enrol?: LinkEnrol,
): Promise<{ mac: Uint8Array; sealed: Uint8Array }> {
  const pt = new TextEncoder().encode(replyPlaintext(id, machines, enrol));
  const sealed = await seal(k, 'initiator', rid, pt, nonce);
  const msg = replyMac(rid, keys, id, id.dk, await sha256(sealed));
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, msg));
  return { mac, sealed };
}

export const MAX_MACHINES = 128;

export interface CheckedReply {
  name: string;
  dk: Uint8Array;
  entries: string[];
  head: RosterHead;
  machines: [string, MachinePin][];
  suffix: string;
}

// As the dashboard's config takes it: lowercase DNS labels, two or more.
const SUFFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function machineOf(v: unknown): PinnedMachine | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const keys = ['machine_id', 'pub', 'key_version', 'hostname'];
  if (Object.keys(o).length !== keys.length || !keys.every((x) => Object.hasOwn(o, x))) return null;
  const { machine_id: id, pub, key_version: kv, hostname } = o;
  if (typeof id !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(id)) return null;
  if (typeof pub !== 'string' || bytesOf(pub)?.length !== 32) return null;
  if (typeof kv !== 'number' || !Number.isInteger(kv) || kv < 1 || kv > 0xffffffff) return null;
  if (typeof hostname !== 'string' || !isNameText(hostname)) return null;
  return { machine_id: id, pub, key_version: kv, hostname };
}

// The reply a browser being added takes, or null. keys: the ones its own hello sent; self: its dk.
// It must open, say exactly what a reply says, carry a roster that verifies with both the browser
// that replied and this one on it, and its MAC must cover that very roster's head.
export async function checkBrowserReply(
  k: LinkKeys,
  rid: Uint8Array,
  keys: Uint8Array,
  self: Uint8Array,
  r: LinkReply,
): Promise<CheckedReply | null> {
  const mac = bytesOf(r.mac);
  const sealed = bytesOf(r.sealed);
  if (mac === null || sealed === null || mac.length !== 32) return null;
  const pt = await open(k, rid, sealed, 'initiator');
  if (pt === null) return null;
  const o = sealedObject(pt, ['name', 'dk', 'roster', 'floors', 'machines', 'suffix'], 6);
  if (o === null || typeof o.name !== 'string' || !isNameText(o.name) || typeof o.dk !== 'string')
    return null;
  if (typeof o.suffix !== 'string' || o.suffix.length > 253 || !SUFFIX_RE.test(o.suffix)) return null;
  const dk = bytesOf(o.dk);
  if (dk === null || dk.length !== 32) return null;
  if (!Array.isArray(o.floors) || o.floors.length !== 0) return null;
  if (!Array.isArray(o.roster) || o.roster.length < 1 || o.roster.length > MAX_ENTRIES) return null;
  if (!Array.isArray(o.machines) || o.machines.length > MAX_MACHINES) return null;
  const machines: [string, MachinePin][] = [];
  for (const v of o.machines) {
    const m = machineOf(v);
    if (m === null || machines.some(([id]) => id === m.machine_id)) return null;
    machines.push([m.machine_id, { pub: m.pub, key_version: m.key_version, hostname: m.hostname }]);
  }
  let entries: string[];
  let head: RosterHead;
  try {
    // Kept in this page's own spelling: what is signed is the bytes the entry stands for.
    entries = o.roster.map((e) => entryJson(parseEntry(JSON.stringify(e))));
    head = await verifyRoster(entries);
  } catch {
    return null;
  }
  const msg = replyMac(
    rid,
    keys,
    { root: head.root, seq: head.seq, head: head.hash },
    dk,
    await sha256(sealed),
  );
  if (!(await crypto.subtle.verify('HMAC', k.mac, mac, msg))) return null;
  if (!isMember(head, dk) || !isMember(head, self)) return null;
  return { name: o.name, dk, entries, head, machines, suffix: o.suffix };
}

// lem1_ and 32 bytes, from a bare token or anything carrying one, a link included.
export function parseLinkToken(text: string): { rid: Uint8Array; secret: Uint8Array } | null {
  const m = /lem1_([A-Za-z0-9_-]+)/.exec(text.trim());
  if (m?.[1] === undefined) return null;
  const b = bytesOf(m[1]);
  if (b === null || b.length !== 32) return null;
  return { rid: b.slice(0, 16), secret: b.slice(16) };
}

export interface LinkApi {
  openLink(rid: string): Promise<void>;
  linkHello(rid: string): Promise<LinkHello | null>;
  replyLink(rid: string, mac: string, sealed: string): Promise<void>;
}

export type LinkState =
  | { s: 'opening' }
  | { s: 'waiting'; command: string; token: string }
  | { s: 'approve'; hostname: string; machineId: string }
  // Linking was started for one machine and the line was run on another.
  | { s: 'elsewhere'; hostname: string }
  // The machine's key is pinned already for another machine: nothing pinned or sent.
  | { s: 'refused'; why: 'taken'; hostname: string; fingerprint: string }
  // The machine id is pinned with another key: shown, old and new, and replaced only when the person
  // says so. Nothing is sent to the machine before.
  | { s: 'change'; machineId: string; was: KeyShown; now: KeyShown }
  | { s: 'replacing'; machineId: string; was: KeyShown; now: KeyShown }
  // A browser asks to be added: shown for the person to compare, added only when they say so.
  | { s: 'confirm'; name: string; fingerprint: string }
  | { s: 'adding'; name: string; fingerprint: string }
  | { s: 'added'; name: string; fingerprint: string }
  | { s: 'expired' }
  | { s: 'bad' }
  | { s: 'failed'; text: string };

export interface KeyShown {
  hostname: string;
  fingerprint: string;
}

// Fixed words: the relay changed or made up what came back, so nothing of it is shown.
export const LINK_TEXT = {
  bad: "The machine's answer did not check out. Nothing was linked. Start again with a new line.",
  badBrowser: "The other browser's answer did not check out. Nothing was added. Start again with a new link.",
  limit: 'Too many links are open. Wait a few minutes and try again.',
  failed: 'Lem could not start linking. Try again.',
  replyFailed: 'Lem could not send this browser to the machine. Start again with a new line.',
  addFailed: 'Lem could not add that browser. Start again with a new link.',
  elsewhere: 'That line was run on another machine. Nothing was linked. Run a new line on this machine.',
  taken: 'This browser already links that key to another machine. Nothing was linked.',
  changed:
    "This browser's machines changed while you decided. Nothing was linked. Start again with a new line.",
  change:
    "This machine's key is changing. Replace it only if you reinstalled Lem on this machine or reset its key.",
} as const;

type LinkDevice = Pick<Device, 'current' | 'pin' | 'pinMachine' | 'name' | 'addBrowser' | 'allPins'>;

interface MachineHello {
  k: LinkKeys;
  rid: Uint8Array;
  ridText: string;
  keys: Uint8Array;
  machineId: string;
  hostname: string;
  pin: MachinePin;
  // The pin this machine id held when the change was shown.
  was?: MachinePin;
}

// One line, one machine or browser: once it is used, expired or refused, a new flow makes a new
// line. kind says which this line is for: a hello of the other kind is refused. machineId, when
// given, is the only machine this line may link.
export class LinkFlow {
  private state: LinkState = { s: 'opening' };
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private started = false;
  private pending: { k: LinkKeys; rid: Uint8Array; ridText: string; hello: CheckedBrowser } | null = null;
  private changing: MachineHello | null = null;

  constructor(
    private readonly api: LinkApi,
    private readonly device: LinkDevice,
    private readonly random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
    private readonly opts: { kind?: 'machine' | 'browser'; machineId?: string } = {},
  ) {}

  get snapshot(): LinkState {
    return this.state;
  }

  private get kind(): 'machine' | 'browser' {
    return this.opts.kind ?? 'machine';
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(s: LinkState): void {
    if (this.stopped) return;
    this.state = s;
    for (const fn of this.listeners) fn();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.deadline !== null) clearTimeout(this.deadline);
  }

  private end(s: LinkState): void {
    this.set(s);
    this.stop();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const rid = this.random(16);
    const secret = this.random(16);
    const k = await linkKeys(rid, secret);
    const ridText = encodeBase64Url(rid);
    try {
      await this.api.openLink(ridText);
    } catch (e) {
      const limit = e instanceof ProblemError && e.problem.code === 'limit_reached';
      this.end({ s: 'failed', text: limit ? LINK_TEXT.limit : LINK_TEXT.failed });
      return;
    }
    if (this.stopped) return;
    const token = linkToken(rid, secret);
    this.set({ s: 'waiting', command: `lem approve ${token}`, token });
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
      if (this.kind === 'browser') await this.browserHello(k, rid, ridText, h);
      else await this.answer(k, rid, ridText, h);
    };
    this.timer = setTimeout(() => void poll(), POLL_MS);
  }

  private async answer(k: LinkKeys, rid: Uint8Array, ridText: string, h: LinkHello): Promise<void> {
    const ok = await checkHello(k, rid, h);
    if (this.stopped) return;
    // A machine not enrolled yet is added with an install line, which names its enrollment; this
    // line pins no machine that has no id.
    if (ok === null || isEnrolling(ok.machine)) {
      // The relay keeps only the first hello for a line, so this line can bring no other.
      this.end({ s: 'bad' });
      return;
    }
    // The line was made for this machine: a hello from any other, however genuine, is not pinned
    // and gets no reply, so a line copied to the wrong terminal links nothing.
    if (this.opts.machineId !== undefined && ok.machine.machineId !== this.opts.machineId) {
      this.end({ s: 'elsewhere', hostname: ok.hostname });
      return;
    }
    const m: MachineHello = {
      k,
      rid,
      ridText,
      keys: ok.keys,
      machineId: ok.machine.machineId,
      hostname: ok.hostname,
      pin: {
        pub: encodeBase64Url(ok.machine.pub),
        key_version: ok.machine.keyVersion,
        hostname: ok.hostname,
      },
    };
    // The machine id is the hello's own word: it never takes a key pinned for another machine, and
    // replaces this machine's pinned key only once the person, shown both, says so.
    try {
      await this.device.pinMachine(m.machineId, m.pin);
    } catch (e) {
      if (!(e instanceof PinRefused)) throw e;
      const now = { hostname: m.hostname, fingerprint: await humanFingerprint(ok.machine.pub) };
      if (e.why === 'taken') {
        if (!this.stopped) this.end({ s: 'refused', why: 'taken', ...now });
        return;
      }
      const old = await this.device.pin(m.machineId);
      if (this.stopped) return;
      if (old === null) {
        this.end({ s: 'failed', text: LINK_TEXT.failed });
        return;
      }
      const was = { hostname: old.hostname, fingerprint: await humanFingerprint(decodeBase64Url(old.pub)) };
      if (this.stopped) return;
      this.changing = { ...m, was: old };
      this.set({ s: 'change', machineId: m.machineId, was, now });
      return;
    }
    await this.reply(m);
  }

  // The person read both keys and chose to replace the pinned one: pinned now, then sent.
  async replaceKey(): Promise<void> {
    const m = this.changing;
    const st = this.state;
    if (m === null || this.stopped || st.s !== 'change') return;
    this.changing = null;
    this.set({ ...st, s: 'replacing' });
    try {
      await this.device.pinMachine(m.machineId, m.pin, m.was === undefined ? {} : { replaces: m.was });
    } catch (e) {
      if (!(e instanceof PinRefused)) throw e;
      // Another tab changed this browser's pins meanwhile: nothing replaced, nothing sent.
      if (!this.stopped) this.end({ s: 'failed', text: LINK_TEXT.changed });
      return;
    }
    await this.reply(m);
  }

  private async reply(m: MachineHello): Promise<void> {
    const id = await this.device.current();
    const reply = await buildReply(m.k, m.rid, m.keys, { name: this.device.name, ...id });
    try {
      await this.api.replyLink(m.ridText, encodeBase64Url(reply.mac), encodeBase64Url(reply.sealed));
    } catch {
      this.end({ s: 'failed', text: LINK_TEXT.replyFailed });
      return;
    }
    this.end({ s: 'approve', hostname: m.hostname, machineId: m.machineId });
  }

  private async browserHello(k: LinkKeys, rid: Uint8Array, ridText: string, h: LinkHello): Promise<void> {
    const ok = await checkBrowserHello(k, rid, h);
    if (this.stopped) return;
    if (ok === null) {
      this.end({ s: 'bad' });
      return;
    }
    // Nothing is added until the person compares the fingerprint and says so.
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending = { k, rid, ridText, hello: ok };
    this.set({ s: 'confirm', name: ok.name, fingerprint: ok.fingerprint });
  }

  // The person compared the new browser's fingerprint: add it, and send it the roster and machines.
  async confirm(): Promise<void> {
    const p = this.pending;
    if (p === null || this.stopped || this.state.s !== 'confirm') return;
    this.pending = null;
    const shown = { name: p.hello.name, fingerprint: p.hello.fingerprint };
    this.set({ s: 'adding', ...shown });
    let id: Identity;
    let machines: PinnedMachine[];
    try {
      id = await this.device.addBrowser(p.hello.sig, p.hello.box, p.hello.name);
      machines = [...(await this.device.allPins())].map(([machine_id, pin]) => ({ machine_id, ...pin }));
    } catch {
      this.end({ s: 'failed', text: LINK_TEXT.addFailed });
      return;
    }
    const reply = await buildReply(
      p.k,
      p.rid,
      p.hello.keys,
      { name: this.device.name, ...id },
      undefined,
      machines,
    );
    try {
      await this.api.replyLink(p.ridText, encodeBase64Url(reply.mac), encodeBase64Url(reply.sealed));
    } catch {
      this.end({ s: 'failed', text: LINK_TEXT.addFailed });
      return;
    }
    this.end({ s: 'added', ...shown });
  }
}

// Adding a machine not enrolled yet. Either this page makes the secret and shows it in an install
// line (start), or the machine made it and showed it as a link the person opened here (open). The
// machine's first message must check out under that secret and say it is not enrolled; the control
// plane then files it under this account (claim) and fixes its id, and the reply names that id,
// key version, owner and tenant under the secret, so the machine confirms exactly the enrollment
// this browser asked for.

export interface EnrolApi extends LinkApi {
  openLink(rid: string, enrol?: boolean): Promise<void>;
  claimLink(rid: string, tenantId: string, alias: string): Promise<LinkClaim>;
  machines(): Promise<{ machines: readonly { status: string }[] }>;
}

export type EnrolState =
  | { s: 'opening' }
  // The account holds a roster on its machines and this browser is not on it.
  | { s: 'unlinked' }
  | { s: 'reauth' }
  | { s: 'waiting'; command: string; token: string }
  // fingerprint: the machine key's, shown beside a name another machine has too.
  | { s: 'confirm'; hostname: string; fingerprint: string }
  | { s: 'adding'; hostname: string; fingerprint: string }
  | { s: 'added'; hostname: string; fingerprint: string; machineId: string }
  // Another account added it first.
  | { s: 'claimed'; hostname: string }
  | { s: 'refused'; hostname: string; fingerprint: string }
  | { s: 'expired' }
  | { s: 'bad' }
  | { s: 'failed'; text: string };

export const ENROL_TEXT = {
  bad: "The machine's answer did not check out. Nothing was added.",
  failed: 'Lem could not add the machine. Try again.',
  replyFailed: 'Lem could not send the machine its answer. Nothing was added.',
  unlinked: 'This browser is not linked to your account.',
} as const;

type EnrolDevice = Pick<Device, 'current' | 'pinMachine' | 'pin' | 'name' | 'canJoin'>;

// The control plane's machine id (token.NewID): prefix, then an upper-case Crockford ULID.
const MACHINE_ID_RE = /^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

// What the control plane may call the machine: the name it gave itself, as a label allows.
export function aliasOf(hostname: string): string {
  return sanitizeText(hostname.replaceAll('#', ''), 64).trim() || 'machine';
}

// The install line with the token: given to the installer as its own argument.
export function enrolCommand(installCommand: string | null, token: string): string {
  // Not an argument: the token would show in the machine's process list.
  if (installCommand === null) return `LEM_TOKEN=${token} lem enroll`;
  return installCommand.includes(' -s -- ')
    ? `${installCommand} ${token}`
    : `${installCommand} -s -- ${token}`;
}

interface Pending {
  k: LinkKeys;
  rid: Uint8Array;
  ridText: string;
  hello: CheckedHello;
  fingerprint: string;
}

export class EnrolFlow {
  private state: EnrolState = { s: 'opening' };
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private started = false;
  private pending: Pending | null = null;

  // owner and tenant: the session's, which the reply names and the machine confirms.
  constructor(
    private readonly api: EnrolApi,
    private readonly device: EnrolDevice,
    private readonly owner: { user: string; tenant: string },
    private readonly random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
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

  // A browser off the roster the account's machines hold would give a new machine a roster of its
  // own: it adds none, and is linked to the account first.
  private async linkedHere(): Promise<boolean> {
    try {
      if (!(await this.device.canJoin())) return true;
      const { machines } = await this.api.machines();
      if (machines.every((m) => m.status === 'revoked')) return true;
      this.end({ s: 'unlinked' });
    } catch {
      this.end({ s: 'failed', text: ENROL_TEXT.failed });
    }
    return false;
  }

  // The install line: this page makes the secret, and keeps it in memory only.
  async start(installCommand: string | null): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (!(await this.linkedHere())) return;
    const rid = this.random(16);
    const secret = this.random(16);
    const k = await linkKeys(rid, secret);
    const ridText = encodeBase64Url(rid);
    try {
      await this.api.openLink(ridText, true);
    } catch (e) {
      const code = e instanceof ProblemError ? e.problem.code : null;
      if (code === 'reauth_required') this.end({ s: 'reauth' });
      else this.end({ s: 'failed', text: code === 'limit_reached' ? LINK_TEXT.limit : LINK_TEXT.failed });
      return;
    }
    if (this.stopped) return;
    const token = linkToken(rid, secret);
    this.set({ s: 'waiting', command: enrolCommand(installCommand, token), token });
    // The person ran the line: the machine that answers it is added without another question.
    this.wait(k, rid, ridText, () => {
      void this.enrol();
    });
  }

  // A link the machine showed: its secret, under the shown keys. Nothing is added until add().
  async open(rid: Uint8Array, secret: Uint8Array): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (!(await this.linkedHere())) return;
    const k = await linkKeys(rid, secret, true);
    this.wait(k, rid, encodeBase64Url(rid), (hostname, fingerprint) =>
      this.set({ s: 'confirm', hostname, fingerprint }),
    );
  }

  private wait(
    k: LinkKeys,
    rid: Uint8Array,
    ridText: string,
    then: (hostname: string, fingerprint: string) => void,
  ): void {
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
      const fingerprint = await humanFingerprint(ok.machine.pub);
      if (this.stopped) return;
      this.pending = { k, rid, ridText, hello: ok, fingerprint };
      then(ok.hostname, fingerprint);
    };
    void poll();
  }

  // The person said add.
  async add(): Promise<void> {
    if (this.state.s !== 'confirm') return;
    await this.enrol();
  }

  private async enrol(): Promise<void> {
    const p = this.pending;
    if (p === null || this.stopped) return;
    this.pending = null;
    const { hostname } = p.hello;
    const { fingerprint } = p;
    this.set({ s: 'adding', hostname, fingerprint });
    let claim: LinkClaim;
    try {
      claim = await this.api.claimLink(p.ridText, this.owner.tenant, aliasOf(hostname));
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
    const pub = p.hello.machine.pub;
    // The control plane picks the id and version. A new machine's key is at version 1, and its id
    // is one this browser has never pinned: under a pinned id the new key would replace the key of
    // a machine this browser already trusts.
    try {
      if (
        claim.key_version !== 1 ||
        typeof claim.machine_id !== 'string' ||
        !MACHINE_ID_RE.test(claim.machine_id) ||
        (await this.device.pin(claim.machine_id)) !== null
      ) {
        this.end({ s: 'bad' });
        return;
      }
    } catch {
      this.end({ s: 'failed', text: ENROL_TEXT.failed });
      return;
    }
    if (this.stopped) return;
    try {
      // The key from the hello, the id and version the control plane fixed for it.
      await this.device.pinMachine(claim.machine_id, {
        pub: encodeBase64Url(pub),
        key_version: claim.key_version,
        hostname,
      });
    } catch (e) {
      if (e instanceof PinRefused && e.why === 'taken') {
        this.end({ s: 'refused', hostname, fingerprint });
      } else this.end({ s: 'failed', text: ENROL_TEXT.failed });
      return;
    }
    try {
      const id = await this.device.current();
      const reply = await buildReply(
        p.k,
        p.rid,
        p.hello.keys,
        { name: this.device.name, ...id },
        undefined,
        undefined,
        {
          machine_id: claim.machine_id,
          key_version: claim.key_version,
          owner: this.owner.user,
          tenant: this.owner.tenant,
        },
      );
      await this.api.replyLink(p.ridText, encodeBase64Url(reply.mac), encodeBase64Url(reply.sealed));
    } catch {
      this.end({ s: 'failed', text: ENROL_TEXT.replyFailed });
      return;
    }
    this.end({ s: 'added', hostname, fingerprint, machineId: claim.machine_id });
  }
}

export interface JoinApi {
  sendLinkHello(rid: string, hello: LinkHello): Promise<void>;
  linkReply(rid: string): Promise<LinkReply | null>;
}

export type JoinState =
  | { s: 'idle' }
  | { s: 'sending' }
  | { s: 'waiting' }
  | { s: 'joined'; name: string }
  // This browser holds a machine's key or another browser already: it joins no other roster.
  | { s: 'set-up' }
  // The adding browser was set up for another origin suffix than this page says.
  | { s: 'origin'; theirs: string; here: string }
  | { s: 'invalid' }
  | { s: 'used' }
  | { s: 'expired' }
  | { s: 'bad' }
  | { s: 'failed' };

export const JOIN_TEXT = {
  invalid: 'That is not a Lem link. Copy it again from the other browser.',
  used: 'That link was already used. Make a new one in the other browser.',
  expired: 'That link expired or is for another account. Make a new one in the other browser.',
  bad: "The other browser's answer did not check out. Nothing was changed. Start again with a new link.",
  failed: 'Lem could not add this browser. Try again with a new link.',
  'set-up':
    "This browser is already set up with Lem, so it can't be added from another. To start over, remove this site's data in your browser's settings.",
} as const;

type JoinDevice = Pick<Device, 'identity' | 'name' | 'joinRoster' | 'served' | 'canJoin'>;

export function joinOriginText(theirs: string, here: string): string {
  return `The other browser was set up for ${theirs}, and this page says ${here}. Nothing was changed.`;
}

// This browser asks to be added to the roster of a browser the account already uses, with the link
// that browser shows. What comes back is taken only if it checks out against that link's secret.
export class JoinFlow {
  private state: JoinState = { s: 'idle' };
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private started = false;

  constructor(
    private readonly api: JoinApi,
    private readonly device: JoinDevice,
  ) {}

  get snapshot(): JoinState {
    return this.state;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(s: JoinState): void {
    if (this.stopped) return;
    this.state = s;
    for (const fn of this.listeners) fn();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.deadline !== null) clearTimeout(this.deadline);
  }

  private end(s: JoinState): void {
    this.set(s);
    this.stop();
  }

  async start(text: string, nonce?: Uint8Array): Promise<void> {
    if (this.started) return;
    const t = parseLinkToken(text);
    if (t === null) {
      this.set({ s: 'invalid' });
      return;
    }
    this.started = true;
    // Before any hello: a browser that would refuse the answer asks nobody to add it.
    let free: boolean;
    try {
      free = await this.device.canJoin();
    } catch {
      this.end({ s: 'failed' });
      return;
    }
    if (!free) {
      this.end({ s: 'set-up' });
      return;
    }
    this.set({ s: 'sending' });
    const { rid, secret } = t;
    const ridText = encodeBase64Url(rid);
    let k: LinkKeys;
    let keys: Uint8Array;
    let self: Uint8Array;
    try {
      k = await linkKeys(rid, secret);
      const id = await this.device.identity();
      keys = concat([id.pub, id.boxPub]);
      self = id.dk;
      const hello = await buildBrowserHello(k, rid, keys, this.device.name, nonce);
      await this.api.sendLinkHello(ridText, {
        kind: 'browser',
        keys: encodeBase64Url(keys),
        mac: encodeBase64Url(hello.mac),
        sealed: encodeBase64Url(hello.sealed),
      });
    } catch (e) {
      const code = e instanceof ProblemError ? e.problem.code : null;
      this.end(
        code === 'conflict' ? { s: 'used' } : code === 'not_found' ? { s: 'expired' } : { s: 'failed' },
      );
      return;
    }
    if (this.stopped) return;
    this.set({ s: 'waiting' });
    this.deadline = setTimeout(() => this.end({ s: 'expired' }), LINK_MS);
    const poll = async (): Promise<void> => {
      this.timer = null;
      if (this.stopped) return;
      let r: LinkReply | null;
      try {
        r = await this.api.linkReply(ridText);
      } catch (e) {
        if (e instanceof ProblemError && e.problem.code === 'not_found') {
          this.end({ s: 'expired' });
          return;
        }
        r = null;
      }
      if (this.stopped) return;
      if (r === null) {
        this.timer = setTimeout(() => void poll(), POLL_MS);
        return;
      }
      // The reply is given once: whatever it is, this link is done.
      const ok = await checkBrowserReply(k, rid, keys, self, r);
      if (this.stopped) return;
      if (ok === null) {
        this.end({ s: 'bad' });
        return;
      }
      // The suffix comes sealed from the browser that added this one; this page's must agree.
      if (ok.suffix !== this.device.served) {
        this.end({ s: 'origin', theirs: ok.suffix, here: this.device.served });
        return;
      }
      try {
        await this.device.joinRoster(ok.entries, ok.machines, ok.suffix);
      } catch (e) {
        this.end(e instanceof AlreadySetUp ? { s: 'set-up' } : { s: 'failed' });
        return;
      }
      this.end({ s: 'joined', name: ok.name });
    };
    this.timer = setTimeout(() => void poll(), POLL_MS);
  }
}
