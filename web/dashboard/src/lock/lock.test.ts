// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeBase64Url as bytes, encodeBase64Url as b64 } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { LockError } from './codec';
import { createdPasskey, createOptions, getOptions, lockOf, signedStatement, type Asserted } from './passkey';
import {
  connectionMessage,
  lowS,
  operationMessage,
  secretMessage,
  signProof,
  type ConnectionProof,
  type OperationProof,
} from './proof';
import {
  challenge,
  encodeChange,
  encodeChangeWithPass,
  encodeFirst,
  firstState,
  encodePass,
  encodeState,
  head,
  type Pass,
  type Trust,
} from './statements';

type Kind = 'pass' | 'change' | 'first' | 'state' | 'change-with-pass';

interface Fields {
  lock_id: string;
  prev: string;
  account_id: string;
  browser_key: string;
  issued_at: number;
  not_after: number;
  epoch: string;
  seq: number;
  locked: boolean;
  rp_id: string;
  origins: string[];
  passkeys: {
    credential_id: string;
    algorithm: number;
    public_key: string;
    added_at: number;
    aaguid: string;
    syncable: boolean;
    transports?: number;
    sealed_name?: string;
  }[];
  names_key_id?: string;
  pass?: Fields;
}

interface ProofCase {
  id: string;
  do: keyof typeof messages;
  statement: string;
  fields: {
    cp_origin: string;
    account_id: string;
    machine_id: string;
    key_version: number;
    head: string;
    connection_id?: string;
    permit_hash?: string;
    resource?: string;
    action?: string;
    host_fingerprint?: string;
    browser_fingerprint?: string;
    request_hash?: string;
    key?: string;
    not_after?: number;
  };
  message: string;
  sig: string;
  want: string;
}

const messages = { connection: connectionMessage, operation: operationMessage, secret: secretMessage };

const corpus = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/lock-corpus-v1.json'), 'utf8'),
) as {
  statements: {
    id: string;
    kind: Kind;
    want: string;
    engine_only?: boolean;
    fields: Fields;
    encoding: string;
    challenge: string;
    head?: string;
  }[];
  packaging: Record<
    'statement' | 'credential_id' | 'authenticator_data' | 'client_data_json' | 'signature' | 'signed',
    string
  >;
  proofs: ProofCase[];
};

const pass = (f: Fields): Pass => ({
  lockId: bytes(f.lock_id),
  accountId: f.account_id,
  browserKey: bytes(f.browser_key),
  issuedAt: f.issued_at,
  notAfter: f.not_after,
  epoch: bytes(f.epoch),
});

function encode(kind: Kind, f: Fields): Uint8Array {
  if (kind === 'pass') return encodePass(pass(f));
  if (f.pass) {
    if (kind === 'first') return encodeFirst({ ...trust(f), pass: pass(f.pass) });
    return encodeChangeWithPass(trust(f), pass(f.pass));
  }
  return kind === 'change' ? encodeChange(trust(f)) : encodeState(trust(f));
}

