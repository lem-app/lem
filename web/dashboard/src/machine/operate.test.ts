// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { fromHex, sealedVectors, toHex } from '@/test-machine';
import {
  OP_REQUEST_LEN,
  opInfo,
  opKeys,
  openSecret,
  secretInfo,
  secretReplyMessage,
  secretRequestHash,
  openReply,
  openSealedReply,
  replyMessage,
  requestHash,
  sealRequest,
  unpad,
  type OpBinding,
  type SecretBinding,
} from './operate';

const v = sealedVectors.operation;
const b: OpBinding = {
  cpOrigin: v.cp_origin,
  machineId: v.machine_id,
  keyVersion: v.key_version,
  epoch: v.epoch,
};
const km = fromHex(v.km_hex);
const request = decodeBase64Url(v.request_b64);
const sealed = decodeBase64Url(v.sealed_b64);
const pub = fromHex(v.machine_pub_hex);
const sig = fromHex(v.reply_sig_hex);

// Each byte string the engine checks, made here exactly as the Go side makes it.
describe('operation vectors (protocol/sealed-v1-vectors.json, operation)', () => {
  it('derives both keys under the binding and seals the document to the request bytes', async () => {
    expect(toHex(opInfo('lem-op-args-v1', b))).toBe(v.args_info_hex);
    expect(toHex(opInfo('lem-op-reply-v1', b))).toBe(v.reply_info_hex);
    const keys = await opKeys(km, b);
    const mine = await sealRequest(keys.args, new TextEncoder().encode(v.doc), fromHex(v.nonce_hex));
    expect(encodeBase64Url(mine)).toBe(v.request_b64);
    expect(mine.length).toBe(OP_REQUEST_LEN);
    expect(toHex(await requestHash(request))).toBe(v.request_hash_hex);
  });

  it('opens the reply only under the machine key, for this request', async () => {
    const rqh = await requestHash(request);
    expect(toHex(await replyMessage(b, rqh, sealed))).toBe(v.reply_message_hex);
    const keys = await opKeys(km, b);
    const pt = await openReply(b, pub, keys.reply, rqh, sealed, sig);
    expect(pt === null ? null : new TextDecoder().decode(pt)).toBe(v.reply);
    const other = new Uint8Array(pub);
    other[0] = (other[0] ?? 0) ^ 1;
    expect(await openReply(b, other, keys.reply, rqh, sealed, sig), 'another machine key').toBeNull();
    expect(
      await openReply({ ...b, machineId: 'm_other' }, pub, keys.reply, rqh, sealed, sig),
      'another machine',
    ).toBeNull();
    expect(
      await openReply({ ...b, epoch: b.epoch + 1 }, pub, keys.reply, rqh, sealed, sig),
      'another epoch',
    ).toBeNull();
    const otherRequest = rqh.slice();
    otherRequest[0] = (otherRequest[0] ?? 0) ^ 1;
    expect(await openReply(b, pub, keys.reply, otherRequest, sealed, sig), 'another request').toBeNull();
  });

  it('refuses every refused case', async () => {
    const keys = await opKeys(km, b);
    for (const r of v.refused) {
      const req = r.request_b64 === undefined ? request.slice() : decodeBase64Url(r.request_b64);
      const sl = r.sealed_b64 === undefined ? sealed.slice() : decodeBase64Url(r.sealed_b64);
      if (r.side === 'request') continue; // the machine opens requests: the Go side checks these
      if (r.flip >= 0) sl[r.flip] = (sl[r.flip] ?? 0) ^ 1;
      const rqh = await requestHash(req);
      const got =
        r.side === 'reply'
          ? await openSealedReply(keys.reply, rqh, sl)
          : await openReply(b, pub, keys.reply, rqh, sl, sig);
      expect(got, r.id).toBeNull();
    }
  });

  it('unpads strictly', () => {
    expect(() => unpad(Uint8Array.of(0, 0, 0, 1, 7, 1))).toThrow();
    expect(() => unpad(Uint8Array.of(0, 0, 0, 9, 7))).toThrow();
    expect(unpad(Uint8Array.of(0, 0, 0, 1, 7, 0))).toEqual(Uint8Array.of(7));
  });
});

