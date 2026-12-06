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
 * POST /v1/operations, and hears the engine's results as signaling
 * operation.result for the document's key (the socket is opened first).
 *
 * The control plane relays a result to the sockets the session has open
 * when it arrives and keeps nothing; the engine drops a result it produces
 * while its own control session is down. So until the final result
 * arrives, the same bytes are sent again under the same key whenever a
 * signaling socket reopens and after `resendMs` without one (then twice
 * that, and no longer), never two requests within `minGapMs`: a
 * transport-level resend, which the CP signs with a fresh permit and the
 * engine answers from its operation log (ADR-0004 §3.4).
 *
 * A retry is not a resend: the listener-owner approval re-submits
 * app.create as a new document with a new key and listener_uid set to the
 * UID the engine reported (ADR-0004 §4.2).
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
  /** No final result this long after the last request or result: sent
   * again. Each later such wait is twice this (10, 20, 20… s): a longer
   * one would leave a final result lost after about 30 s unrecovered
   * before the 60 s deadline. */
  resendMs: number;
  /** Requests are at least this far apart: a resend due sooner is put off.
   * Each costs one of the user's operations a minute. */
  minGapMs: number;
}

export const OPERATION_TIMING: OperationTiming = { timeoutMs: 60_000, resendMs: 10_000, minGapMs: 1_000 };

const ONE_READ = { tries: 1, delayMs: 0 };

export interface OperationOptions {
  /** Aborted at sign-out: nothing is sent after it, so a document is never
   * sent under another sign-in's cookie. */
  signal?: AbortSignal;
  timing?: OperationTiming;
}

/** Runs one operation to its final result. */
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
    let opened = false; // the first socket is open: any later open is a reopen
    let sending = false; // a request is in flight
    let again = false; // a resend fell due while one was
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
        finish(() => reject(e)); // signed out
        return;
      }
      // A stop or delete whose resource has left the CP's view gets
      // not_found, but so does a machine gone, revoked or unreadable: it is
      // done only if the machine's list, read now, shows it.
      if (
        removes &&
        e.problem.code === 'not_found' &&
        (await awaitInventory(api, machineId, doc, undefined, ONE_READ))
      )
        finish(() => resolve({ ok: true }));
      // Anything else (the machine offline, a rate limit): the next
      // reopen or quiet period sends again.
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
 * finished operation: the engine sends its snapshot after the result
 * (debounced, about a second), so a list read at once is stale. A created
 * resource must be listed; a deleted app gone; a stopped terminal no
 * longer running; a renamed one listed with its new label (or gone). Resolves true once it does, false after `tries` reads
 * without it: the caller must then not present the list as current.
 *
 * A terminal still "starting" or "stopping" is not the result yet: the
 * engine writes that state ahead of tmux and the final one after it, and a
 * snapshot its debounce timer sends in between lists the row half-done.
 * The list the caller then shows would keep that state, as nothing reads
 * it again (the e2e createTerminal stall, PR #131's chromium lane).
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

/** app.create; listenerUid is set only when the owner approved another UID;
 * addr only when the owner picked a port app.discover listed (the address
 * it reported), else the engine chooses (ADR-0004 §3.3). */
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

/** terminal.rename or app.rename (ADR-0004 implementation notes, R): only
 * the label changes. */
export function resourceRename(ref: { kind: 'terminal' | 'app'; id: string }, label: string): OperationDoc {
  return ref.kind === 'terminal'
    ? { kind: 'terminal.rename', key: opKey(), target: { kind: 'terminal', id: ref.id }, args: { label } }
    : { kind: 'app.rename', key: opKey(), target: { kind: 'app', id: ref.id }, args: { label } };
}

/** The approval the owner is asked for when the port is served by another UID. */
export type ListenerApproval = { uid: number; user?: string } | 'none';

export function listenerApproval(error: OpError): ListenerApproval | null {
  return error.code === 'foreign_listener' && error.listener !== undefined ? error.listener : null;
}