const trust = (f: Fields): Trust => ({
  lockId: bytes(f.lock_id),
  accountId: f.account_id,
  seq: f.seq,
  epoch: bytes(f.epoch),
  prev: bytes(f.prev),
  locked: f.locked,
  rpId: f.rp_id,
  origins: f.origins,
  passkeys: f.passkeys.map((p) => ({
    credentialId: bytes(p.credential_id),
    algorithm: p.algorithm,
    publicKey: bytes(p.public_key),
    addedAt: p.added_at,
    aaguid: bytes(p.aaguid),
    syncable: p.syncable,
    ...(p.transports !== undefined ? { transports: p.transports } : {}),
    ...(p.sealed_name !== undefined ? { sealedName: bytes(p.sealed_name) } : {}),
  })),
  ...(f.names_key_id !== undefined ? { namesKeyId: bytes(f.names_key_id) } : {}),
});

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
    if (c.head !== undefined) expect(b64(await head(trust(c.fields)))).toBe(c.head);
  });

  it('refuses a lock ID, a previous head and an epoch of another length', () => {
    const f = corpus.statements.find((c) => c.id === 'state')?.fields;
    if (!f) throw new Error('the corpus has no state');
    expect(refusal(() => encodeState({ ...trust(f), lockId: new Uint8Array(33).fill(1) }))).toBe('lock-id');
    expect(refusal(() => encodeState({ ...trust(f), prev: new Uint8Array(33).fill(1) }))).toBe('previous');
    expect(refusal(() => encodeState({ ...trust(f), epoch: new Uint8Array(33).fill(1) }))).toBe('epoch');
  });

  it('names the state a first one makes', () => {
    const f = corpus.statements.find((c) => c.id === 'first')?.fields;
    if (!f?.pass) throw new Error('the corpus has no first state');
    expect(firstState(trust(f))).toEqual(trust(f));
  });

  it('names the state a first one with names makes', () => {
    const f = corpus.statements.find((c) => c.id === 'named-first')?.fields;
    if (!f?.pass) throw new Error('the corpus has no first state with names');
    expect(firstState(trust(f))).toEqual(trust(f));
  });

  // The names would be lost.
  it.each([{ transports: 1 }, { sealedName: new Uint8Array(92) }])(
    'refuses %o without a names key',
    (extra) => {
      const f = corpus.statements.find((c) => c.id === 'state')?.fields;
      if (!f) throw new Error('the corpus has no state');
      const t = trust(f);
      const passkeys = t.passkeys.map((p) => ({ ...p, ...extra }));
      expect(refusal(() => encodeState({ ...t, passkeys }))).toBe('names-key');
    },
  );

  it('refuses a label of another length', () => {
    const f = corpus.statements.find((c) => c.id === 'state')?.fields;
    if (!f) throw new Error('the corpus has no state');
    const t = trust(f);
    const passkeys = t.passkeys.map((p) => ({ ...p, aaguid: new Uint8Array(15) }));
    expect(refusal(() => encodeState({ ...t, passkeys }))).toBe('passkeys');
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

  it('asks for a discoverable passkey with the person verified, in a kind the machines take', () => {
    const lockId = new Uint8Array(32).fill(7);
    const make = { rpId: 'lem.example', lockId, name: 'someone', existing: [{ credentialId: id }] };
    const o = createOptions(make);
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
    expect(createOptions(make).challenge).not.toEqual(o.challenge);
    // The passkey carries the lock's ID and gives it back at every touch.
    expect(o.user.id).toEqual(lockId);
    expect(lockOf({ response: { userHandle: buffer(o.user.id as Uint8Array) } })).toEqual(lockId);
    expect(refusal(() => lockOf({ response: { userHandle: null } }))).toBe('lock-id');
    expect(refusal(() => lockOf({ response: { userHandle: new ArrayBuffer(31) } }))).toBe('lock-id');
    expect(refusal(() => createOptions({ ...make, lockId: new Uint8Array(31) }))).toBe('lock-id');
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
    const aaguid = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    const data = (flags: number, ...rest: number[]) =>
      Uint8Array.of(...new Uint8Array(32).fill(9), flags, 0, 0, 0, 0, ...rest);
    const synced = data(0x5d, ...aaguid, 0, 16, ...id);
    const made = (alg: number, k: Uint8Array | null, auth = synced) => ({
      rawId: buffer(id),
      response: {
        getPublicKey: () => k && buffer(k),
        getPublicKeyAlgorithm: () => alg,
        getAuthenticatorData: () => buffer(auth),
      },
    });
    const entry = {
      credentialId: id,
      algorithm: -7,
      publicKey: key,
      addedAt: 5,
      aaguid,
      syncable: true,
      transports: 0,
    };
    expect(createdPasskey(made(-7, key), 5)).toEqual(entry);
    expect(createdPasskey(made(-7, key, data(0x45, ...aaguid, 0, 16, ...id)), 5)).toEqual({
      ...entry,
      syncable: false,
    });
    // An authenticator that says nothing about itself still makes a passkey.
    const unknown = { ...entry, aaguid: new Uint8Array(16) };
    expect(createdPasskey(made(-7, key, data(0x1d, ...aaguid)), 5)).toEqual(unknown);
    expect(createdPasskey(made(-7, key, data(0x5d, 1, 2)), 5)).toEqual(unknown);
    expect(refusal(() => createdPasskey(made(-7, null), 5))).toBe('algorithm');
    expect(refusal(() => createdPasskey(made(-8, key), 5))).toBe('algorithm');
    expect(refusal(() => createdPasskey(made(-257, key), 5))).toBe('public-key');
  });
});

// The fields a kind has not are empty, and its message leaves them out.
const proof = (c: ProofCase): ConnectionProof & OperationProof => ({
  cpOrigin: c.fields.cp_origin,
  accountId: c.fields.account_id,
  machineId: c.fields.machine_id,
  keyVersion: c.fields.key_version,
  head: bytes(c.fields.head),
  pass: bytes(c.statement),
  connectionId: c.fields.connection_id ?? '',
  permitHash: bytes(c.fields.permit_hash ?? ''),
  resource: c.fields.resource ?? '',
  action: c.fields.action ?? '',
  hostFingerprint: bytes(c.fields.host_fingerprint ?? ''),
  browserFingerprint: bytes(c.fields.browser_fingerprint ?? ''),
  requestHash: bytes(c.fields.request_hash ?? ''),
  key: c.fields.key ?? '',
  notAfter: c.fields.not_after ?? 0,
});

describe('proofs', () => {
  const find = (id: string): ProofCase => {
    const c = corpus.proofs.find((p) => p.id === id);
    if (!c) throw new Error(`the corpus has no ${id}`);
    return c;
  };

  it.each(corpus.proofs.map((c) => [c.id, c] as const))('%s: the message', async (_, c) => {
    const made = messages[c.do](proof(c));
    if (c.want === 'binding') await expect(made).rejects.toMatchObject({ code: 'binding' });
    else expect(b64(await made)).toBe(c.message);
  });

  it.each([
    ['connection', 'head'],
    ['connection', 'permitHash'],
    ['connection', 'hostFingerprint'],
    ['connection', 'browserFingerprint'],
    ['operation', 'requestHash'],
    ['secret', 'requestHash'],
  ] as const)('%s: refuses a %s of another length', async (kind, field) => {
    const p = { ...proof(find(`${kind}-valid`)), [field]: new Uint8Array(31) };
    await expect(messages[kind](p)).rejects.toMatchObject({ code: 'binding' });
  });

  it.each(['connection', 'operation', 'secret'])('%s: a high s becomes the low one', (kind) => {
    const low = bytes(find(`${kind}-valid`).sig);
    expect(lowS(bytes(find(`${kind}-high-s`).sig))).toEqual(low);
    expect(lowS(low)).toEqual(low);
  });

  it('signs with a low s that still verifies', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const message = await connectionMessage(proof(find('connection-valid')));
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
