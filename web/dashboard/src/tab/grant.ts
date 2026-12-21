// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The owner's tab proves with its own key, under the browser's delegation to it: the browser's key
// stays at the dashboard's origin, where this page cannot reach it.

import { bytesEqual, decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { entryHash, parseEntry } from '@/device/roster';
import { delegationBlob, jwkPoint, type TabGrant } from '@/device/delegation';
import {
  proofMessage,
  signP1363,
  type ConnectionDevice,
  type DeviceProof,
  type MachinePin,
  type ProofInput,
} from '@/device/device';
import type { TabJwk } from '@/api/types';

export class TabDevice implements ConnectionDevice {
  private readonly dg: string;

  constructor(
    private readonly key: CryptoKey,
    jwk: TabJwk,
    o: string,
    private readonly grant: TabGrant,
    // This page's own origin, as the dashboard named it when it signed.
    tOrigin: string,
  ) {
    this.dg = encodeBase64Url(delegationBlob(grant, jwkPoint(jwk), decodeBase64Url(o), tOrigin));
  }

  // The machine as the browser pinned it when it signed: this tab frames that machine's one
  // resource and no other.
  pin(): Promise<MachinePin | null> {
    return Promise.resolve({ pub: this.grant.machinePub, key_version: this.grant.keyVersion, hostname: '' });
  }

  async prove(p: ProofInput): Promise<DeviceProof> {
    const g = this.grant;
    const dp = await signP1363(this.key, await proofMessage(p, { dk: g.dk, seq: g.seq, head: g.head }));
    // The machine is behind the roster the browser signed under: the entries the grant holds after
    // the machine's head, which it takes only as the very next ones of its own. Matched by the
    // head entry's hash alone, since the two chains may begin at different checkpoints and an
    // entry's text may be spaced otherwise; a head the grant does not hold gets none.
    const at = await headIn(g.entries, p.chain?.at(-1));
    const behind = at >= 0 && at < g.entries.length - 1;
    return {
      dk: encodeBase64Url(g.dk),
      dp: encodeBase64Url(dp),
      rs: g.seq,
      rh: encodeBase64Url(g.head),
      dg: this.dg,
      ...(behind ? { rc: g.entries.slice(at + 1) } : {}),
    };
  }
}

// Where in entries the entry text last is, by its hash; -1 when it is not there or not an entry.
async function headIn(entries: readonly string[], last: string | undefined): Promise<number> {
  if (last === undefined) return -1;
  try {
    const want = await entryHash(parseEntry(last));
    for (let i = entries.length - 1; i >= 0; i--) {
      if (bytesEqual(await entryHash(parseEntry(entries[i] as string)), want)) return i;
    }
  } catch {
    return -1;
  }
  return -1;
}
