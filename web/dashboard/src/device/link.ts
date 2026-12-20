// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Linking a machine: this page shows a one-time line, the person runs it in the machine's terminal,
// and the two meet through the control plane. Half the line is a secret that never leaves this page
// and that terminal, and every message is authenticated and sealed with keys made from it, so the
// relay can drop a message and nothing else: a machine key it put in would fail the check here,
// and a browser it put in would fail the check in the terminal.

import { parseStrictJSON } from '@lem/runtime/lem-wire.js';
import { decodeBase64Url, encodeBase64Url, encodeStr16 } from '@lem/runtime/lem-protocol.js';
import { ProblemError } from '@/api/client';
import type { LinkHello } from '@/api/types';
import { ascii, concat, isNameText, sha256, u32 } from './codec';
import type { Device, MachinePin } from './device';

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

async function open(k: LinkKeys, rid: Uint8Array, sealed: Uint8Array): Promise<Uint8Array | null> {
  if (sealed.length < NONCE + TAG) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: sealed.subarray(0, NONCE), additionalData: concat([ascii(RESPONDER), rid]) },
      k.enc,
      sealed.subarray(NONCE),
    );
    return new Uint8Array(pt);
  } catch {
    return null;
  }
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
  let v: unknown;
  try {
    v = parseStrictJSON(new TextDecoder('utf-8', { fatal: true }).decode(pt), 2);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).length !== 1 || typeof o.hostname !== 'string' || !isNameText(o.hostname)) return null;
  return { keys, machine, hostname: o.hostname };
}

export interface ReplyIdentity {
  name: string;
  dk: Uint8Array;
  root: Uint8Array;
  seq: number;
  head: Uint8Array;
  entry: string;
}

export function replyPlaintext(id: Pick<ReplyIdentity, 'name' | 'dk' | 'entry'>): string {
  return JSON.stringify({
    name: id.name,
    dk: encodeBase64Url(id.dk),
    roster: [JSON.parse(id.entry) as unknown],
    floors: [],
  });
}

export async function buildReply(
  k: LinkKeys,
  rid: Uint8Array,
  keys: Uint8Array,
  id: ReplyIdentity,
  nonce?: Uint8Array,
): Promise<{ mac: Uint8Array; sealed: Uint8Array }> {
  const sealed = await seal(k, 'initiator', rid, new TextEncoder().encode(replyPlaintext(id)), nonce);
  const msg = concat([
    ascii(INITIATOR),
    rid,
    keys,
    id.root,
    u32(id.seq),
    id.head,
    id.dk,
    await sha256(sealed),
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, msg));
  return { mac, sealed };
}

export interface LinkApi {
  openLink(rid: string): Promise<void>;
  linkHello(rid: string): Promise<LinkHello | null>;
  replyLink(rid: string, mac: string, sealed: string): Promise<void>;
}

export type LinkState =
  | { s: 'opening' }
  | { s: 'waiting'; command: string }
  | { s: 'approve'; hostname: string; machineId: string }
  | { s: 'expired' }
  | { s: 'bad' }
  | { s: 'failed'; text: string };

// Fixed words: the relay changed or made up what came back, so nothing of it is shown.
export const LINK_TEXT = {
  bad: "The machine's answer did not check out. Nothing was linked. Start again with a new line.",
  limit: 'Too many links are open. Wait a few minutes and try again.',
  failed: 'Lem could not start linking. Try again.',
  replyFailed: 'Lem could not send this browser to the machine. Start again with a new line.',
} as const;

// One line, one machine: once it is used, expired or refused, a new flow makes a new line.
export class LinkFlow {
  private state: LinkState = { s: 'opening' };
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private started = false;

  constructor(
    private readonly api: LinkApi,
    private readonly device: Pick<Device, 'identity' | 'setPin' | 'name'>,
    private readonly random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
  ) {}

  get snapshot(): LinkState {
    return this.state;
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
    this.set({ s: 'waiting', command: `lem approve ${linkToken(rid, secret)}` });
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
      await this.answer(k, rid, ridText, h);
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
    const id = await this.device.identity();
    const pin: MachinePin = {
      pub: encodeBase64Url(ok.machine.pub),
      key_version: ok.machine.keyVersion,
      hostname: ok.hostname,
    };
    await this.device.setPin(ok.machine.machineId, pin);
    const reply = await buildReply(k, rid, ok.keys, { name: this.device.name, ...id });
    try {
      await this.api.replyLink(ridText, encodeBase64Url(reply.mac), encodeBase64Url(reply.sealed));
    } catch {
      this.end({ s: 'failed', text: LINK_TEXT.replyFailed });
      return;
    }
    this.end({ s: 'approve', hostname: ok.hostname, machineId: ok.machine.machineId });
  }
}
