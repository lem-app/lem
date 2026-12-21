// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The CP keeps no result and the engine drops one produced while its control session is down,
// so the same sealed bytes are resent under the same key until the final result, each time with a
// new counter and a new proof; the engine answers a resend from its operation log. A retry after an
// approval is a new document with a new key.
//
// The control plane relays the request and its answer and can read or make neither: the document is
// sealed under the machine's secret, which this browser took from the machine when the two were
// linked, and an answer counts only when the pinned machine key signed it for this very request.

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { parseStrictJSON, validateType } from '@lem/runtime/lem-wire.js';
import type { MachinePin, OperationProof } from '@/device/device';
import { opKeys, openReply, requestHash, sealRequest, type OpBinding } from '@/device/operate';
import { opKey } from '@/lib/ids';
import { ProblemError, type Api } from './client';
import type { Signaling, OperationResult } from './signaling';
import type { OpError, OperationDoc, OperationReply, Target } from './types';
import { encodeOperation, SCHEMA } from './wire';

export type OperationOutcome =
  { ok: true; target?: Target; discovery?: unknown } | { ok: false; error: OpError };

// What an operation needs of this browser: the machine's pin and a proof by this browser's key.
export interface OperationDevice {
  pin(machineId: string): Promise<MachinePin | null>;
  proveOperation(b: OpBinding, requestHash: Uint8Array): Promise<OperationProof>;
}

export interface Operator {
  readonly device: OperationDevice | null;
  readonly cpOrigin: string;
}

// Fixed words: a person can act on each.
export const OPERATION_TEXT = {
  unlinked: 'Link this machine to this browser to manage it.',
  relink: 'Link this machine to this browser again to manage it from here.',
  outdated: 'This machine runs an older Lem Engine. Update Lem Engine on it, then try again.',
  page: 'This page is out of date. Reload it, then try again.',
  noAnswer: 'No answer from the machine.',
} as const;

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

interface Sealed {
  b: OpBinding;
  pub: Uint8Array;
  reply: CryptoKey;
  request: string;
  rqh: Uint8Array;
}

async function sealFor(
  device: OperationDevice,
  cpOrigin: string,
  machineId: string,
  doc: OperationDoc,
): Promise<Sealed> {
  const pin = await device.pin(machineId);
  if (pin === null) throw new Error(OPERATION_TEXT.unlinked);
  if (pin.km === undefined) throw new Error(OPERATION_TEXT.relink);
  const b: OpBinding = { cpOrigin, machineId, keyVersion: pin.key_version };
  const keys = await opKeys(decodeBase64Url(pin.km), b);
  const request = await sealRequest(keys.args, encodeOperation(doc));
  return {
    b,
    pub: decodeBase64Url(pin.pub),
    reply: keys.reply,
    request: encodeBase64Url(request),
    rqh: await requestHash(request),
  };
}

// The answer, or null for anything the machine did not sign for this request and this key.
async function openAnswer(s: Sealed, key: string, m: OperationResult): Promise<OperationReply | null> {
  let pt: Uint8Array | null;
  try {
    pt = await openReply(s.b, s.pub, s.reply, s.rqh, decodeBase64Url(m.sealed), decodeBase64Url(m.sig));
  } catch {
    return null;
  }
  if (pt === null) return null;
  try {
    const v = parseStrictJSON(new TextDecoder('utf-8', { fatal: true }).decode(pt), SCHEMA.max_depth);
    validateType(SCHEMA, 'op_reply', v);
    const r = v as OperationReply;
    // No key: refused before it was opened, which only this request's bytes can have been.
    return r.key === undefined || r.key === key ? r : null;
  } catch {
    return null;
  }
}

const REFUSED: OpError = {
  code: 'internal',
  message: 'The machine refused the operation.',
  retryable: false,
};

