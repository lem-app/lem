// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Lock for a tab on its resource's own origin. It cannot reach the pass or the pins, and gets by with
// what the dashboard handed over for this one resource. Small, for the tab loads it: no store and
// nothing of the dashboard's.

import type { HostKey, LockCode } from '@/api/types';

// What a connection asks of Lock, in a pane and in a tab of its own.
export interface ConnectionLock {
  // Before anything is sent to the machine: the key the control plane named for it, refused by
  // throwing unless it is the one to hold the machine to.
  check(named: HostKey): Promise<void>;
  // connection.answer's lock member, or undefined for none.
  answer(ask: ConnectionAsk): Promise<string | undefined>;
  // The machine refused with this code. Resolves when one more attempt is worth it; throws otherwise.
  refused(code: LockCode): Promise<void>;
}

// The parts of a connection that the proof names. Resource and action are what the page asked for and
// never what a permit says. Fingerprints: SHA-256 of both certificates.
export interface ConnectionAsk {
  cid: string;
  permit: string;
  resource: string;
  action: 'terminal.attach' | 'app.open';
  hostFingerprint: Uint8Array;
  browserFingerprint: Uint8Array;
}

// All a tab needs, none of which it may take from the control plane.
export interface Handover {
  cpOrigin: string;
  accountId: string;
  machineId: string;
  machineKey: Uint8Array;
  keyVersion: number;
  // What the tab seals its proof to.
  lockKey: Uint8Array;
  resource: string;
  action: ConnectionAsk['action'];
  delegation: Uint8Array;
}

const notBuilt = (): never => {
  throw new Error('not built');
};

// The key a tab makes for itself. Nothing exports its private half.
export async function newTabKey(): Promise<{ key: CryptoKey; pub: Uint8Array }> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return { key: kp.privateKey, pub: new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)) };
}

/* eslint-disable @typescript-eslint/no-unused-vars */
export const writeHandover = (_h: Handover): Uint8Array => notBuilt();

// Null for anything but the exact bytes of one.
export const readHandover = (_b: Uint8Array): Handover | null => notBuilt();

// key: the tab's own, that the handover's delegation names.
export const tabLock = (_h: Handover, _key: CryptoKey): ConnectionLock => notBuilt();
