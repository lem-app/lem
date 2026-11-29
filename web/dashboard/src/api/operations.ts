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

/**
 * Operations (ADR-0004 §3.4, §9; ADR-0002 §8.2): the dashboard builds one
 * JSON document, sends its exact bytes base64url-encoded in
 * POST /v1/operations, and hears the agent's results as signaling
 * operation.result for the document's key (the socket is opened first).
 *
 * The control plane relays a result to the sockets the session has open
 * when it arrives and keeps nothing; the agent drops a result it produces
 * while its own control session is down. So until the final result
 * arrives, the same bytes are sent again under the same key whenever a
 * signaling socket reopens and after `resendMs` without one: a
 * transport-level resend, which the CP signs with a fresh permit and the
 * agent answers from its operation log (ADR-0004 §3.4).
 *
 * A retry is not a resend: the listener-owner approval re-submits
 * app.create as a new document with a new key and listener_uid set to the
 * UID the agent reported (ADR-0004 §4.2).
 */

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { opKey } from '@/lib/ids';
import { ProblemError, type Api } from './client';
import type { Signaling, OperationResult } from './signaling';
import type { OpError, OperationDoc, Target } from './types';
import { encodeOperation } from './wire';

export type OperationOutcome = { ok: true; target?: Target } | { ok: false; error: OpError };

export interface OperationTiming {
  /** No final result this long after the start: the operation is reported lost. */
  timeoutMs: number;
  /** No final result this long after the last request or result: sent again. */
  resendMs: number;
}

export const OPERATION_TIMING: OperationTiming = { timeoutMs: 60_000, resendMs: 10_000 };

/** Runs one operation to its final result. */
export async function runOperation(
  api: Api,
  signaling: Signaling,
  machineId: string,
  doc: OperationDoc,
  onProgress?: (state: OperationResult['state']) => void,
  timing: OperationTiming = OPERATION_TIMING,
): Promise<OperationOutcome> {
  const request = encodeBase64Url(encodeOperation(doc));
  const removes = doc.kind === 'terminal.stop' || doc.kind === 'app.delete';
  return new Promise<OperationOutcome>((resolve, reject) => {
    let done = false;
    let opened = false; // the first socket is open: any later open is a reopen
    let sending = false; // a request is in flight
    let again = false; // a resend fell due while one was
    let quiet: ReturnType<typeof setTimeout> | undefined;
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
      for (const off of offs) off();
      settle();
    }
    function wait(): void {
      clearTimeout(quiet);
      if (!done) quiet = setTimeout(resend, timing.resendMs);
    }
    async function post(): Promise<void> {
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
    function resend(): void {
      if (done || !opened) return;
      if (sending) {
        again = true;
        return;
      }
      sending = true;
      post()
        .catch((e: unknown) => {
          // The stop or delete took effect and the resource has left the
          // machine's inventory, so the CP signs no resend for it.
          if (removes && e instanceof ProblemError && e.problem.code === 'not_found')
            finish(() => resolve({ ok: true }));
          // Anything else (the machine offline, a rate limit, a network
          // blip): the next reopen or quiet period sends again.
        })
        .finally(sent);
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
    // The first request waits for an open socket: a result routed before
    // one is open goes nowhere. Its failure is the operation's.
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

/**
 * Waits until the machine's inventory, as the CP has it, reflects a
 * finished operation: the agent sends its snapshot after the result
 * (debounced, about a second), so a list read at once is stale. A created
 * resource must be listed; a deleted app gone; a stopped terminal no
 * longer running. Resolves true once it does, false after `tries` reads
 * without it: the caller must then not present the list as current.
 */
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
      const done =
        doc.kind === 'app.delete'
          ? r === undefined
          : doc.kind === 'terminal.stop'
            ? r === undefined || ('state' in r && r.state !== 'running')
            : r !== undefined;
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

/** app.create; listenerUid is set only when the owner approved another UID. */
export function appCreate(
  machineId: string,
  label: string,
  port: number,
  listenerUid?: number | 'none',
): OperationDoc {
  const args: { label: string; port: number; listener_uid?: number | 'none' } = { label, port };
  if (listenerUid !== undefined) args.listener_uid = listenerUid;
  return { kind: 'app.create', key: opKey(), target: { kind: 'machine', id: machineId }, args };
}

export function appDelete(appId: string): OperationDoc {
  return { kind: 'app.delete', key: opKey(), target: { kind: 'app', id: appId }, args: {} };
}

/** The approval the owner is asked for when the port is served by another UID. */
export type ListenerApproval = { uid: number; user?: string } | 'none';

export function listenerApproval(error: OpError): ListenerApproval | null {
  return error.code === 'foreign_listener' && error.listener !== undefined ? error.listener : null;
}
