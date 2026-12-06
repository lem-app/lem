// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from './client';
import { decodeDiscovery, discoverApps, discoverKeyPair, openDiscovery } from './discover';
import type { OperationResult, Signaling } from './signaling';
import type { ProblemCode } from './types';

interface Vectors {
  info: string;
  cases: {
    id: string;
    recipient_d: string;
    recipient_pub: string;
    key: string;
    plaintext: string;
    sealed: string;
  }[];
  rejects: { id: string; recipient_d: string; recipient_pub: string; key: string; sealed: string }[];
}

const vectors = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/app-discover-v1-vectors.json'), 'utf8'),
) as Vectors;

/** The recipient's private key from its scalar and public point. */
async function recipient(d: string, pubRaw: Uint8Array): Promise<CryptoKey> {
  const jwk: JsonWebKey = {
    kty: 'EC',
    crv: 'P-256',
    d,
    x: encodeBase64Url(pubRaw.slice(1, 33)),
    y: encodeBase64Url(pubRaw.slice(33, 65)),
  };
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

describe('the sealed answer (protocol/app-discover-v1-vectors.json)', () => {
  it('opens every case to its plaintext, which the contract accepts', async () => {
    expect(vectors.info).toBe('lem-app-discover-v1');
    for (const c of vectors.cases) {
      const pub = decodeBase64Url(c.recipient_pub);
      const priv = await recipient(c.recipient_d, pub);
      const plain = await openDiscovery(priv, pub, c.key, decodeBase64Url(c.sealed));
      expect(new TextDecoder().decode(plain), c.id).toBe(c.plaintext);
      expect(decodeDiscovery(plain).v).toBe(1);
    }
  });

  it('[secure] opens no reject: a changed byte, another key, another recipient', async () => {
    expect(vectors.rejects.length).toBeGreaterThanOrEqual(5);
    for (const r of vectors.rejects) {
      const pub = decodeBase64Url(r.recipient_pub);
      const priv = await recipient(r.recipient_d, pub);
      await expect(openDiscovery(priv, pub, r.key, decodeBase64Url(r.sealed)), r.id).rejects.toThrow();
    }
  });

  it('[secure] a key pair is made per request and its private key cannot be exported', async () => {
    const a = await discoverKeyPair();
    const b = await discoverKeyPair();
    expect(a.privateKey.extractable).toBe(false);
    expect(a.publicRaw).toHaveLength(65);
    expect(encodeBase64Url(a.publicRaw)).not.toBe(encodeBase64Url(b.publicRaw));
    await expect(crypto.subtle.exportKey('jwk', a.privateKey)).rejects.toThrow();
  });

  it('[secure] refuses an opened answer the contract refuses: markup is text, a bidi control is not', () => {
    const one = (l: object) =>
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          listeners: [{ port: 1, addr: '127.0.0.1', foreign: false, ...l }],
          truncated: false,
        }),
      );
    expect(decodeDiscovery(one({ title: '<img src=x onerror=alert(1)>' })).listeners[0]?.title).toBe(
      '<img src=x onerror=alert(1)>',
    );
    expect(() => decodeDiscovery(one({ title: 'a‮b' }))).toThrow();
    expect(() => decodeDiscovery(one({ cmdline: '/usr/bin/x --token=y' }))).toThrow();
    expect(() => decodeDiscovery(new Uint8Array([0xff]))).toThrow();
  });
});

function fakeSignaling(): Signaling & { emit: (m: OperationResult) => void } {
  const byKey = new Map<string, (m: OperationResult) => void>();
  return {
    ready: async () => {},
    onOperation: (key: string, fn: (m: OperationResult) => void) => {
      byKey.set(key, fn);
      return () => byKey.delete(key);
    },
    emit: (m: OperationResult) => byKey.get(m.key)?.(m),
  } as unknown as Signaling & { emit: (m: OperationResult) => void };
}

describe('discoverApps', () => {
  it.each<[ProblemCode, number]>([
    ['engine_outdated', 409],
    // A control plane older than app.discover does not know the kind.
    ['bad_request', 400],
    ['not_found', 404],
  ])('is "unsupported" when the control plane answers %s, and asks once', async (code, status) => {
    const createOperation = vi.fn(async () =>
      Promise.reject(new ProblemError({ type: 'about:blank', title: 'refused', status, code })),
    );
    const out = await discoverApps({ createOperation } as unknown as Api, fakeSignaling(), 'm_1');
    expect(out).toEqual({ kind: 'unsupported' });
    expect(createOperation).toHaveBeenCalledTimes(1);
  });

  it('is an error on any other refusal', async () => {
    const createOperation = vi.fn(async () =>
      Promise.reject(
        new ProblemError({
          type: 'about:blank',
          title: 'Too many requests',
          status: 429,
          code: 'rate_limited',
        }),
      ),
    );
    const out = await discoverApps({ createOperation } as unknown as Api, fakeSignaling(), 'm_1');
    expect(out).toEqual({ kind: 'error', message: 'Too many requests' });
  });

  it('sends an app.discover document with a fresh reply_key, and reads a failed result as an error', async () => {
    const sig = fakeSignaling();
    let sent: { kind: string; key: string; args: { reply_key: string } } | undefined;
    const createOperation = vi.fn(async (_m: string, request: string) => {
      sent = JSON.parse(new TextDecoder().decode(decodeBase64Url(request))) as typeof sent;
      const key = sent?.key ?? '';
      setTimeout(() =>
        sig.emit({
          type: 'operation.result',
          machine_id: 'm_1',
          key,
          state: 'failed',
          error: { code: 'internal', message: 'listener check failed', retryable: false },
        } as OperationResult),
      );
      return { key };
    });
    const out = await discoverApps({ createOperation } as unknown as Api, sig, 'm_1');
    expect(sent?.kind).toBe('app.discover');
    expect(decodeBase64Url(sent?.args.reply_key ?? '')).toHaveLength(65);
    expect(out).toEqual({ kind: 'error', message: 'listener check failed' });
  });
});
