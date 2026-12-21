// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Linking a machine: this page shows a one-time line, the person runs it in the machine's terminal,
// and the two meet through the control plane. Half the line is a secret that never leaves this page
// and that terminal, and every message is authenticated and sealed with keys made from it, so the
// relay can drop a message and nothing else: a machine key it put in would fail the check here,
// and a browser it put in would fail the check in the terminal.

import { parseStrictJSON } from '@lem/runtime/lem-wire.js';
import {
  decodeBase64Url,
  encodeBase64Url,
  encodeStr16,
  humanFingerprint,
} from '@lem/runtime/lem-protocol.js';
import { ProblemError } from '@/api/client';
import type { LinkHello, LinkReply } from '@/api/types';
import { ascii, concat, isNameText, keyFingerprint, sha256, u32, ZERO65 } from './codec';
import { MACHINE_SECRET_LEN } from './operate';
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

export async function linkKeys(rid: Uint8Array, secret: Uint8Array): Promise<LinkKeys> {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const hkdf = (info: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: rid, info: ascii(info) });
  const [mac, enc] = await Promise.all([
    crypto.subtle.deriveKey(
      hkdf('lem-link-v1 mac'),
      base,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign', 'verify'],
    ),
    crypto.subtle.deriveKey(hkdf('lem-link-v1 enc'), base, { name: 'AES-GCM', length: 256 }, false, [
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

// E[32] ‖ str16 machine_id ‖ u32 key_version, nothing more.
export function parseMachineKeys(b: Uint8Array): MachineKeys | null {
  if (b.length < 32 + 2 + 1 + 4) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = dv.getUint16(32);
  if (n < 1 || n > 255 || b.length !== 32 + 2 + n + 4) return null;
  let machineId = '';
  for (const c of b.subarray(34, 34 + n)) {
    if (c < 0x21 || c > 0x7e) return null;
    machineId += String.fromCharCode(c);
  }
  const o = 34 + n;
  const keyVersion = dv.getUint32(o);
  if (keyVersion < 1) return null;
  return { pub: b.slice(0, 32), machineId, keyVersion };
}

export interface CheckedHello {
  keys: Uint8Array;
  machine: MachineKeys;
  hostname: string;
  // The machine's secret: what its operations are sealed under.
  km: Uint8Array;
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
  const o = sealedObject(pt, ['hostname', 'km'], 2);
  if (o === null || typeof o.hostname !== 'string' || !isNameText(o.hostname)) return null;
  const km = typeof o.km === 'string' ? bytesOf(o.km) : null;
  if (km === null || km.length !== MACHINE_SECRET_LEN) return null;
  return { keys, machine, hostname: o.hostname, km };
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
  if (!box.every((b, i) => b === ZERO65[i]) && (await p256Key(box)) === null) return null;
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
  km: string;
}

// To a machine: who this browser is and the roster. To a browser being added, also the machines it
// is to trust, each as this browser pinned it, and the origin suffix it pinned.
export function replyPlaintext(
  id: Pick<ReplyIdentity, 'name' | 'dk' | 'entries' | 'suffix'>,
  machines?: readonly PinnedMachine[],
): string {
  return JSON.stringify({
    name: id.name,
    dk: encodeBase64Url(id.dk),
    roster: id.entries.map((e) => JSON.parse(e) as unknown),
    floors: [],
    ...(machines === undefined
      ? {}
      : {
          machines: machines.map((m) => ({
            machine_id: m.machine_id,
            pub: m.pub,
            key_version: m.key_version,
            hostname: m.hostname,
            km: m.km,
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
): Promise<{ mac: Uint8Array; sealed: Uint8Array }> {
  const pt = new TextEncoder().encode(replyPlaintext(id, machines));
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
  const keys = ['machine_id', 'pub', 'key_version', 'hostname', 'km'];
  if (Object.keys(o).length !== keys.length || !keys.every((x) => Object.hasOwn(o, x))) return null;
  const { machine_id: id, pub, key_version: kv, hostname, km } = o;
  if (typeof id !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(id)) return null;
  if (typeof pub !== 'string' || bytesOf(pub)?.length !== 32) return null;
  if (typeof kv !== 'number' || !Number.isInteger(kv) || kv < 1 || kv > 0xffffffff) return null;
  if (typeof hostname !== 'string' || !isNameText(hostname)) return null;
  if (typeof km !== 'string' || bytesOf(km)?.length !== MACHINE_SECRET_LEN) return null;
  return { machine_id: id, pub, key_version: kv, hostname, km };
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
    machines.push([m.machine_id, { pub: m.pub, key_version: m.key_version, hostname: m.hostname, km: m.km }]);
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
    if (ok === null) {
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
        km: encodeBase64Url(ok.km),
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
      id = await this.device.addBrowser(p.hello.sig, p.hello.box);
      // A pin made before machines had a secret has nothing to give: that machine is linked again
      // from the browser being added.
      machines = [...(await this.device.allPins())].flatMap(([machine_id, pin]) =>
        pin.km === undefined ? [] : [{ machine_id, ...pin, km: pin.km }],
      );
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
      keys = concat([id.pub, ZERO65]);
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
