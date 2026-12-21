// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What Lock asks of navigator.credentials, and what it takes from the answers.

import { encodeDomain } from '@lem/runtime/lem-protocol.js';
import { concat, LockError, prefixed, sha256, text } from './codec';
import { checkPasskey, ES256, RS256, type Passkey } from './statements';

export interface NewPasskey {
  rpId: string;
  accountId: string;
  // What the person sees beside the passkey in their password manager.
  name: string;
  // Those already in the set: an authenticator holding one makes no second.
  existing: readonly Pick<Passkey, 'credentialId'>[];
}

const descriptors = (set: readonly Pick<Passkey, 'credentialId'>[]): PublicKeyCredentialDescriptor[] =>
  set.map((p) => ({ type: 'public-key', id: new Uint8Array(p.credentialId) }));

// For navigator.credentials.create({ publicKey }). Nothing is read back from the challenge: a new
// passkey proves nothing until one already trusted, or the machine's owner, puts it in the set.
export async function createOptions(p: NewPasskey): Promise<PublicKeyCredentialCreationOptions> {
  // One handle for each account, which does not give the account away to the authenticator.
  const handle = await sha256(concat(encodeDomain('lem-lock-user-v1'), text(p.accountId)));
  return {
    rp: { id: p.rpId, name: 'Lem' },
    user: { id: new Uint8Array(handle), name: p.name, displayName: p.name },
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    pubKeyCredParams: [
      { type: 'public-key', alg: ES256 },
      { type: 'public-key', alg: RS256 },
    ],
    excludeCredentials: descriptors(p.existing),
    authenticatorSelection: {
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    },
    attestation: 'none',
  };
}

// For navigator.credentials.get({ publicKey }): any of this account's passkeys, or only those given.
export function getOptions(
  rpId: string,
  challenge: Uint8Array,
  only: readonly Pick<Passkey, 'credentialId'>[] = [],
): PublicKeyCredentialRequestOptions {
  return {
    rpId,
    challenge: new Uint8Array(challenge),
    allowCredentials: descriptors(only),
    userVerification: 'required',
  };
}

export interface Created {
  rawId: ArrayBuffer;
  response: Pick<
    AuthenticatorAttestationResponse,
    'getPublicKey' | 'getPublicKeyAlgorithm' | 'getAuthenticatorData'
  >;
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
    ...labels(new Uint8Array(c.response.getAuthenticatorData())),
  };
  checkPasskey(p);
  return p;
}

export interface Asserted {
  rawId: ArrayBuffer;
  response: Pick<AuthenticatorAssertionResponse, 'authenticatorData' | 'clientDataJSON' | 'signature'>;
}

const LIMITS = {
  statement: 16384,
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
