// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/** The device vectors and fakes the device and connection tests share. */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface Proof {
  id: string;
  cp_origin: string;
  cid: string;
  machine_id: string;
  key_version: number;
  permit: string;
  res: string;
  act: 'terminal.attach' | 'app.open';
  fp_h_hex: string;
  fp_b_hex: string;
  dk_hex: string;
  roster_seq: number;
  roster_head_hex: string;
  message_hex: string;
  pub_hex: string;
  sig_hex: string;
  ok: boolean;
}

export interface Key {
  pub_hex: string;
  dk_hex: string;
  fingerprint: string;
}

export const deviceVectors = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/device-v1-vectors.json'), 'utf8'),
) as {
  device: Key;
  other_device: Key;
  roster: { root_hex: string; entry_json: string; message_hex: string; sig_hex: string; hash_hex: string };
  proofs: Proof[];
  link: LinkVectors;
};

export const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
export const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

// A lock manager as navigator.locks is: one holder of a name at a time, in order.
export function fakeLocks() {
  const tails = new Map<string, Promise<unknown>>();
  const names: string[] = [];
  return {
    names,
    request: <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      names.push(name);
      const prev = tails.get(name) ?? Promise.resolve();
      const run = prev.then(fn, fn);
      tails.set(
        name,
        run.catch(() => {}),
      );
      return run;
    },
  } as unknown as Pick<LockManager, 'request'> & { names: string[] };
}

export interface LinkVectors {
  rid_hex: string;
  secret_hex: string;
  token: string;
  k_mac_hex: string;
  k_enc_hex: string;
  hostname: string;
  machine: {
    pub_hex: string;
    machine_id: string;
    key_version: number;
    keys_hex: string;
    nonce_hex: string;
    plaintext: string;
    sealed_hex: string;
    mac_hex: string;
  };
  browser: { name: string; nonce_hex: string; plaintext: string; sealed_hex: string; mac_hex: string };
  refused: {
    id: string;
    side: 'machine' | 'browser';
    keys_hex: string;
    sealed_hex: string;
    mac_hex: string;
  }[];
}

export function must<T>(v: T | undefined | null, what = 'a value'): T {
  if (v === undefined || v === null) throw new Error(`no ${what}`);
  return v;
}
