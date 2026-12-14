// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// The CP keeps no result and the engine drops one produced while its control session is down,
// so the same bytes are resent under the same key until the final result; the engine answers a
// resend from its operation log. A retry after an approval is a new document with a new key.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { opKey } from '@/lib/ids';
import { ProblemError, type Api } from './client';
import type { Signaling, OperationResult } from './signaling';
import type { OpError, OperationDoc, Target } from './types';
import { encodeOperation } from './wire';

export type OperationOutcome = { ok: true; target?: Target } | { ok: false; error: OpError };

export interface OperationTiming {
  timeoutMs: number;
  // Each later wait is twice this, capped (10, 20, 20 s): a longer one would leave a lost final
  // result unrecovered before the 60 s deadline.
  resendMs: number;
  // Each request costs one of the user's operations a minute.
  minGapMs: number;
}

export const OPERATION_TIMING: OperationTiming = { timeoutMs: 60_000, resendMs: 10_000, minGapMs: 1_000 };

const ONE_READ = { tries: 1, delayMs: 0 };

export interface OperationOptions {
  // Nothing is sent after it aborts, so a document never goes under another sign-in's cookie.
  signal?: AbortSignal;
  timing?: OperationTiming;
}

export async function runOperation(
  api: Api,
  signaling: Signaling,
  machineId: string,
  doc: OperationDoc,
  onProgress?: (state: OperationResult['state']) => void,
  { signal, timing = OPERATION_TIMING }: OperationOptions = {},
): Promise<OperationOutcome> {
  const request = encodeBase64Url(encodeOperation(doc));
  const removes = doc.kind === 'terminal.stop' || doc.kind === 'app.delete';
  if (signal?.aborted) throw new Error('the operation was cancelled');
  return new Promise<OperationOutcome>((resolve, reject) => {
    let done = false;
    let opened = false;
    let sending = false;
    let again = false;
    let lastPost = 0;
    let quietMs = timing.resendMs;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let soon: ReturnType<typeof setTimeout> | undefined;
    const offs: (() => void)[] = [];
    const deadline = setTimeout(
      () => finish(() => reject(new Error('no result from the machine'))),
      timing.timeoutMs,
    );
    function finish(settle: () => void): void {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(quiet);
      clearTimeout(soon);
      for (const off of offs) off();
      settle();
    }
    function wait(): void {
      clearTimeout(quiet);
      if (done) return;
      quiet = setTimeout(() => {
        quietMs = Math.min(quietMs * 2, 2 * timing.resendMs);
        resend();
      }, quietMs);
    }
    async function post(): Promise<void> {
      lastPost = Date.now();
      const { key } = await api.createOperation(machineId, request);
      if (key !== doc.key) throw new Error('the control plane answered for another key');
    }
    function sent(): void {
      sending = false;
      if (again) {
        again = false;
        resend();
      } else wait();
    }
    async function refused(e: unknown): Promise<void> {
      if (!(e instanceof ProblemError)) return; // a network blip: the next trigger sends again
      if (e.problem.code === 'unauthenticated') {
        finish(() => reject(e));
        return;
      }
      // not_found also means the machine is gone, revoked or unreadable: done only if the machine's
      // list, read now, shows it.
      if (
        removes &&
        e.problem.code === 'not_found' &&
        (await awaitInventory(api, machineId, doc, undefined, ONE_READ))
      )
        finish(() => resolve({ ok: true }));
    }
    function resend(): void {
      if (done || !opened) return;
      if (sending) {
        again = true;
        return;
      }
      const early = lastPost + timing.minGapMs - Date.now();
      if (early > 0) {
        soon ??= setTimeout(() => {
          soon = undefined;
          resend();
        }, early);
        return;
      }
      sending = true;
      post().catch(refused).finally(sent);
    }
    if (signal) {
      const abort = () => finish(() => reject(new Error('the operation was cancelled')));
      signal.addEventListener('abort', abort);
      offs.push(() => signal.removeEventListener('abort', abort));
    }
    offs.push(
      signaling.onOperation(doc.key, (m) => {
        if (m.machine_id !== machineId) return;
        onProgress?.(m.state);
        if (m.state === 'succeeded')
          finish(() => resolve(m.target ? { ok: true, target: m.target } : { ok: true }));
        else if (m.state === 'failed')
          finish(() =>
            resolve({
              ok: false,
              error: m.error ?? { code: 'internal', message: 'The operation failed.', retryable: false },
            }),
          );
        else if (!sending) wait();
      }),
      signaling.onOpen(resend),
    );
    // Waits for an open socket: a result routed before one is open goes nowhere.
    sending = true;
    signaling
      .ready()
      .then(() => {
        opened = true;
        return post();
      })
      .then(sent, (e: unknown) => finish(() => reject(e instanceof Error ? e : new Error(String(e)))));
  });
}

