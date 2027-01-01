// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine's own key and its signed answers about its lock, as docs/protocol/lock.md writes them.

import { createCipheriv, createECDH, createHash, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import { D } from './rt.ts';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest();
const str16 = (s: string) => Buffer.concat([Buffer.of(s.length >> 8, s.length & 0xff), Buffer.from(s)]);
const domain = (tag: string) => Buffer.from(`${tag}\0`);
const point = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return e;
};

export interface LockMachine {
  pub: Buffer;
  sealTo: Buffer;
  answer(id: string, request: Buffer, report: object): { sealed: string; sig: string };
}

export function lockMachine(): LockMachine {
  const own = generateKeyPairSync('ed25519');
  const sealTo = point().getPublicKey();
  return {
    pub: (own.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-32),
    sealTo,
    answer(id, request, report) {
      const binding = Buffer.concat([str16(D), str16(id), Buffer.of(0, 0, 0, 1)]);
      const once = request.subarray(0, 65);
      const e = point();
      const info = Buffer.concat([domain('lem-lock-answer-v1'), binding, once, e.getPublicKey()]);
      const key = Buffer.from(hkdfSync('sha256', e.computeSecret(once), Buffer.alloc(0), info, 32));
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      const plain = JSON.stringify({ key: sealTo.toString('base64url'), ...report });
      const sealed = Buffer.concat([e.getPublicKey(), iv, c.update(plain), c.final(), c.getAuthTag()]);
      const message = Buffer.concat([domain('lem-lock-report-v1'), binding, sha256(request), sha256(sealed)]);
      return { sealed: sealed.toString('base64url'), sig: sign(null, message, own.privateKey).toString('base64url') };
    },
  };
}
