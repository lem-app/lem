// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeBase64Url as bytes, encodeBase64Url as b64 } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { LockError } from './codec';
import { createdPasskey, createOptions, getOptions, signedStatement, type Asserted } from './passkey';
import { connectionMessage, lowS, operationMessage, secretMessage, signProof } from './proof';
import { challenge, encodeChange, encodeFirst, encodePass, type Passkey } from './statements';

interface Fields {
  account_id: string;
  browser_key: string;
  issued_at: number;
  not_after: number;
  epoch: number;
  seq: number;
  locked: boolean;
  rp_id: string;
  origins: string[];
  passkeys: { credential_id: string; algorithm: number; public_key: string; added_at: number }[];
}

const messages = { connection: connectionMessage, operation: operationMessage, secret: secretMessage };

const corpus = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/lock-corpus-v1.json'), 'utf8'),
) as {
  statements: {
    id: string;
    kind: 'pass' | 'change' | 'first';
    want: string;
    engine_only?: boolean;
    fields: Fields;
    encoding: string;
    challenge: string;
  }[];
  packaging: Record<
    'statement' | 'credential_id' | 'authenticator_data' | 'client_data_json' | 'signature' | 'signed',
    string
  >;
  proofs: {
    id: string;
    do: keyof typeof messages;
    input: string;
    message: string;
    sig: string;
    want: string;
  }[];
};

function encode(kind: string, f: Fields): Uint8Array {
  if (kind === 'pass')
    return encodePass({
      accountId: f.account_id,
      browserKey: bytes(f.browser_key),
      issuedAt: f.issued_at,
      notAfter: f.not_after,
      epoch: f.epoch,
    });
  const passkeys: Passkey[] = f.passkeys.map((p) => ({
    credentialId: bytes(p.credential_id),
    algorithm: p.algorithm,
    publicKey: bytes(p.public_key),
    addedAt: p.added_at,
  }));
  const first = { accountId: f.account_id, rpId: f.rp_id, origins: f.origins, passkeys };
  return kind === 'first'
    ? encodeFirst(first)
    : encodeChange({ ...first, seq: f.seq, epoch: f.epoch, locked: f.locked });
}

function refusal(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    if (e instanceof LockError) return e.code;
    throw e;
  }
  return '';
}

const buffer = (b: Uint8Array): ArrayBuffer => new Uint8Array(b).buffer;

const packaged = (): { statement: Uint8Array; asserted: Asserted } => ({
  statement: bytes(corpus.packaging.statement),
  asserted: {
    rawId: buffer(bytes(corpus.packaging.credential_id)),
    response: {
      authenticatorData: buffer(bytes(corpus.packaging.authenticator_data)),
      clientDataJSON: buffer(bytes(corpus.packaging.client_data_json)),
      signature: buffer(bytes(corpus.packaging.signature)),
    },
  },
});

describe('statements (protocol/lock-corpus-v1.json)', () => {
  it.each(corpus.statements.map((c) => [c.id, c] as const))('%s', async (_, c) => {
    expect(b64(await challenge(bytes(c.encoding)))).toBe(c.challenge);
    // A key off its curve has the right shape; only the engine sees it is none.
    if (c.engine_only || c.want === '') expect(b64(encode(c.kind, c.fields))).toBe(c.encoding);
    else expect(refusal(() => encode(c.kind, c.fields))).toBe(c.want);
  });
});

