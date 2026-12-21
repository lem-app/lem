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
  opProofMessage,
  openReply,
  openSealedReply,
  replyMessage,
  requestHash,
  sealRequest,
  unpad,
  type OpBinding,
} from './operate';
import { SIG } from './device';

const v = deviceVectors.operation;
const b: OpBinding = { cpOrigin: v.cp_origin, machineId: v.machine_id, keyVersion: v.key_version };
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
    const before = Date.now();
    const one = await device.proveOperation(b, rqh);
    const two = await device.proveOperation(b, rqh);
    expect(two.ctr).toBeGreaterThan(one.ctr);
    expect(one.ctr, 'never below the clock').toBeGreaterThanOrEqual(before);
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
