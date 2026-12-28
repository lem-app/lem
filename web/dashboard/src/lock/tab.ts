// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Lock for a tab on its resource's own origin. It cannot reach the pass or the pins, and gets by with
// what the dashboard handed over for this one resource. Small, for the tab loads it: no store and
// nothing of the dashboard's.

import {
  decodeBase64Url,
  encodeBase64Url,
  encodeDomain,
  isStrictPoint,
  permitHash,
} from '@lem/runtime/lem-protocol.js';
import type { HostKey, LockCode } from '@/api/types';
import { sealBox } from './box';
import { concat, prefixed, Reader, same, text, u32 } from './codec';
import { decodeSigned } from './passkey';
import { signProof } from './proof';
import { passIn, SHORT_LIFE } from './statements';
import { LockStop, type Stop } from './stop';
import { tabMessage } from './vouch';

// What a connection asks of Lock, in a pane and in a tab of its own.
export interface ConnectionLock {
  // Before a permit is asked for. Refuses by throwing, as check does.
  before?(): Promise<void>;
  // Before anything is sent to the machine: the key the control plane named for it, refused by
  // throwing unless it is the one to hold the machine to.
  check(named: HostKey): Promise<void>;
  // connection.answer's lock member, or undefined for none.
  answer(ask: ConnectionAsk): Promise<string | undefined>;
  // The machine refused with this code. Resolves when one more attempt is worth it; throws otherwise.
  refused(code: LockCode): Promise<void>;
  // Calls once, when what kept it from connecting has been put right. What it returns ends that.
  changed?(was: Stop, fn: () => void): () => void;
  // Calls each time this browser stops being unlocked for the machine. What it returns ends that.
  shut?(fn: () => void): () => void;
}

// The parts of a connection that the proof names. Resource and action are what the page asked for and
// never what a permit says. Fingerprints: SHA-256 of both certificates.
export interface ConnectionAsk {
  cid: string;
  permit: string;
  resource: string;
  action: 'terminal.attach' | 'app.open' | 'sessions.list';
  hostFingerprint: Uint8Array;
  browserFingerprint: Uint8Array;
}

// A tab has one terminal or app, and never a machine's list.
export type TabAction = Exclude<ConnectionAsk['action'], 'sessions.list'>;

// All a tab needs, none of which it may take from the control plane.
export interface Handover {
  cpOrigin: string;
  accountId: string;
  machineId: string;
  // The key to hold the machine to.
  machineKey: Uint8Array;
  keyVersion: number;
  resource: string;
  action: TabAction;
  // The tab's own, that this was made for.
  tabKey: Uint8Array;
  // What lets the tab in, and the key to seal its proof to. Both null: the machine was not locked, and
  // this says only which key is its.
  lockKey: Uint8Array | null;
  delegation: Uint8Array | null;
}

// What a browser that knows of Lock and has nothing to show sends, so that it is told why it is refused.
export const NOTHING = encodeBase64Url(Uint8Array.of(0));

export const actionFor = (resource: string): TabAction | null =>
  resource.startsWith('trm_') ? 'terminal.attach' : resource.startsWith('app_') ? 'app.open' : null;

// The key a tab makes for itself. Nothing exports its private half.
export async function newTabKey(): Promise<{ key: CryptoKey; pub: Uint8Array }> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return { key: kp.privateKey, pub: new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)) };
}

const TAG = 'lem-lock-handover-v1';
const NONE = new Uint8Array();

export const writeHandover = (h: Handover): Uint8Array =>
  concat(
    encodeDomain(TAG),
    ...[h.cpOrigin, h.accountId, h.machineId].map((s) => prefixed(text(s))),
    u32(h.keyVersion),
    prefixed(h.machineKey),
    prefixed(text(h.resource)),
    prefixed(text(h.action)),
    ...[h.tabKey, h.lockKey ?? NONE, h.delegation ?? NONE].map(prefixed),
  );

// The pass a delegation stands on, and the tab key it names.
function delegated(b: Uint8Array): { pass: Uint8Array; tabKey: Uint8Array } {
  const r = new Reader(b);
  r.tag(encodeDomain('lem-lock-delegated-v1'));
  const out = { pass: r.bytes(), tabKey: r.bytes() };
  r.bytes();
  r.done();
  return out;
}

// Made in a browser the person does not trust. One that cannot be read opens nothing, and counts as that.
export function isShort(h: Handover): boolean {
  if (h.delegation === null) return false;
  try {
    const { issuedAt, notAfter } = passIn(decodeSigned(delegated(h.delegation).pass).statement);
    return notAfter - issuedAt <= SHORT_LIFE;
  } catch {
    return true;
  }
}

// Null for anything but the exact bytes of one. It says what it was made for and proves nothing: that it
// is the answer to this tab's own asking, the tab has to know.
export function readHandover(b: Uint8Array): Handover | null {
  try {
    const r = new Reader(new Uint8Array(b));
    r.tag(encodeDomain(TAG));
    const [cpOrigin, accountId, machineId] = [r.text(), r.text(), r.text()];
    const keyVersion = r.u32();
    const machineKey = r.bytes();
    const resource = r.text();
    const action = r.text();
    const [tabKey, lockKey, delegation] = [r.bytes(), r.bytes(), r.bytes()];
    r.done();
    const act = actionFor(resource);
    const point = (p: Uint8Array) => p.length === 65 && p[0] === 4;
    if (act === null || action !== act || keyVersion < 1 || !point(tabKey)) return null;
    if (machineKey.length !== 32 || !isStrictPoint(machineKey)) return null;
    const at = { cpOrigin, accountId, machineId, machineKey, keyVersion, resource, action: act, tabKey };
    if (lockKey.length === 0 && delegation.length === 0) return { ...at, lockKey: null, delegation: null };
    if (!point(lockKey) || !same(delegated(delegation).tabKey, tabKey)) return null;
    return { ...at, lockKey, delegation };
  } catch {
    return null;
  }
}

// key: the private half of the handover's tabKey. Without a handover, one that was opened before there was
// a lock to know of, any machine key passes and the tab has nothing to show. A pin always holds.
export const tabLock = (h: Handover | null, key: CryptoKey | null): ConnectionLock => ({
  check: async (named) => {
    if (h === null) return;
    if (named.key_version !== h.keyVersion || !same(decodeBase64Url(named.pub), h.machineKey))
      throw new LockStop('identity');
  },
  answer: async (a) => {
    if (h === null || h.lockKey === null || h.delegation === null || key === null) return NOTHING;
    if (a.resource !== h.resource || a.action !== h.action) throw new LockStop('refused');
    const { pass } = delegated(h.delegation);
    const message = await tabMessage(h, pass, {
      connectionId: a.cid,
      permitHash: await permitHash(a.permit),
      hostFingerprint: a.hostFingerprint,
      browserFingerprint: a.browserFingerprint,
    });
    const plain = concat(Uint8Array.of(2), await signProof(key, message), h.delegation);
    return encodeBase64Url(await sealBox('lem-lock-shown-v1', h, h.lockKey, plain));
  },
  // It can ask no machine what is so, and the control plane chose the code. All it knows for itself is when
  // the pass it was let in by ends.
  refused: async () => {
    const pass = h?.delegation == null ? null : passIn(decodeSigned(delegated(h.delegation).pass).statement);
    throw new LockStop(pass !== null && Date.now() / 1000 >= pass.notAfter ? 'over' : 'refused');
  },
});