// The engine sends its snapshot about a second after the result, so a list read at once is stale.
// A terminal still starting or stopping is a half-done snapshot, not the result.
export async function awaitInventory(
  api: Pick<Api, 'resources'>,
  machineId: string,
  doc: OperationDoc,
  target: Target | undefined,
  { tries = 20, delayMs = 250 } = {},
): Promise<boolean> {
  const id = doc.kind === 'terminal.create' || doc.kind === 'app.create' ? target?.id : doc.target.id;
  if (id === undefined) return false;
  for (let i = 0; i < tries; i++) {
    try {
      const r = (await api.resources(machineId)).resources.find((x) => x.ref.id === id);
      const settling = r !== undefined && 'state' in r && (r.state === 'starting' || r.state === 'stopping');
      const done =
        doc.kind === 'app.delete'
          ? r === undefined
          : doc.kind === 'terminal.stop'
            ? r === undefined || ('state' in r && r.state !== 'running' && !settling)
            : doc.kind === 'terminal.rename' || doc.kind === 'app.rename'
              ? r === undefined || r.label === doc.args.label
              : r !== undefined && !settling;
      if (done) return true;
    } catch {
      // Not reported yet, or a blip: read again.
    }
    await new Promise((res) => setTimeout(res, delayMs));
  }
  return false;
}

export function terminalCreate(machineId: string, label: string, cols = 80, rows = 24): OperationDoc {
  return {
    kind: 'terminal.create',
    key: opKey(),
    target: { kind: 'machine', id: machineId },
    args: { label, cols, rows },
  };
}

export function terminalStop(terminalId: string): OperationDoc {
  return { kind: 'terminal.stop', key: opKey(), target: { kind: 'terminal', id: terminalId }, args: {} };
}

export function appCreate(
  machineId: string,
  label: string,
  port: number,
  listenerUid?: number | 'none',
  addr?: '127.0.0.1' | '::1',
): OperationDoc {
  const args: { label: string; port: number; addr?: '127.0.0.1' | '::1'; listener_uid?: number | 'none' } = {
    label,
    port,
  };
  if (addr !== undefined) args.addr = addr;
  if (listenerUid !== undefined) args.listener_uid = listenerUid;
  return { kind: 'app.create', key: opKey(), target: { kind: 'machine', id: machineId }, args };
}

export function appDelete(appId: string): OperationDoc {
  return { kind: 'app.delete', key: opKey(), target: { kind: 'app', id: appId }, args: {} };
}

export function resourceRename(ref: { kind: 'terminal' | 'app'; id: string }, label: string): OperationDoc {
  return ref.kind === 'terminal'
    ? { kind: 'terminal.rename', key: opKey(), target: { kind: 'terminal', id: ref.id }, args: { label } }
    : { kind: 'app.rename', key: opKey(), target: { kind: 'app', id: ref.id }, args: { label } };
}

export type ListenerApproval = { uid: number; user?: string } | 'none';

export function listenerApproval(error: OpError): ListenerApproval | null {
  return error.code === 'foreign_listener' && error.listener !== undefined ? error.listener : null;
}
