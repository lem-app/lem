// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { deviceVectors, fromHex, toHex, vectorDevice } from '@/test-device';
import {
  OP_REQUEST_LEN,
  opInfo,
  opKeys,
  openSecret,
  secretInfo,
  secretProofMessage,
  secretReplyMessage,
  secretRequestHash,
  opProofMessage,
  openReply,
  openSealedReply,
  replyMessage,
  requestHash,
  sealRequest,
  unpad,
  type OpBinding,
  type SecretBinding,
  openSecretBehind,
  secretBehindMessage,
} from './operate';
import { SIG } from './device';

const v = deviceVectors.operation;
const b: OpBinding = {
  cpOrigin: v.cp_origin,
  machineId: v.machine_id,
  keyVersion: v.key_version,
  epoch: v.epoch,
};
const to = { dk: fromHex(v.dk_hex), ctr: v.ctr };
const km = fromHex(v.km_hex);
const request = decodeBase64Url(v.request_b64);
const sealed = decodeBase64Url(v.sealed_b64);
const pub = fromHex(v.machine_pub_hex);
const sig = fromHex(v.reply_sig_hex);

// Each byte string the engine checks, made here exactly as the Go side makes it.
describe('operation vectors (protocol/device-v1-vectors.json, operation)', () => {
  it('derives both keys under the binding and seals the document to the request bytes', async () => {
    expect(toHex(opInfo('lem-op-args-v1', b))).toBe(v.args_info_hex);
    expect(toHex(opInfo('lem-op-reply-v1', b))).toBe(v.reply_info_hex);
    const keys = await opKeys(km, b);
    const mine = await sealRequest(keys.args, new TextEncoder().encode(v.doc), fromHex(v.nonce_hex));
    expect(encodeBase64Url(mine)).toBe(v.request_b64);
    expect(mine.length).toBe(OP_REQUEST_LEN);
    expect(toHex(await requestHash(request))).toBe(v.request_hash_hex);
  });

  it('the proof message is the one the vector browser signed', async () => {
    const msg = opProofMessage({
      ...b,
      requestHash: fromHex(v.request_hash_hex),
      dk: fromHex(v.dk_hex),
      rosterSeq: v.roster_seq,
      head: fromHex(v.roster_head_hex),
      ctr: v.ctr,
    });
    expect(toHex(msg)).toBe(v.proof_message_hex);
    const key = await crypto.subtle.importKey(
      'raw',
      fromHex(deviceVectors.device.pub_hex),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    expect(await crypto.subtle.verify(SIG, key, fromHex(v.proof_sig_hex), msg)).toBe(true);
    expect(() =>
      opProofMessage({
        ...b,
        requestHash: new Uint8Array(32),
        dk: new Uint8Array(32),
        rosterSeq: 0,
        head: new Uint8Array(32),
        ctr: 0,
      }),
    ).toThrow();
  });

  it("the browser's own proof verifies under its key, a new counter each time", async () => {
    const { device } = await vectorDevice();
    const rqh = await requestHash(request);
    const one = await device.proveOperation(b, rqh);
    const two = await device.proveOperation(b, rqh);
    // A count from one, nothing of this browser's clock.
    expect([one.ctr, two.ctr]).toEqual([1, 2]);
    expect(one.rc).toBeUndefined();
    const key = await crypto.subtle.importKey(
      'raw',
      fromHex(deviceVectors.device.pub_hex),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const msg = opProofMessage({
      ...b,
      requestHash: rqh,
      dk: decodeBase64Url(one.dk),
      rosterSeq: one.rs,
      head: decodeBase64Url(one.rh),
      ctr: one.ctr,
    });
    expect(await crypto.subtle.verify(SIG, key, decodeBase64Url(one.dp), msg)).toBe(true);
  });

  it('opens the reply only under the pinned machine key, for this request', async () => {
    const rqh = await requestHash(request);
    expect(toHex(await replyMessage(b, rqh, to, sealed))).toBe(v.reply_message_hex);
    const keys = await opKeys(km, b);
    const pt = await openReply(b, pub, keys.reply, rqh, to, sealed, sig);
    expect(pt === null ? null : new TextDecoder().decode(pt)).toBe(v.reply);
    const other = new Uint8Array(pub);
    other[0] = (other[0] ?? 0) ^ 1;
    expect(await openReply(b, other, keys.reply, rqh, to, sealed, sig), 'another machine key').toBeNull();
    expect(
      await openReply({ ...b, machineId: 'm_other' }, pub, keys.reply, rqh, to, sealed, sig),
      'another machine',
    ).toBeNull();
    expect(
      await openReply({ ...b, epoch: b.epoch + 1 }, pub, keys.reply, rqh, to, sealed, sig),
      'another epoch',
    ).toBeNull();
    expect(
      await openReply(b, pub, keys.reply, rqh, { ...to, ctr: to.ctr + 1 }, sealed, sig),
      'another counter',
    ).toBeNull();
    const dk = to.dk.slice();
    dk[0] = (dk[0] ?? 0) ^ 1;
    expect(
      await openReply(b, pub, keys.reply, rqh, { ...to, dk }, sealed, sig),
      'another browser',
    ).toBeNull();
  });

  it('refuses every refused case', async () => {
    const keys = await opKeys(km, b);
    for (const r of v.refused) {
      const req = r.request_b64 === undefined ? request.slice() : decodeBase64Url(r.request_b64);
      const sl = r.sealed_b64 === undefined ? sealed.slice() : decodeBase64Url(r.sealed_b64);
      if (r.side === 'request') continue; // the machine opens requests: the Go side checks these
      if (r.flip >= 0) sl[r.flip] = (sl[r.flip] ?? 0) ^ 1;
      const rqh = await requestHash(req);
      const at = r.id === 'sig-for-another-counter' ? { ...to, ctr: to.ctr + 1 } : to;
      const got =
        r.side === 'reply'
          ? await openSealedReply(keys.reply, rqh, sl)
          : await openReply(b, pub, keys.reply, rqh, at, sl, sig);
      expect(got, r.id).toBeNull();
    }
  });

  it('unpads strictly', () => {
    expect(() => unpad(Uint8Array.of(0, 0, 0, 1, 7, 1))).toThrow();
    expect(() => unpad(Uint8Array.of(0, 0, 0, 9, 7))).toThrow();
    expect(unpad(Uint8Array.of(0, 0, 0, 1, 7, 0))).toEqual(Uint8Array.of(7));
  });
});

const sv = deviceVectors.secret;
const sb: SecretBinding = { cpOrigin: sv.cp_origin, machineId: sv.machine_id, keyVersion: sv.key_version };
const sto = { dk: fromHex(sv.dk_hex), ctr: sv.ctr };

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

describe('the secret request vectors (protocol/device-v1-vectors.json, secret)', () => {
  it('makes every message the machine checks or signs', async () => {
    const epk = fromHex(sv.epk_hex);
    expect(toHex(await secretRequestHash(epk))).toBe(sv.rqh_hex);
    const msg = secretProofMessage({
      ...sb,
      epk,
      dk: sto.dk,
      rosterSeq: sv.roster_seq,
      head: fromHex(sv.roster_head_hex),
      ctr: sv.ctr,
    });
    expect(toHex(msg)).toBe(sv.proof_message_hex);
    const key = await crypto.subtle.importKey(
      'raw',
      fromHex(deviceVectors.device.pub_hex),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    expect(await crypto.subtle.verify(SIG, key, fromHex(sv.proof_sig_hex), msg)).toBe(true);
    expect(toHex(secretInfo(sb, epk, fromHex(sv.machine_epk_hex)))).toBe(sv.info_hex);
    const sealed = decodeBase64Url(sv.sealed_b64);
    expect(toHex(await secretReplyMessage(sb, sv.epoch, epk, sto, sealed))).toBe(sv.reply_message_hex);
  });

  it("takes the machine's count only when its signature covers this asking and this count", async () => {
    const epk = fromHex(sv.epk_hex);
    const pub = fromHex(sv.machine_pub_hex);
    const sig = fromHex(sv.behind_sig_hex);
    expect(toHex(secretBehindMessage(sb, epk, sto, sv.behind_ctr_max))).toBe(sv.behind_message_hex);
    expect(await openSecretBehind(sb, pub, epk, sto, sv.behind_ctr_max, sig)).toBe(sv.behind_ctr_max);
    expect(await openSecretBehind(sb, pub, epk, sto, sv.behind_ctr_max + 1, sig), 'another count').toBeNull();
    expect(
      await openSecretBehind(sb, pub, epk, { ...sto, ctr: sto.ctr + 1 }, sv.behind_ctr_max, sig),
      'another counter',
    ).toBeNull();
    const other = epk.map((x, i) => (i === 5 ? x ^ 1 : x));
    expect(await openSecretBehind(sb, pub, other, sto, sv.behind_ctr_max, sig), 'another key').toBeNull();
  });

  it('opens the secret into a key nothing can export, which derives what the bytes derive', async () => {
    const k = await openSecret(
      sb,
      fromHex(sv.machine_pub_hex),
      await vectorEphemeral(),
      fromHex(sv.epk_hex),
      sto,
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

  it('refuses every refused case, another proof, another key and a bad signature', async () => {
    const priv = await vectorEphemeral();
    const epk = fromHex(sv.epk_hex);
    const pub = fromHex(sv.machine_pub_hex);
    const sig = fromHex(sv.reply_sig_hex);
    const sealed = decodeBase64Url(sv.sealed_b64);
    for (const r of sv.refused) {
      const sl = r.sealed_b64 === undefined ? sealed.slice() : decodeBase64Url(r.sealed_b64);
      if (r.flip >= 0) sl[r.flip] = (sl[r.flip] ?? 0) ^ 1;
      expect(await openSecret(sb, pub, priv, epk, sto, r.epoch ?? sv.epoch, sl, sig), r.id).toBeNull();
    }
    const bad = sig.slice();
    bad[0] = (bad[0] ?? 0) ^ 1;
    expect(await openSecret(sb, pub, priv, epk, sto, sv.epoch, sealed, bad), 'bad signature').toBeNull();
    expect(
      await openSecret(sb, pub, priv, epk, { ...sto, ctr: sto.ctr + 1 }, sv.epoch, sealed, sig),
      'another counter',
    ).toBeNull();
    const other = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    const otherEpk = new Uint8Array(await crypto.subtle.exportKey('raw', other.publicKey));
    expect(
      await openSecret(sb, pub, other.privateKey, otherEpk, sto, sv.epoch, sealed, sig),
      'another key asked with',
    ).toBeNull();
    expect(
      await openSecret({ ...sb, machineId: 'm_other' }, pub, priv, epk, sto, sv.epoch, sealed, sig),
      'another machine',
    ).toBeNull();
  });
});