describe('asking a passkey', () => {
  const statement = bytes(corpus.packaging.statement);
  const id = bytes(corpus.packaging.credential_id);

  it('packages a statement and its assertion as the engine reads them', () => {
    const p = packaged();
    expect(b64(signedStatement(p.statement, p.asserted))).toBe(corpus.packaging.signed);
  });

  it.each([
    ['statement', 16385],
    ['rawId', 1024],
    ['authenticatorData', 1025],
    ['clientDataJSON', 4097],
    ['signature', 513],
  ])('refuses a %s of %d bytes', (what, n) => {
    const p = packaged();
    const long = new ArrayBuffer(n);
    const s = what === 'statement' ? new Uint8Array(long) : p.statement;
    const a = what === 'rawId' ? { ...p.asserted, rawId: long } : p.asserted;
    const response = { ...a.response, ...(what in a.response ? { [what]: long } : {}) };
    expect(refusal(() => signedStatement(s, { ...a, response }))).toBe('size');
  });

  it('asks for a discoverable passkey with the person verified, in a kind the machines take', async () => {
    const make = { rpId: 'lem.example', accountId: 'u_1', name: 'someone', existing: [{ credentialId: id }] };
    const o = await createOptions(make);
    expect(o.rp.id).toBe('lem.example');
    expect(o.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -257]);
    expect(o.attestation).toBe('none');
    expect(o.authenticatorSelection).toEqual({
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    });
    expect(o.excludeCredentials).toEqual([{ type: 'public-key', id }]);
    expect((o.challenge as Uint8Array).length).toBe(32);
    const again = await createOptions(make);
    expect(again.user.id).toEqual(o.user.id);
    expect(again.challenge).not.toEqual(o.challenge);
    expect((await createOptions({ ...make, accountId: 'u_2' })).user.id).not.toEqual(o.user.id);
  });

  it('asks for a signature over the statement with the person verified', async () => {
    const c = await challenge(statement);
    expect(getOptions('lem.example', c)).toEqual({
      rpId: 'lem.example',
      challenge: c,
      allowCredentials: [],
      userVerification: 'required',
    });
    expect(getOptions('lem.example', c, [{ credentialId: id }]).allowCredentials).toEqual([
      { type: 'public-key', id },
    ]);
  });

  it('reads the key of a passkey just made, and refuses one no machine would take', () => {
    const fields = corpus.statements.find((c) => c.id === 'first')?.fields.passkeys[0];
    if (!fields) throw new Error('the corpus has no first set');
    const key = bytes(fields.public_key);
    const made = (alg: number, k: Uint8Array | null) => ({
      rawId: buffer(id),
      response: { getPublicKey: () => k && buffer(k), getPublicKeyAlgorithm: () => alg },
    });
    expect(createdPasskey(made(-7, key), 5)).toEqual({
      credentialId: id,
      algorithm: -7,
      publicKey: key,
      addedAt: 5,
    });
    expect(refusal(() => createdPasskey(made(-7, null), 5))).toBe('algorithm');
    expect(refusal(() => createdPasskey(made(-8, key), 5))).toBe('algorithm');
    expect(refusal(() => createdPasskey(made(-257, key), 5))).toBe('public-key');
  });
});

describe('proofs', () => {
  const pass = bytes(corpus.packaging.statement);

  it.each(corpus.proofs.map((c) => [c.id, c] as const))('%s: the message', async (_, c) => {
    expect(b64(await messages[c.do](pass, bytes(c.input)))).toBe(c.message);
  });

  it('bounds the transcript and the request hash', async () => {
    await expect(connectionMessage(pass, new Uint8Array(0))).rejects.toMatchObject({ code: 'size' });
    await expect(connectionMessage(pass, new Uint8Array(65537))).rejects.toMatchObject({ code: 'size' });
    await expect(operationMessage(pass, new Uint8Array(31))).rejects.toMatchObject({ code: 'size' });
    await expect(secretMessage(pass, new Uint8Array(31))).rejects.toMatchObject({ code: 'size' });
  });

  it.each(['connection', 'operation', 'secret'])(
    '%s: a high s becomes the low one the machines take',
    (kind) => {
      const sig = (id: string) => bytes(corpus.proofs.find((c) => c.id === id)?.sig ?? '');
      expect(lowS(sig(`${kind}-high-s`))).toEqual(sig(kind));
      expect(lowS(sig(kind))).toEqual(sig(kind));
    },
  );

  it('signs with a low s that still verifies', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const message = await connectionMessage(pass, new Uint8Array(1));
    // Half of all signatures start out high.
    for (let i = 0; i < 32; i++) {
      const sig = await signProof(pair.privateKey, message);
      expect(lowS(sig)).toBe(sig);
      expect(
        await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, sig, message),
      ).toBe(true);
    }
  });
});