const sv = sealedVectors.secret;
const sb: SecretBinding = { cpOrigin: sv.cp_origin, machineId: sv.machine_id, keyVersion: sv.key_version };

// The vector's one-time browser key, as WebCrypto takes a P-256 private key.
async function vectorEphemeral(): Promise<CryptoKey> {
  const epk = fromHex(sv.epk_hex);
  return crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      d: encodeBase64Url(fromHex(sv.epk_d_hex)),
      x: encodeBase64Url(epk.slice(1, 33)),
      y: encodeBase64Url(epk.slice(33)),
    },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
}

// The secret as the same seal: what it derives must be what the machine's bytes derive.
async function sealsAs(k: CryptoKey | Uint8Array): Promise<string> {
  const ob: OpBinding = { ...sb, epoch: sv.epoch };
  const keys = await opKeys(k, ob);
  return encodeBase64Url(await sealRequest(keys.args, new TextEncoder().encode('{}'), new Uint8Array(12)));
}

describe('the secret request vectors (protocol/sealed-v1-vectors.json, secret)', () => {
  it('makes every message the machine checks or signs', async () => {
    const epk = fromHex(sv.epk_hex);
    expect(toHex(await secretRequestHash(epk))).toBe(sv.rqh_hex);
    expect(toHex(secretInfo(sb, epk, fromHex(sv.machine_epk_hex)))).toBe(sv.info_hex);
    const sealed = decodeBase64Url(sv.sealed_b64);
    expect(toHex(await secretReplyMessage(sb, sv.epoch, epk, sealed))).toBe(sv.reply_message_hex);
  });

  it('opens the secret into a key nothing can export, which derives what the bytes derive', async () => {
    const k = await openSecret(
      sb,
      fromHex(sv.machine_pub_hex),
      await vectorEphemeral(),
      fromHex(sv.epk_hex),
      sv.epoch,
      decodeBase64Url(sv.sealed_b64),
      fromHex(sv.reply_sig_hex),
    );
    expect(k).not.toBeNull();
    if (k === null) return;
    expect(k.extractable).toBe(false);
    expect(k.usages).toEqual(['deriveKey']);
    await expect(crypto.subtle.exportKey('raw', k)).rejects.toThrow();
    expect(await sealsAs(k)).toBe(await sealsAs(fromHex(sv.km_hex)));
  });

  it('refuses every refused case, another key and a bad signature', async () => {
    const priv = await vectorEphemeral();
    const epk = fromHex(sv.epk_hex);
    const pub = fromHex(sv.machine_pub_hex);
    const sig = fromHex(sv.reply_sig_hex);
    const sealed = decodeBase64Url(sv.sealed_b64);
    for (const r of sv.refused) {
      const sl = r.sealed_b64 === undefined ? sealed.slice() : decodeBase64Url(r.sealed_b64);
      if (r.flip >= 0) sl[r.flip] = (sl[r.flip] ?? 0) ^ 1;
      expect(await openSecret(sb, pub, priv, epk, r.epoch ?? sv.epoch, sl, sig), r.id).toBeNull();
    }
    const bad = sig.slice();
    bad[0] = (bad[0] ?? 0) ^ 1;
    expect(await openSecret(sb, pub, priv, epk, sv.epoch, sealed, bad), 'bad signature').toBeNull();
    const other = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    const otherEpk = new Uint8Array(await crypto.subtle.exportKey('raw', other.publicKey));
    expect(
      await openSecret(sb, pub, other.privateKey, otherEpk, sv.epoch, sealed, sig),
      'another key asked with',
    ).toBeNull();
    expect(
      await openSecret({ ...sb, machineId: 'm_other' }, pub, priv, epk, sv.epoch, sealed, sig),
      'another machine',
    ).toBeNull();
  });
});
