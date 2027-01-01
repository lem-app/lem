// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Reading a machine's lock, and handing it Changes: one request, relayed over the signaling socket
// as an operation is. It opens no connection to the machine.

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { parseStrictJSON, validateType } from '@lem/runtime/lem-wire.js';
import { ProblemError, type Api } from '@/api/client';
import { TIMERS, type Timers } from '@/api/operations';
import type { LockResult, Signaling } from '@/api/signaling';
import type { LockReport, LockTake, RosterPlace } from '@/api/types';
import { SCHEMA } from '@/api/wire';
import { opKey } from '@/lib/ids';
import { lockRequest, onceKey, openReport, sealBox } from './box';
import { LockStop } from './stop';

export const ASK_MS = 10_000;

export interface AskDeps {
  api: Pick<Api, 'createLock'>;
  signaling: Pick<Signaling, 'ready' | 'onLock'>;
  cpOrigin: string;
  timers?: Timers;
}

// The report and the key that signed it. That is the key the control plane named: whose it is, the
// caller has to find out.
export interface Answer {
  report: LockReport;
  machineKey: Uint8Array;
  keyVersion: number;
}

export interface Hand {
  // What the machine's last report said to seal to.
  lockKey: Uint8Array;
  keyVersion: number;
  take: LockTake;
}

export interface Held {
  // The last sequence number this browser holds, 0 for none.
  from: number;
  // Its list of the machines in the network.
  roster: RosterPlace;
}

// The control plane's word that the machine's engine is from before Lock, and could sign no answer.
export const OUTDATED = 'outdated';

// Null when no answer came that the named key signed for this request. Throws the 'busy' stop where the
// control plane took it for one too many: the machine was not asked.
export async function askLock(
  d: AskDeps,
  machineId: string,
  held: Held,
  hand?: Hand,
): Promise<Answer | typeof OUTDATED | null> {
  const timers = d.timers ?? TIMERS;
  const key = opKey();
  const once = await onceKey();
  let sealed: Uint8Array | undefined;
  if (hand !== undefined) {
    validateType(SCHEMA, 'lock_take', hand.take);
    const b = { cpOrigin: d.cpOrigin, machineId, keyVersion: hand.keyVersion };
    const doc = new TextEncoder().encode(JSON.stringify(hand.take));
    sealed = await sealBox('lem-lock-take-v1', b, hand.lockKey, doc);
  }
  const request = lockRequest(once.pub, held.from, sealed);
  let off = () => {};
  let over = false;
  let timer: unknown;
  try {
    const late = new Promise<null>((resolve) => {
      timer = timers.set(() => resolve(null), ASK_MS);
    });
    const answer = async (): Promise<Answer | null> => {
      await d.signaling.ready();
      if (over) return null;
      const results: LockResult[] = [];
      let wake = () => {};
      off = d.signaling.onLock(key, (m) => {
        if (m.machine_id !== machineId) return;
        results.push(m);
        wake();
      });
      const { host_key } = await d.api.createLock({
        machine_id: machineId,
        key,
        request: encodeBase64Url(request),
        names: true,
        machines: true,
        roster: held.roster,
      });
      const machineKey = decodeBase64Url(host_key.pub);
      const b = { cpOrigin: d.cpOrigin, machineId, keyVersion: host_key.key_version };
      while (!over) {
        for (let m = results.shift(); m !== undefined; m = results.shift()) {
          const report = read(
            await openReport(b, machineKey, once, request, decodeBase64Url(m.sealed), decodeBase64Url(m.sig)),
          );
          if (report !== null) return { report, machineKey, keyVersion: host_key.key_version };
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (results.length > 0) resolve();
        });
      }
      return null;
    };
    return await Promise.race([answer(), late]);
  } catch (e) {
    const code = e instanceof ProblemError ? e.problem.code : '';
    if (code === 'rate_limited') throw new LockStop('busy');
    return code === 'engine_outdated' ? OUTDATED : null;
  } finally {
    over = true;
    timers.clear(timer);
    off();
  }
}

function read(plain: Uint8Array | null): LockReport | null {
  if (plain === null) return null;
  try {
    const v = parseStrictJSON(new TextDecoder('utf-8', { fatal: true }).decode(plain), SCHEMA.max_depth);
    validateType(SCHEMA, 'lock_report', v);
    return v as LockReport;
  } catch {
    return null;
  }
}
