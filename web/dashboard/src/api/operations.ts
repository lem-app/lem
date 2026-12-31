// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The CP keeps no result and the engine drops one produced while its control session is down,
// so the request is sent again, the very same body, under the same key until the final result:
// one seal for the operation, and the engine answers a request it finished with the answer it
// gave, so the operation runs once. A retry after an approval is a new document with a new key.
//
// The relay sees neither the document nor its answer: the document is sealed under the machine's
// secret, which this page asked of the machine itself, and an answer counts only when the machine
// key signed it for this very request. Anything else, a refusal in the clear above all, is not an
// answer: the page keeps waiting, and what the control plane says ends it only as "nothing was
// sent", when this page sent nothing, or as "it may or may not have run", never as an outcome. The
// document carries the time after which the machine runs it no more, so a request the relay holds
// back does not run after the page stopped waiting for it.
//
// An engine too old to seal takes one operation, machine.update, in the clear, so that it can be
// updated from here at all.

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { parseStrictJSON, validateType } from '@lem/runtime/lem-wire.js';
import {
  opKeys,
  openReply,
  openSecret,
  requestHash,
  sealRequest,
  secretKeyPair,
  type OpBinding,
  type SecretBinding,
} from '@/machine/operate';
import { opKey } from '@/lib/ids';
import type { Lock } from '@/lock/keeper';
import { LockStop } from '@/lock/stop';
import { same } from '@/lock/codec';
import { ProblemError, type Api } from './client';
import type { Signaling, OperationResult, SecretResult } from './signaling';
import type {
  HostKey,
  LockCode,
  OpError,
  OperationCreateRequest,
  OperationDoc,
  OperationReply,
  Target,
} from './types';
import { encodeClearUpdate, encodeOperation, SCHEMA } from './wire';

export type OperationOutcome =
  { ok: true; target?: Target; discovery?: unknown; rev?: string } | { ok: false; error: OpError };

// Those the control plane lets run only soon after a sign-in.
const NEEDS_RECENT: readonly OperationDoc['kind'][] = ['terminals.restart', 'link.grant'];

// The machine's secret as the machine handed it to this page, and the machine key that signed it:
// a key nothing can export, kept in this page's memory only.
export interface HeldSecret {
  key: CryptoKey;
  epoch: number;
  pub: Uint8Array;
  keyVersion: number;
}

export class MachineSecrets {
  private readonly held = new Map<string, HeldSecret>();
  private readonly asked = new Map<string, Promise<HeldSecret>>();
  private readonly drops = new Map<string, number>();

  get(machineId: string): HeldSecret | null {
    return this.held.get(machineId) ?? null;
  }

  keep(machineId: string, s: HeldSecret): void {
    this.held.set(machineId, s);
  }

  // Whoever asked has the answer. It is kept only where none was dropped since they asked.
  async ask(machineId: string, asking: () => Promise<HeldSecret>): Promise<HeldSecret> {
    const drops = this.drops.get(machineId);
    const s = await asking();
    if (drops === this.drops.get(machineId)) this.keep(machineId, s);
    return s;
  }

  drop(machineId: string): void {
    this.drops.set(machineId, (this.drops.get(machineId) ?? 0) + 1);
    this.held.delete(machineId);
    this.asked.delete(machineId);
  }

  // One that the page is asking for already: whoever needs it too waits for the same answer.
  coming(machineId: string): Promise<HeldSecret> | null {
    return this.asked.get(machineId) ?? null;
  }

  expect(machineId: string, answer: Promise<HeldSecret>): void {
    this.asked.set(machineId, answer);
    const over = () => {
      if (this.asked.get(machineId) === answer) this.asked.delete(machineId);
    };
    answer.then(over, over);
  }
}

// What a person asked of a machine and waits for. It comes out of the same allowance as what the page
// asks for by itself, which stands back meanwhile.
export class Actions {
  private under = 0;
  private limited = 0;
  private idlers: (() => void)[] = [];
  private readonly listeners = new Set<() => void>();

  begin(): () => void {
    this.under++;
    return once(() => {
      if (--this.under > 0) return;
      for (const fn of this.idlers.splice(0)) fn();
    });
  }

