// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the passkeys of a lock are called, as this browser reads it, and the key it reads them with. A lock
// has one such key for its life. Its machines keep it and give it to a browser that unlocked.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { Chain } from './chain';
import { changeIn } from './changes';
import { concat, prefixed, same } from './codec';
import { namesKeyId, openLabel } from './label';
import { decodeSigned } from './passkey';
import { decodeFirst, type Passkey, type Trust } from './statements';

export interface NamesKeyStore {
  lockNamesKey(id: Uint8Array): Promise<Uint8Array | null>;
  keepLockNamesKey(id: Uint8Array, key: Uint8Array): Promise<void>;
  dropLockNamesKey(id: Uint8Array): Promise<void>;
}

type Of = Pick<Trust, 'lockId' | 'namesKeyId'>;
type Statement = Of & Pick<Trust, 'passkeys'>;

const NONE = new Uint8Array(0);
const keyOf = (p: Passkey) => encodeBase64Url(concat(prefixed(p.credentialId), prefixed(p.publicKey)));
const nameOf = (p: Passkey) => `${keyOf(p)} ${encodeBase64Url(p.sealedName ?? NONE)}`;

export class PasskeyNames {
  private lockId = NONE;
  private readonly keys = new Map<string, Uint8Array>();
  // Not in the store: only a machine has it.
  private readonly missing = new Set<string>();
  private readonly read = new Set<Uint8Array>();
  private readonly names = new Map<string, string>();
  private readonly firsts = new Map<string, string>();

  constructor(private readonly store: NamesKeyStore) {}

  key({ namesKeyId: id }: Of): Uint8Array | null {
    return id === undefined ? null : (this.keys.get(encodeBase64Url(id)) ?? null);
  }

  // Before a statement under it goes anywhere: until a machine has it this is the only copy.
  async keep(id: Uint8Array, key: Uint8Array): Promise<void> {
    await this.store.keepLockNamesKey(id, key);
    this.keys.set(encodeBase64Url(id), key);
  }

  // The statement it was made for is not in the lock, and never will be.
  async drop({ namesKeyId: id }: Of): Promise<void> {
    if (id === undefined) return;
    this.keys.delete(encodeBase64Url(id));
    await this.store.dropLockNamesKey(id);
  }

  // One that somebody gave. False: it is not this lock's.
  async take(t: Of, key: Uint8Array): Promise<boolean> {
    const id = t.namesKeyId;
    if (id === undefined || !same(await namesKeyId(t.lockId, key), id)) return false;
    this.keys.set(encodeBase64Url(id), key);
    // The next page asks a machine again.
    await this.store.keepLockNamesKey(id, key).catch(() => {});
    return true;
  }

  // Everything in the history that this browser has the key for, and what is still on its way.
  async open(chain: Chain, pending: Uint8Array | null): Promise<void> {
    if (!same(this.lockId, chain.state.lockId)) {
      this.lockId = chain.state.lockId;
      for (const kept of [this.read, this.names, this.firsts]) kept.clear();
    }
    await this.openIn(chain.first, () => decodeFirst(decodeSigned(chain.first).statement), true);
    for (const c of chain.changes) await this.openIn(c, () => changeIn(c), true);
    if (pending !== null) await this.openIn(pending, () => changeIn(pending), false);
  }

  private async openIn(signed: Uint8Array, decode: () => Statement, taken: boolean): Promise<void> {
    if (this.read.has(signed)) return;
    const t = decode();
    const key = await this.load(t);
    if (key === null && t.namesKeyId !== undefined) return;
    for (const p of key === null ? [] : t.passkeys) {
      const at = nameOf(p);
      const name = this.names.get(at) ?? (await openLabel(t.lockId, key ?? NONE, p));
      this.names.set(at, name);
      if (taken && name !== '' && !this.firsts.has(keyOf(p))) this.firsts.set(keyOf(p), name);
    }
    if (taken) this.read.add(signed);
  }

  private async load(t: Of): Promise<Uint8Array | null> {
    const held = this.key(t);
    if (held !== null || t.namesKeyId === undefined) return held;
    const at = encodeBase64Url(t.namesKeyId);
    if (this.missing.has(at)) return null;
    const kept = await this.store.lockNamesKey(t.namesKeyId);
    if (kept !== null && (await this.take(t, kept))) return kept;
    this.missing.add(at);
    return null;
  }

  // Empty for one that has no name, or none that opens here.
  name = (p: Passkey): string => this.names.get(nameOf(p)) ?? '';

  // What it was called first, where that is something else.
  was = (p: Passkey): string => {
    const first = this.firsts.get(keyOf(p)) ?? '';
    return first === this.name(p) ? '' : first;
  };
}
