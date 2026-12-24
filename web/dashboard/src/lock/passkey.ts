// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What Lock asks of navigator.credentials, and what it takes from the answers.

import { concat, LockError, prefixed, Reader } from './codec';
import { checkPasskey, ES256, RS256, type Passkey } from './statements';
import { keptTransports, transportBits, transportNames } from './transports';

export interface NewPasskey {
  rpId: string;
  // Every passkey of a lock carries its ID, so a touch on a new browser says which lock it is, and
  // the control plane need not be asked.
  lockId: Uint8Array;
  // What the person sees beside the passkey in their password manager.
  name: string;
  // Those already in the set. An authenticator holding one makes no second, which with the same
  // user ID would take its place.
  existing: readonly Pick<Passkey, 'credentialId'>[];
  // On this device, or only on a phone or a security key. Without: on any.
  where?: 'here' | 'elsewhere';
}

const descriptors = (set: readonly Pick<Passkey, 'credentialId'>[]): PublicKeyCredentialDescriptor[] =>
  set.map((p) => ({ type: 'public-key', id: new Uint8Array(p.credentialId) }));

const ATTACHMENT = { here: 'platform', elsewhere: 'cross-platform' } as const;

// For navigator.credentials.create({ publicKey }). Nothing is read back from the challenge: a new
// passkey proves nothing until one already trusted, or the machine's owner, puts it in the set.
export function createOptions(p: NewPasskey): PublicKeyCredentialCreationOptions {
  if (p.lockId.length !== 32) throw new LockError('lock-id');
  return {
    rp: { id: p.rpId, name: 'Lem' },
    user: { id: new Uint8Array(p.lockId), name: p.name, displayName: p.name },
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    pubKeyCredParams: [
      { type: 'public-key', alg: ES256 },
      { type: 'public-key', alg: RS256 },
    ],
    excludeCredentials: descriptors(p.existing),
    authenticatorSelection: {
      ...(p.where ? { authenticatorAttachment: ATTACHMENT[p.where] } : {}),
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    },
    attestation: 'none',
  };
}

// For navigator.credentials.get({ publicKey }): any of this account's passkeys, or only those given.
// An authenticator need not say which lock a passkey is of when it was asked for by name.
// Transports narrow what a browser tries, and only the one that made a passkey was told them for itself:
// elsewhere the passkey may be on a phone, whatever the lock's history says.
export function getOptions(
  rpId: string,
  challenge: Uint8Array,
  only: readonly Pick<Passkey, 'credentialId'>[] = [],
): PublicKeyCredentialRequestOptions {
  return {
    rpId,
    challenge: new Uint8Array(challenge),
    allowCredentials: descriptors(only).map((d) => {
      const transports = transportNames(keptTransports(d.id));
      return transports.length === 0 ? d : { ...d, transports: transports as AuthenticatorTransport[] };
    }),
    userVerification: 'required',
  };
}

// Where the passkey was: 'platform' for this device. No signature covers it.
interface Attached {
  authenticatorAttachment?: string | null;
}

export interface Created extends Attached {
  rawId: ArrayBuffer;
  // 'platform' for one that this device made, by the browser's word.
  authenticatorAttachment?: string | null;
  response: Pick<
    AuthenticatorAttestationResponse,
    'getPublicKey' | 'getPublicKeyAlgorithm' | 'getAuthenticatorData'
  > &
    Partial<Pick<AuthenticatorAttestationResponse, 'getTransports'>>;
}

// rpIdHash ‖ flags ‖ signCount, then the new credential: its AAGUID first.
const FLAGS = 32;
const AAGUID = 37;
const CAN_SYNC = 0x08;
const HAS_CREDENTIAL = 0x40;

// Labels only, so data without them makes a passkey of an unknown kind, not a refusal.
function labels(data: Uint8Array): Pick<Passkey, 'aaguid' | 'syncable'> {
  const flags = data[FLAGS] ?? 0;
  const known = (flags & HAS_CREDENTIAL) !== 0 && data.length >= AAGUID + 16;
  return {
    aaguid: known ? data.slice(AAGUID, AAGUID + 16) : new Uint8Array(16),
    syncable: (flags & CAN_SYNC) !== 0,
  };
}

// The set's entry for a passkey just made; a LockError for one no machine would take.
export function createdPasskey(c: Created, addedAt: number): Passkey {
  const key = c.response.getPublicKey();
  // null: a key of a kind the browser itself does not know.
  if (key === null) throw new LockError('algorithm');
  const p: Passkey = {
    credentialId: new Uint8Array(c.rawId),
    algorithm: c.response.getPublicKeyAlgorithm(),
    publicKey: new Uint8Array(key),
    addedAt,
    transports: transportBits(c.response.getTransports?.() ?? []),
    ...labels(new Uint8Array(c.response.getAuthenticatorData())),
  };
  checkPasskey(p);
  return p;
}

// Which lock the passkey just used belongs to. Its answer is not under the signature: it comes from
// this browser's own authenticator, and tells the browser alone what to believe.
export function lockOf(a: { response: Pick<AuthenticatorAssertionResponse, 'userHandle'> }): Uint8Array {
  const id = a.response.userHandle;
  if (id?.byteLength !== 32) throw new LockError('lock-id');
  return new Uint8Array(id);
}

export interface Asserted extends Attached {
  rawId: ArrayBuffer;
  response: Pick<AuthenticatorAssertionResponse, 'authenticatorData' | 'clientDataJSON' | 'signature'>;
}

export const MAX_STATEMENT = 16384;

const LIMITS = {
  statement: MAX_STATEMENT,
  credentialId: 1023,
  authenticatorData: 1024,
  clientData: 4096,
  signature: 512,
};

function part(b: ArrayBuffer | Uint8Array, limit: number): Uint8Array {
  const v = new Uint8Array(b);
  if (v.length > limit) throw new LockError('size');
  return prefixed(v);
}

// A statement and the assertion over its challenge, as a machine reads them.
export function signedStatement(statement: Uint8Array, a: Asserted): Uint8Array {
  return concat(
    part(statement, LIMITS.statement),
    part(a.rawId, LIMITS.credentialId),
    part(a.response.authenticatorData, LIMITS.authenticatorData),
    part(a.response.clientDataJSON, LIMITS.clientData),
    part(a.response.signature, LIMITS.signature),
  );
}

export interface Signed {
  statement: Uint8Array;
  credentialId: Uint8Array;
  authenticatorData: Uint8Array;
  clientData: Uint8Array;
  signature: Uint8Array;
}

// From a copy: what was verified must stay so when the caller uses its buffer again.
export function decodeSigned(b: Uint8Array): Signed {
  const r = new Reader(new Uint8Array(b));
  const s = {
    statement: r.bytes(),
    credentialId: r.bytes(),
    authenticatorData: r.bytes(),
    clientData: r.bytes(),
    signature: r.bytes(),
  };
  r.done();
  for (const [k, limit] of Object.entries(LIMITS))
    if (s[k as keyof typeof LIMITS].length > limit) throw new LockError('size');
  return s;
}