  // Resolves once none is under way.
  async idle(): Promise<void> {
    while (this.under > 0) await new Promise<void>((r) => this.idlers.push(r));
  }

  // One of them waits for the allowance.
  hold(): () => void {
    this.limited++;
    this.tell();
    return once(() => {
      this.limited--;
      this.tell();
    });
  }

  waiting = (): boolean => this.limited > 0;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private tell(): void {
    for (const fn of this.listeners) fn();
  }
}

function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

export interface Operator {
  readonly secrets: MachineSecrets;
  readonly actions?: Actions;
  readonly cpOrigin: string;
  readonly lock?: Pick<Lock, 'machine' | 'operation' | 'secret' | 'heed'>;
}

// Fixed words: a person can act on each.
export const OPERATION_TEXT = {
  // Nothing was sent.
  outdated:
    'This machine runs an older Lem Engine. Nothing was changed: update Lem Engine on it, then try again.',
  signedOut: 'You are signed out. Nothing was changed: sign in, then try again.',
  notSent: 'No answer from the machine. Nothing was changed.',
  limited: 'Too many requests in the last minute. Nothing was changed: try again in a minute.',
  // Sent, and no answer the machine signed: it may have run.
  noAnswer: 'No answer from the machine. It may or may not have done this: check, then try again.',
  limitedSent:
    'Too many requests in the last minute. It may or may not have done this: check, then try again in a minute.',
  outdatedSent:
    'This machine runs an older Lem Engine. It may or may not have done this: check, then try again.',
  signedOutSent: 'You are signed out. It may or may not have done this: check, then try again.',
  clock: "This machine's clock and this browser's disagree. Set the right time on both, then try again.",
} as const;

export interface OperationTiming {
  timeoutMs: number;
  // Each later wait is twice this, capped (10, 20, 20 s): a longer one would leave a lost final
  // result unrecovered before the 60 s deadline. Also the longest one sending may take before
  // the next is tried.
  resendMs: number;
  // Each request costs one of the user's operations a minute.
  minGapMs: number;
}

export const OPERATION_TIMING: OperationTiming = { timeoutMs: 60_000, resendMs: 10_000, minGapMs: 1_000 };

// The machine runs a request no later than this past the page's deadline, by its own clock (and
// its allowance for clocks that differ a little): a request held back longer does not run.
export const NOT_AFTER_SLACK_MS = 120_000;

// The control plane counts all of a user's requests together, whichever browser and purpose they are
// for. What a person asked for waits its turn, trying again this often.
export const TURN_MS = 5_000;

export const isLimited = (e: unknown): boolean =>
  e instanceof ProblemError && e.problem.code === 'rate_limited';

// An operation that ended on the control plane's word: never an outcome. sent: whether the
// request had gone out, so that it may have run; code: what the control plane said.
export class OperationUnsettled extends Error {
  constructor(
    message: string,
    readonly sent: boolean,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'OperationUnsettled';
  }
}

function unsettled(e: ProblemError, sent: boolean): OperationUnsettled {
  const code = e.problem.code;
  const text =
    code === 'engine_outdated'
      ? sent
        ? OPERATION_TEXT.outdatedSent
        : OPERATION_TEXT.outdated
      : code === 'unauthenticated'
        ? sent
          ? OPERATION_TEXT.signedOutSent
          : OPERATION_TEXT.signedOut
        : code === 'rate_limited'
          ? sent
            ? OPERATION_TEXT.limitedSent
            : OPERATION_TEXT.limited
          : sent
            ? OPERATION_TEXT.noAnswer
            : OPERATION_TEXT.notSent;
  return new OperationUnsettled(text, sent, code);
}

export interface OperationOptions {
  // Nothing is sent after it aborts, so a document never goes under another sign-in's cookie.
  signal?: AbortSignal;
  timing?: OperationTiming;
  // Set: refused for the user's allowance, it is tried again this often until its deadline.
  turnMs?: number;
  // The page's clock and its timers; tests move them.
  now?: () => number;
  timers?: Timers;
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(t: unknown): void;
}

export const TIMERS: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout> | undefined),
};

// sealed null: the clear machine.update of an engine too old to seal.
interface Prepared {
  sealed: { b: OpBinding; pub: Uint8Array; reply: CryptoKey; rqh: Uint8Array } | null;
  body: OperationCreateRequest;
}