export async function runOperation(
  api: Api,
  signaling: Signaling,
  operator: Operator,
  machineId: string,
  doc: OperationDoc,
  onProgress?: (state: OperationReply['state']) => void,
  { signal, timing = OPERATION_TIMING }: OperationOptions = {},
): Promise<OperationOutcome> {
  const removes = doc.kind === 'terminal.stop' || doc.kind === 'app.delete';
  if (signal?.aborted) throw new Error('the operation was cancelled');
  const maybe = operator.device;
  if (maybe === null) throw new Error(OPERATION_TEXT.unlinked);
  const device: OperationDevice = maybe;
  return new Promise<OperationOutcome>((resolve, reject) => {
    // Set before anything is awaited: whatever holds the operation up, sealing it included, the
    // person hears of it by then.
    let done = false;
    let open = false;
    let sending = false;
    let again = false;
    let lastPost = 0;
    let quietMs = timing.resendMs;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let soon: ReturnType<typeof setTimeout> | undefined;
    const offs: (() => void)[] = [];
    let answers: Promise<void> = Promise.resolve();
    let sealed: Sealed | null = null;
    const deadline = setTimeout(
      () => finish(() => reject(new Error(OPERATION_TEXT.noAnswer))),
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
      const s = sealed;
      if (s === null) return;
      lastPost = Date.now();
      const proof = await device.proveOperation(s.b, s.rqh);
      if (done) return;
      const { key } = await api.createOperation({
        machine_id: machineId,
        key: doc.key,
        request: s.request,
        ...proof,
      });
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
      const code = e.problem.code;
      if (code === 'unauthenticated') {
        finish(() => reject(e));
        return;
      }
      if (code === 'engine_outdated' || code === 'page_outdated') {
        const text = code === 'engine_outdated' ? OPERATION_TEXT.outdated : OPERATION_TEXT.page;
        finish(() => reject(new Error(text)));
        return;
      }
      // not_found also means the machine is gone, revoked or unreadable: done only if the machine's
      // list, read now, shows it.
      if (removes && code === 'not_found' && (await awaitInventory(api, machineId, doc, undefined, ONE_READ)))
        finish(() => resolve({ ok: true }));
    }
    function resend(): void {
      if (done || !open) return;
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
    function begin(s: Sealed): void {
      sealed = s;
      offs.push(
        signaling.onOperation(doc.key, (m) => {
          if (m.machine_id !== machineId || done) return;
          // One at a time, in the order they came: opening takes a moment.
          answers = answers
            .then(() => openAnswer(s, doc.key, m))
            .then((r) => {
              if (r === null || done) return;
              onProgress?.(r.state);
              if (r.state === 'succeeded')
                finish(() =>
                  resolve({
                    ok: true,
                    ...(r.target === undefined ? {} : { target: r.target }),
                    ...(r.discovery === undefined ? {} : { discovery: r.discovery }),
                  }),
                );
              else if (r.state === 'failed') finish(() => resolve({ ok: false, error: r.error ?? REFUSED }));
              else if (!sending) wait();
            });
        }),
        signaling.onOpen(resend),
      );
      // Waits for an open socket: a result routed before one is open goes nowhere.
      sending = true;
      signaling
        .ready()
        .then(() => {
          open = true;
          return post();
        })
        .then(sent, (e: unknown) => {
          if (
            e instanceof ProblemError &&
            (e.problem.code === 'engine_outdated' || e.problem.code === 'page_outdated')
          ) {
            void refused(e);
            return;
          }
          finish(() => reject(e instanceof Error ? e : new Error(String(e))));
        });
    }
    sealFor(device, operator.cpOrigin, machineId, doc).then(
      (s) => {
        if (!done) begin(s);
      },
      (e: unknown) => finish(() => reject(e instanceof Error ? e : new Error(String(e)))),
    );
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

export function machineUpdate(machineId: string, version: string): OperationDoc {
  return {
    kind: 'machine.update',
    key: opKey(),
    target: { kind: 'machine', id: machineId },
    args: { version: version.replace(/^v/, '') },
  };
}

export function appDiscover(machineId: string): OperationDoc {
  return { kind: 'app.discover', key: opKey(), target: { kind: 'machine', id: machineId }, args: {} };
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
