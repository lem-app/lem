// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine not enrolled yet, in the link ceremony, as the engine plays it
// (internal/protocol/link.go): its first message under a line's or its own link's secret, and the
// browser's reply read and checked with that secret alone. Written from the protocol, not from the
// dashboard's code, so the browser is checked by an independent reading.

type Bytes = Uint8Array<ArrayBuffer>;

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();

export const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64url');
export const unb64 = (s: string): Bytes => new Uint8Array(Buffer.from(s, 'base64url'));
const ascii = (s: string): Bytes => new Uint8Array(te.encode(s));
const cat = (parts: Bytes[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const u16 = (n: number) => Uint8Array.of(n >> 8, n & 0xff);
const u32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
const str16 = (s: string) => cat([u16(ascii(s).length), ascii(s)]);
const sha256 = async (b: Bytes) => new Uint8Array(await subtle.digest('SHA-256', b));

export interface Keys {
  mac: CryptoKey;
  enc: CryptoKey;
}

export async function linkKeys(rid: Bytes, secret: Bytes, shown: boolean): Promise<Keys> {
  const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const info = (x: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: rid, info: ascii(`lem-link-v1${shown ? ' shown' : ''} ${x}`) });
  return {
    mac: await subtle.deriveKey(info('mac'), base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']),
    enc: await subtle.deriveKey(info('enc'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
  };
}

/** A token's or a shown link's value: base64url(rid ‖ secret). */
export function splitToken(value: string): { rid: Bytes; secret: Bytes } {
  const b = unb64(value);
  if (b.length !== 32) throw new Error('not a link value');
  return { rid: b.slice(0, 16), secret: b.slice(16) };
}

/** E ‖ str16 "" ‖ u32 0: a machine that has no id or key version yet. */
export function enrollingKeys(): Bytes {
  return cat([globalThis.crypto.getRandomValues(new Uint8Array(32)), u16(0), u32(0)]);
}

export async function machineHello(k: Keys, rid: Bytes, keys: Bytes, hostname: string) {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: cat([ascii('lem-link-v1 responder'), rid]) },
    k.enc,
    ascii(JSON.stringify({ hostname })),
  );
  const sealed = cat([nonce, new Uint8Array(ct)]);
  const msg = cat([ascii('lem-link-v1 responder'), rid, str16('machine'), keys, await sha256(sealed)]);
  const mac = new Uint8Array(await subtle.sign('HMAC', k.mac, msg));
  return { keys: b64(keys), mac: b64(mac), sealed: b64(sealed) };
}

interface Entry {
  root: string;
  seq: number;
  prev: string;
  op: string;
  device?: { sig: string; box: string };
  members?: { sig: string; box: string }[];
  machine?: { id: string; key: string; mkv: number };
  epoch: number;
  boxes: { to: string; sealed: string }[];
  by: string;
  note?: string;
  sig: string;
}

// The hash a roster entry is chained by: SHA-256 of what its signature covers.
async function entryHash(e: Entry): Promise<Bytes> {
  const boxes: Bytes[] = [];
  for (const x of e.boxes) boxes.push(cat([unb64(x.to), await sha256(unb64(x.sealed))]));
  const devices = e.members ?? (e.device === undefined ? [] : [e.device]);
  const m = cat([
    ascii('lem-roster-v1'),
    new Uint8Array(1),
    unb64(e.root),
    u32(e.seq),
    unb64(e.prev),
    str16(e.op),
    u16(devices.length),
    ...devices.flatMap((d) => [unb64(d.sig), unb64(d.box)]),
    u32(e.epoch),
    u16(e.boxes.length),
    ...boxes,
    unb64(e.by),
    ...(e.machine === undefined ? [] : [str16(e.machine.id), unb64(e.machine.key), u32(e.machine.mkv)]),
    ...(e.note === undefined ? [] : [await sha256(unb64(e.note))]),
  ]);
  return sha256(m);
}

export interface Enrol {
  machine_id: string;
  key_version: number;
  owner: string;
  tenant: string;
}

/** The browser's reply, opened and its MAC checked over keys, the roster's head and the browser's
 * key name; null for anything that does not check out or does not name an enrollment. */
export async function readReply(
  k: Keys,
  rid: Bytes,
  keys: Bytes,
  r: { mac: string; sealed: string },
): Promise<{ name: string; dk: string; enrol: Enrol } | null> {
  const sealed = unb64(r.sealed);
  let o: { name: string; dk: string; roster: Entry[]; floors: unknown[]; enrol: Enrol };
  try {
    const pt = await subtle.decrypt(
      { name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: cat([ascii('lem-link-v1 initiator'), rid]) },
      k.enc,
      sealed.subarray(12),
    );
    o = JSON.parse(new TextDecoder().decode(pt));
  } catch {
    return null;
  }
  if (Object.keys(o).join() !== 'name,dk,roster,floors,enrol') return null;
  const last = o.roster.at(-1);
  const first = o.roster[0];
  if (last === undefined || first === undefined) return null;
  const msg = cat([
    ascii('lem-link-v1 initiator'),
    rid,
    keys,
    unb64(first.root),
    u32(last.seq),
    await entryHash(last),
    unb64(o.dk),
    await sha256(sealed),
  ]);
  if (!(await subtle.verify('HMAC', k.mac, unb64(r.mac), msg))) return null;
  return { name: o.name, dk: o.dk, enrol: o.enrol };
}