// The answer, or null for anything the machine did not sign for this request and this key.
async function openAnswer(p: Prepared, key: string, m: OperationResult): Promise<OperationReply | null> {
  if (p.sealed === null) {
    // An engine too old to seal answers in the clear, as it always did.
    if (m.sealed !== undefined || m.state === undefined) return null;
    return {
      key: m.key,
      state: m.state,
      ...(m.op_id === undefined ? {} : { op_id: m.op_id }),
      ...(m.target === undefined ? {} : { target: m.target }),
      ...(m.error === undefined ? {} : { error: m.error }),
    };
  }
  if (m.sealed === undefined || m.sig === undefined) return null;
  const s = p.sealed;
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
    // No key: refused once opened, which only this request's bytes can have been.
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

// Rejects after ms: a step that never ends must not hold the next sending back.
function within<T>(p: Promise<T>, ms: number, timers: Timers): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = timers.set(() => reject(new Error('no response')), ms);
    p.then(
      (v) => {
        timers.clear(t);
        resolve(v);
      },
      (e: unknown) => {
        timers.clear(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

interface Asking {
  api: Pick<Api, 'createSecret'>;
  signaling: Signaling;
  operator: Pick<Operator, 'cpOrigin' | 'lock'>;
  machineId: string;
  timing: Pick<OperationTiming, 'resendMs'>;
  turnMs?: number;
  // Told whether this asking now waits for the allowance.
  onLimit?: (limited: boolean) => void;
  timers: Timers;
  over: () => boolean;
  onEnd: (off: () => void) => void;
  // True when asking once more is worth it.
  heed: (code: LockCode) => Promise<boolean>;
  // What a sending that failed comes to. Without it the secret is asked for once, whatever happens.
  refused?: (e: unknown, first: boolean) => void;
}

// The machine's secret, from the machine: a new key pair per asking, sent again while no
// answer comes; an answer counts only for one of them, signed by the machine key the control
// plane named for that asking. Rejects with engine_outdated's refusal for an engine too old to
// seal.
function askMachine(a: Asking): Promise<HeldSecret> {
  const { api, signaling, machineId, timing, turnMs, onLimit, timers, over, onEnd, heed, refused } = a;
  const { cpOrigin, lock } = a.operator;
  return new Promise<HeldSecret>((resolve, reject) => {
    const key = opKey();
    const asked: { priv: CryptoKey; epk: Uint8Array; host: Promise<HostKey | null> }[] = [];
    let answers: Promise<void> = Promise.resolve();
    let timer: unknown;
    let got = false;
    onEnd(() => timers.clear(timer));
    onEnd(
      signaling.onSecret(key, (m: SecretResult) => {
        if (m.machine_id !== machineId || over() || got) return;
        if (m.lock !== undefined) {
          void heed(m.lock).then((again) => {
            if (!again || got) return;
            timers.clear(timer);
            void ask(false);
          });
          return;
        }
        answers = answers.then(async () => {
          for (const q of asked) {
            const host = await q.host;
            if (host === null || over() || got) continue;
            const pub = decodeBase64Url(host.pub);
            const sb: SecretBinding = { cpOrigin, machineId, keyVersion: host.key_version };
            const k = await openSecret(
              sb,
              pub,
              q.priv,
              q.epk,
              m.epoch,
              decodeBase64Url(m.sealed),
              decodeBase64Url(m.sig),
            ).catch(() => null);
            if (k === null || over() || got) continue;
            got = true;
            timers.clear(timer);
            resolve({ key: k, epoch: m.epoch, pub, keyVersion: host.key_version });
            return;
          }
        });
      }),
    );
    async function ask(first: boolean): Promise<void> {
      if (over() || got) return;
      if (refused !== undefined) timer = timers.set(() => void ask(false), timing.resendMs);
      try {
        const { priv, epk } = await secretKeyPair();
        const shown = await lock?.secret(machineId, epk);
        if (over() || got) return;
        const sent = within(
          api.createSecret({
            machine_id: machineId,
            key,
            epk: encodeBase64Url(epk),
            ...(shown === undefined ? {} : { lock: shown }),
          }),
          timing.resendMs,
          timers,
        ).then(async (r) => {
          // The key its answer is held to: under a lock this browser's own, whatever is named.
          await lock?.machine(machineId, r.host_key);
          return r;
        });
        // An asking the control plane did not take names no key: nothing answers for it.
        asked.push({ priv, epk, host: sent.then((r) => r.host_key).catch(() => null) });
        await sent;
        onLimit?.(false);
      } catch (e) {
        if (e instanceof LockStop) {
          timers.clear(timer);
          reject(e);
          return;
        }
        if (first && e instanceof ProblemError && e.problem.code === 'engine_outdated') {
          timers.clear(timer);
          reject(e);
          return;
        }
        if (turnMs !== undefined && isLimited(e)) {
          onLimit?.(true);
          timers.clear(timer);
          timer = timers.set(() => void ask(first), turnMs);
          return;
        }
        refused?.(e, first);
      }
    }
    void ask(refused !== undefined);
  });
}

// As long as a machine that is there takes to answer, and no more: names wait for nobody.
export const SECRET_TIMEOUT_MS = 15_000;

// The machine's secret for its names, with no operation under way. Asked once: any refusal, and no
// answer in time, rejects.
export async function machineSecret(
  api: Pick<Api, 'createSecret'>,
  signaling: Signaling,
  operator: Pick<Operator, 'cpOrigin' | 'lock'>,
  machineId: string,
  { signal, timers = TIMERS }: Pick<OperationOptions, 'signal' | 'timers'> = {},
): Promise<HeldSecret> {
  const { lock } = operator;
  const offs: (() => void)[] = [];
  let done = false;
  let heeded = false;
  try {
    return await new Promise<HeldSecret>((resolve, reject) => {
      const fail = (e: unknown) => reject(e instanceof Error ? e : new Error(String(e)));
      const deadline = timers.set(() => fail(new Error(OPERATION_TEXT.notSent)), SECRET_TIMEOUT_MS);
      offs.push(() => timers.clear(deadline));
      const abort = () => fail(new Error('the sign-in ended'));
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort);
      offs.push(() => signal?.removeEventListener('abort', abort));
      signaling
        .ready()
        .then(() => {
          if (done) throw new Error('ended');
          return askMachine({
            api,
            signaling,
            operator,
            machineId,
            timing: { resendMs: SECRET_TIMEOUT_MS },
            timers,
            over: () => done,
            onEnd: (off) => offs.push(off),
            heed: async (code) => {
              if (lock === undefined || heeded) return false;
              heeded = true;
              try {
                await lock.heed(machineId, code);
              } catch (e) {
                fail(e);
                return false;
              }
              return !done;
            },
            refused: fail,
          });
        })
        .then(resolve, fail);
    });
  } finally {
    done = true;
    for (const off of offs) off();
  }
}

export async function runOperation(
  api: Api,
  signaling: Signaling,
  operator: Operator,
  machineId: string,
  doc: OperationDoc,
  onProgress?: (state: OperationReply['state']) => void,
  { signal, timing = OPERATION_TIMING, turnMs, now = Date.now, timers = TIMERS }: OperationOptions = {},
): Promise<OperationOutcome> {
  if (signal?.aborted) throw new Error('the operation was cancelled');
  const { secrets, lock, actions } = operator;
  const start = now();
  return new Promise<OperationOutcome>((resolve, reject) => {
    // Set before anything is awaited: whatever holds the operation up, asking for the secret and
    // sealing included, the person hears of it by then.
    let done = false;
    let open = false;
    let sending = false;
    let again = false;
    // Whether the request went out at least once: then it may have run.
    let posted = false;
    let lastPost = 0;
    let quietMs = timing.resendMs;
    let quiet: unknown;
    let soon: unknown;
    const offs: (() => void)[] = [];
    let answers: Promise<void> = Promise.resolve();
    let prepared: Prepared | null = null;
    // The control plane said the engine is too old for a sealed machine.update: sent in the clear
    // next, as a first sending.
    let inClear = false;
    // Refused for the allowance: sent again in a while, as the first sending if it was that.
    let turn: { first: boolean } | null = null;
    // The last that was heard is that refusal.
    let limited: { over: () => void } | null = null;
    // This machine is known to be under a lock, by this browser's own store.
    let pinned = false;
    // It refused for Lock once, and was asked again.
    let heeded = false;
    // Sealed to a secret this page kept from before, and nothing the machine sealed has come back.
    let doubtful = false;
    const deadline = timers.set(() => {
      if (limited !== null)
        finish(() => reject(new Error(posted ? OPERATION_TEXT.limitedSent : OPERATION_TEXT.limited)));
      else if (posted) {
        // Perhaps a secret the machine replaced: the next operation asks the machine again.
        secrets.drop(machineId);
        finish(() => reject(new Error(OPERATION_TEXT.noAnswer)));
      } else finish(() => reject(new Error(OPERATION_TEXT.notSent)));
    }, timing.timeoutMs);
    function finish(settle: () => void): void {
      if (done) return;
      done = true;
      timers.clear(deadline);
      timers.clear(quiet);
      timers.clear(soon);
      for (const off of offs) off();
      settle();
    }
    offs.push(actions?.begin() ?? (() => {}));
    offs.push(() => onLimit(false));
    function onLimit(on: boolean): void {
      if (on === (limited !== null)) return;
      if (on) limited = { over: actions?.hold() ?? (() => {}) };
      else {
        limited?.over();
        limited = null;
      }
    }
    const fail = (e: unknown) => finish(() => reject(e instanceof Error ? e : new Error(String(e))));
    function wait(): void {
      timers.clear(quiet);
      if (done) return;
      quiet = timers.set(() => {
        quietMs = Math.min(quietMs * 2, 2 * timing.resendMs);
        resend();
        if (doubtful) {
          doubtful = false;
          freshen().catch(() => {});
        }
      }, quietMs);
    }
    // The same body every time.
    async function post(): Promise<void> {
      const p = prepared;
      if (p === null || done) return;
      lastPost = now();
      posted = true;
      const { key } = await within(api.createOperation(p.body), timing.resendMs, timers);
      onLimit(false);
      if (key !== doc.key) throw new Error('the control plane answered for another key');
    }
    function sent(): void {
      sending = false;
      if (inClear && prepared !== null && prepared.sealed !== null) {
        prepared = clearUpdate();
        again = false;
        resend(true);
      } else if (turn !== null) {
        const { first } = turn;
        turn = null;
        again = false;
        timers.clear(quiet);
        if (!done) quiet = timers.set(() => resend(first), turnMs ?? 0);
      } else if (again) {
        again = false;
        resend();
      } else wait();
    }
    // The control plane's refusal of a sending ends the operation when it is the first, or when
    // no later one could do better (signed out, an old engine); never as an outcome: as
    // "nothing was sent" while this page has sent no request, else as "it may or may not have
    // run", for the control plane could have relayed it anyway. Any other refusal of a later
    // sending, and a failure that is not the control plane's word (a network blip, no response),
    // is sent again.
    function refused(e: unknown, first: boolean): void {
      if (!(e instanceof ProblemError)) return;
      const code = e.problem.code;
      if (turnMs !== undefined && isLimited(e)) {
        turn = { first };
        onLimit(true);
        return;
      }
      if (
        first &&
        !pinned &&
        code === 'engine_outdated' &&
        doc.kind === 'machine.update' &&
        prepared?.sealed
      ) {
        inClear = true;
        posted = false;
        return;
      }
      if (first || code === 'unauthenticated' || code === 'engine_outdated')
        finish(() => reject(unsettled(e, posted)));
    }
    function resend(first = false): void {
      if (done || !open || prepared === null) return;
      if (sending) {
        again = true;
        return;
      }
      const early = lastPost + timing.minGapMs - now();
      if (!first && early > 0) {
        soon ??= timers.set(() => {
          soon = undefined;
          resend();
        }, early);
        return;
      }
      sending = true;
      post()
        .catch((e: unknown) => refused(e, first))
        .finally(sent);
    }
    // The machine did not take a request, as far as anybody can tell: its own report decides. True when
    // asking once more is worth it. Its silence proves nothing, and the wait goes on.
    async function heed(code: LockCode): Promise<boolean> {
      if (lock === undefined || heeded || done) return false;
      heeded = true;
      try {
        await lock.heed(machineId, code);
      } catch (e) {
        if (e instanceof LockStop && e.what === 'silent') heeded = false;
        else fail(e instanceof LockStop && posted ? new LockStop(e.what, true) : e);
        return false;
      }
      return !done;
    }
    if (signal) {
      const abort = () => finish(() => reject(new Error('the operation was cancelled')));
      signal.addEventListener('abort', abort);
      offs.push(() => signal.removeEventListener('abort', abort));
    }

    // once: beside an operation that is under way already, which goes on whatever becomes of it.
    const askSecret = (once = false): Promise<HeldSecret> =>
      askMachine({
        api,
        signaling,
        operator,
        machineId,
        timing,
        timers,
        over: () => done,
        onEnd: (off) => offs.push(off),
        heed,
        ...(once ? {} : { refused, turnMs, onLimit }),
      });

    function clearUpdate(): Prepared {
      if (doc.kind !== 'machine.update') throw new Error('only machine.update goes in the clear');
      return {
        sealed: null,
        body: { machine_id: machineId, key: doc.key, request: encodeBase64Url(encodeClearUpdate(doc)) },
      };
    }

    // The machine may have made a new secret that nobody told this page of. What it cannot open it cannot
    // answer, so it is asked, once. With another secret the same operation goes out again under its own
    // key, so that a machine which ran it after all runs it no second time.
    async function freshen(): Promise<void> {
      const was = prepared?.sealed;
      if (was === null || was === undefined) return;
      const s = await secrets.ask(machineId, () => askSecret(true));
      if (done || (s.epoch === was.b.epoch && s.keyVersion === was.b.keyVersion && same(s.pub, was.pub)))
        return;
      prepared = await prepare();
      doubtful = false;
      resend();
    }

    async function prepare(): Promise<Prepared> {
      const known = await lock?.machine(machineId, null);
      pinned = known !== null && known !== undefined;
      const fits = (s: HeldSecret | null) =>
        s !== null && known && !(s.keyVersion === known.keyVersion && same(s.pub, known.machineKey))
          ? null
          : s;
      let held = fits(secrets.get(machineId));
      const coming = held === null ? secrets.coming(machineId) : null;
      if (coming !== null) {
        held = fits(await within(coming, timing.resendMs, timers).catch(() => null));
        if (done) throw new Error('ended');
      }
      doubtful = held !== null;
      if (held === null) {
        try {
          held = await secrets.ask(machineId, askSecret);
        } catch (e) {
          // Only machine.update goes to an engine too old to seal, in the clear as it always did.
          if (!(e instanceof ProblemError)) throw e;
          // A machine under a lock has a newer one, and whoever says otherwise is not that machine.
          if (doc.kind !== 'machine.update' || pinned) throw unsettled(e, false);
          return clearUpdate();
        }
        if (done) throw new Error('ended');
      }
      const b: OpBinding = {
        cpOrigin: operator.cpOrigin,
        machineId,
        keyVersion: held.keyVersion,
        epoch: held.epoch,
      };
      const keys = await opKeys(held.key, b);
      const notAfter = start + timing.timeoutMs + NOT_AFTER_SLACK_MS;
      const request = await sealRequest(keys.args, encodeOperation(doc, notAfter));
      const rqh = await requestHash(request);
      const shown = await lock?.operation(machineId, { requestHash: rqh, key: doc.key, notAfter });
      return {
        sealed: { b, pub: held.pub, reply: keys.reply, rqh },
        body: {
          machine_id: machineId,
          key: doc.key,
          request: encodeBase64Url(request),
          ...(shown === undefined ? {} : { lock: shown }),
          ...(NEEDS_RECENT.includes(doc.kind) ? { recent: true as const } : {}),
        },
      };
    }

    function begin(p: Prepared): void {
      prepared = p;
      offs.push(
        signaling.onOperation(doc.key, (m) => {
          if (m.machine_id !== machineId || done) return;
          if (m.lock !== undefined) {
            // The same operation under its own key, so a machine that ran it after all runs it no second
            // time. Its secret may be a new one.
            void heed(m.lock).then(async (more) => {
              if (!more) return;
              secrets.drop(machineId);
              try {
                prepared = await prepare();
              } catch (e) {
                fail(e);
                return;
              }
              resend();
            });
            return;
          }
          // One at a time, in the order they came: opening takes a moment. Only an answer for the
          // request now being sent counts.
          answers = answers.then(async () => {
            const at = prepared;
            if (at === null) return;
            const r = await openAnswer(at, doc.key, m);
            if (r === null || done) return;
            doubtful = false;
            onProgress?.(r.state);
            if (r.state === 'succeeded')
              finish(() =>
                resolve({
                  ok: true,
                  ...(r.target === undefined ? {} : { target: r.target }),
                  ...(r.discovery === undefined ? {} : { discovery: r.discovery }),
                  ...(r.rev === undefined ? {} : { rev: r.rev }),
                }),
              );
            else if (r.state === 'failed') {
              const error = r.error ?? REFUSED;
              finish(() =>
                resolve({
                  ok: false,
                  error: error.code === 'expired' ? { ...error, message: OPERATION_TEXT.clock } : error,
                }),
              );
            } else if (!sending) wait();
          });
        }),
        signaling.onOpen(() => resend()),
      );
      resend(true);
    }

    // Waits for an open socket: a result routed before one is open goes nowhere.
    signaling
      .ready()
      .then(() => {
        open = true;
        return prepare();
      })
      .then((p) => {
        if (!done) begin(p);
      }, fail);
  });
}

const CREATES: readonly OperationDoc['kind'][] = ['terminal.create', 'app.create', 'service.create'];

// The engine sends its snapshot about a second after the result, so a list read at once is stale.
// A terminal still starting or stopping is a half-done snapshot, not the result.
export async function awaitInventory(
  api: Pick<Api, 'resources'>,
  machineId: string,
  doc: OperationDoc,
  target: Target | undefined,
  { tries = 20, delayMs = 250 } = {},
): Promise<boolean> {
  const id = CREATES.includes(doc.kind) ? target?.id : doc.target.id;
  if (id === undefined) return false;
  for (let i = 0; i < tries; i++) {
    try {
      const list = await api.resources(machineId);
      const r = [...list.resources, ...(list.services ?? [])].find((x) => x.ref.id === id);
      const settling = r !== undefined && 'state' in r && (r.state === 'starting' || r.state === 'stopping');
      const done =
        doc.kind === 'terminals.restart'
          ? list.terminals_lack === undefined
          : doc.kind === 'app.delete' || doc.kind === 'service.delete'
            ? r === undefined
            : doc.kind === 'terminal.stop'
              ? r === undefined || ('state' in r && r.state !== 'running' && !settling)
              : doc.kind === 'terminal.rename' || doc.kind === 'app.rename' || doc.kind === 'service.rename'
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

// cwd: where its shell starts, a whole path; the user's home without one.
export function terminalCreate(
  machineId: string,
  label: string,
  cols = 80,
  rows = 24,
  cwd?: string,
): OperationDoc {
  return {
    kind: 'terminal.create',
    key: opKey(),
    target: { kind: 'machine', id: machineId },
    args: { label, cols, rows, ...(cwd === undefined ? {} : { cwd }) },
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

export function serviceCreate(
  machineId: string,
  label: string,
  port: number,
  listenerUid?: number | 'none',
): OperationDoc {
  return {
    kind: 'service.create',
    key: opKey(),
    target: { kind: 'machine', id: machineId },
    args: { label, port, ...(listenerUid !== undefined && { listener_uid: listenerUid }) },
  };
}

export function serviceDelete(id: string): OperationDoc {
  return { kind: 'service.delete', key: opKey(), target: { kind: 'service', id }, args: {} };
}

export function serviceRename(id: string, label: string): OperationDoc {
  return { kind: 'service.rename', key: opKey(), target: { kind: 'service', id }, args: { label } };
}

export function machineUpdate(machineId: string, version: string): OperationDoc {
  return {
    kind: 'machine.update',
    key: opKey(),
    target: { kind: 'machine', id: machineId },
    args: { version: version.replace(/^v/, '') },
  };
}

export function terminalsRestart(machineId: string): OperationDoc {
  return { kind: 'terminals.restart', key: opKey(), target: { kind: 'machine', id: machineId }, args: {} };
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
