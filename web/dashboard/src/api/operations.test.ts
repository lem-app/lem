// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { opKey } from '@/lib/ids';
import { cryptoRunning } from '@/test-crypto';
import { LockStop, type Stop } from '@/lock/stop';
import type { KnownMachine } from '@/lock/store';
import { requestHash } from '@/machine/operate';
import { FakeMachine } from '@/test-machine';
import { ProblemError, type Api } from './client';
import {
  Actions,
  appCreate,
  appDelete,
  awaitInventory,
  MachineSecrets,
  machineSecret,
  machineUpdate,
  listenerApproval,
  NOT_AFTER_SLACK_MS,
  OPERATION_TEXT,
  runOperation,
  terminalCreate,
  terminalStop,
  type HeldSecret,
  type OperationOptions,
  type Operator,
  type Timers,
} from './operations';
import type { OperationResult, SecretResult, Signaling } from './signaling';
import type {
  HostKey,
  OperationCreateRequest,
  OperationDoc,
  OperationReply,
  OpError,
  SecretCreateRequest,
} from './types';

type Answer =
  | OperationReply['state']
  | ((
      m: FakeMachine,
      req: OperationCreateRequest,
      doc: OperationDoc,
    ) => Promise<{ sealed: string; sig: string } | null>);

type SecretAnswer = (
  m: FakeMachine,
  req: SecretCreateRequest,
) => Promise<{ sealed: string; epoch: number; sig: string } | null>;

// The operation's own clock and timers, moved by hand: a timer fires only once nothing real is left
// to do (no WebCrypto running, nothing the fake control plane or machine has yet to deliver), so a
// resend comes when no answer is coming, never because a loaded runner was slow; and timings are
// exact. Held, it moves only when the test moves it.
// Each resend on that clock is real WebCrypto work: a slow runner makes a test slow, not wrong.
vi.setConfig({ testTimeout: 300_000 });
const clocks: Clock[] = [];
afterEach(() => {
  for (const c of clocks.splice(0)) c.stop();
});
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 5 });
const turn = () => new Promise((r) => setTimeout(r, 0));

class Clock {
  private t = Date.now();
  private due: { at: number; seq: number; fn: () => void }[] = [];
  private seq = 0;
  private held = false;
  private stopped = false;
  /** Deliveries the fake control plane or machine has yet to make. */
  work = 0;
  readonly now = () => this.t;
  readonly timers: Timers = {
    set: (fn, ms) => {
      const e = { at: this.t + Math.max(0, ms), seq: ++this.seq, fn };
      this.due.push(e);
      return e;
    },
    clear: (e) => {
      this.due = this.due.filter((d) => d !== e);
    },
  };
  constructor() {
    clocks.push(this);
    void this.drive();
  }
  private idle(): boolean {
    return this.work === 0 && cryptoRunning() === 0;
  }
  private next() {
    return this.due.reduce<(typeof this.due)[number] | undefined>(
      (a, d) => (a === undefined || d.at < a.at || (d.at === a.at && d.seq < a.seq) ? d : a),
      undefined,
    );
  }
  private fire(e: (typeof this.due)[number]): void {
    this.due = this.due.filter((d) => d !== e);
    this.t = Math.max(this.t, e.at);
    e.fn();
  }
  private async drive(): Promise<void> {
    while (!this.stopped) {
      await turn();
      if (this.held || !this.idle()) continue;
      const e = this.next();
      if (e !== undefined) this.fire(e);
    }
  }
  private async settled(): Promise<void> {
    for (let i = 0; i < 10_000 && !this.idle(); i++) await turn();
    if (!this.idle()) throw new Error('real work still running');
  }
  hold(): void {
    this.held = true;
  }
  release(): void {
    this.held = false;
  }
  /** Held: moves the clock ms on, firing what falls due in order, each once real work is done. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await this.settled();
      const e = this.next();
      if (e === undefined || e.at > end) break;
      this.fire(e);
    }
    this.t = end;
  }
  /** Until nothing real is left to do and no timer is left to fire: whatever was to happen has. */
  async quiet(): Promise<void> {
    await until(() => {
      expect(this.held, 'a held clock never gets quiet').toBe(false);
      expect(this.idle() && this.due.length === 0, 'quiet').toBe(true);
    });
  }
  stop(): void {
    this.stopped = true;
  }
}

/** results(doc, n): what the machine answers the n-th request (0-based); none is a result lost. */
async function harness(
  results: (doc: OperationDoc, n: number) => Answer[],
  error?: OpError,
  opts: {
    holdSocket?: boolean;
    refuse?: (n: number) => Error | null;
    /** null: the resource list read fails. */
    listed?: string[] | null;
    /** The machine key the control plane names for a secret asking. */
    hostKey?: (m: FakeMachine) => HostKey;
    /** What the machine answers the n-th secret request; by default the secret, as the engine does. */
    secret?: (n: number) => SecretAnswer[];
    refuseSecret?: (n: number) => Error | null;
    epoch?: number;
  } = {},
) {
  const clock = new Clock();
  let machine = await FakeMachine.make('m_1', undefined, opts.epoch);
  const secretsHeld = new MachineSecrets();
  const op: Operator = { secrets: secretsHeld, cpOrigin: machine.b.cpOrigin };
  const handlers = new Map<string, (m: OperationResult) => void>();
  const secretHandlers = new Map<string, (m: SecretResult) => void>();
  const opens = new Set<() => void>();
  const sent: (OperationDoc & { not_after: number })[] = [];
  const requests: string[] = [];
  const bodies: OperationCreateRequest[] = [];
  const secrets: SecretCreateRequest[] = [];
  const times: number[] = [];
  const reopen = () => {
    for (const fn of [...opens]) fn();
  };
  let release: () => void = () => {};
  const opened = new Promise<void>((res) => (release = res));
  // The first open is announced too: it must not count as a reopen.
  const open = () => {
    release();
    reopen();
  };
  if (!opts.holdSocket) open();
  const signaling: Signaling = {
    ready: () => opened,
    send: async () => {},
    onCid: () => () => {},
    onOperation: (key, fn) => {
      handlers.set(key, fn);
      return () => handlers.delete(key);
    },
    onLock: () => () => {},
    onSecret: (key, fn) => {
      secretHandlers.set(key, fn);
      return () => secretHandlers.delete(key);
    },
    onOpen: (fn) => {
      opens.add(fn);
      return () => opens.delete(fn);
    },
    onClose: () => () => {},
  };
  const deliver = (key: string, machineId: string, a: { sealed: string; sig: string }) =>
    handlers.get(key)?.({
      v: 1,
      id: '01JDX5Q0Z8K3M4N5P6R7S8T9AB',
      type: 'operation.result',
      machine_id: machineId,
      key,
      ...a,
    });
  const later = (fn: () => Promise<void>) => {
    clock.work++;
    setTimeout(() => void fn().finally(() => clock.work--), 0);
  };
  const api = {
    createSecret: async (req: SecretCreateRequest) => {
      const n = secrets.length;
      secrets.push(req);
      const refused = opts.refuseSecret?.(n) ?? null;
      if (refused !== null) throw refused;
      later(async () => {
        const list = opts.secret?.(n) ?? [(m: FakeMachine, r: SecretCreateRequest) => m.answerSecret(r)];
        for (const a of list) {
          const out = await a(machine, req);
          if (out !== null)
            secretHandlers.get(req.key)?.({
              v: 1,
              id: '01JDX5Q0Z8K3M4N5P6R7S8T9AC',
              type: 'secret.result',
              machine_id: req.machine_id,
              key: req.key,
              ...out,
            });
        }
      });
      return { key: req.key, host_key: opts.hostKey?.(machine) ?? machine.hostKey };
    },
    createOperation: async (req: OperationCreateRequest) => {
      const n = requests.length;
      requests.push(req.request);
      bodies.push(req);
      times.push(clock.now());
      const refused = opts.refuse?.(n) ?? null;
      if (refused !== null) throw refused;
      const doc = await machine.open(req.request).catch(() => null);
      // Sealed to another secret than it has: it cannot tell for whom, and nobody answers.
      if (doc === null) return { key: req.key };
      sent.push(doc);
      later(async () => {
        for (const a of results(doc, n)) {
          const out =
            typeof a === 'function'
              ? await a(machine, req, doc)
              : await machine.answer(req, {
                  key: doc.key,
                  state: a,
                  ...(a === 'failed' && error ? { error } : {}),
                });
          if (out !== null) deliver(req.key, req.machine_id, out);
        }
      });
      return { key: req.key };
    },
    resources: async (machineId: string) => {
      const ids = opts.listed ?? null;
      if (ids === null) throw notFound;
      return {
        machine_id: machineId,
        state_id: 'AAAAAAAAAAAAAAAAAAAAAA',
        seq: 0,
        resources: ids.map((id) => ({ ref: { kind: 'app', id }, label: 'x' })),
        unknown: [],
      };
    },
  } as unknown as Api & {
    createOperation: (r: OperationCreateRequest) => Promise<{ key: string }>;
    createSecret: (r: SecretCreateRequest) => Promise<{ key: string; host_key: HostKey }>;
  };
  /** The operation's options, on this harness's clock. */
  const on = (o: OperationOptions): OperationOptions => ({ ...o, now: clock.now, timers: clock.timers });
  return {
    clock,
    on,
    api,
    signaling,
    op,
    secretsHeld,
    machine,
    /** The machine makes a new secret, and tells nobody. */
    renew: () => void (machine = machine.renewed()),
    sent,
    requests,
    bodies,
    secrets,
    times,
    open,
    reopen,
    handlers,
    deliver,
  };
}

const problem = (
  status: number,
  code: 'not_found' | 'unavailable' | 'unauthenticated' | 'engine_outdated' | 'rate_limited',
) => new ProblemError({ type: 'about:blank', title: code, status, code });
const notFound = problem(404, 'not_found');
const offline = problem(503, 'unavailable');
const limited = problem(429, 'rate_limited');
const fast = { timing: { timeoutMs: 2_000, resendMs: 30, minGapMs: 0 } };
const short = { timing: { timeoutMs: 150, resendMs: 20, minGapMs: 0 } };
const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1';

describe('runOperation', () => {
  it('does not send the request until the signaling socket is open', async () => {
    // A result that arrives before the socket opens goes nowhere, and the page waits forever.
    const h = await harness(() => ['succeeded'], undefined, { holdSocket: true });
    const out = runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'shell'));
    await new Promise((res) => setTimeout(res, 20));
    expect(h.sent).toHaveLength(0);
    expect(h.secrets).toHaveLength(0);
    h.open();
    expect((await out).ok).toBe(true);
    expect(h.sent).toHaveLength(1);
  });

  it('uses a secret that it asked for before one was dropped, and does not keep it', async () => {
    const h = await harness(() => ['succeeded'], undefined, {
      secret: () => [
        async (m, r) => {
          h.secretsHeld.drop('m_1');
          return m.answerSecret(r);
        },
      ],
    });
    const out = runOperation(
      h.api,
      h.signaling,
      h.op,
      'm_1',
      terminalCreate('m_1', 'x'),
      undefined,
      h.on(fast),
    );
    expect((await out).ok).toBe(true);
    expect(h.secrets).toHaveLength(1);
    expect(h.secretsHeld.get('m_1')).toBeNull();
  });

  it('asks again where one was dropped while it asked for the secret in the place of another', async () => {
    const h = await harness(() => ['succeeded'], undefined, {
      secret: (n) => [
        async (m, r) => {
          if (n === 1) h.secretsHeld.drop('m_1');
          return m.answerSecret(r);
        },
      ],
    });
    const run = () =>
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast));
    expect((await run()).ok).toBe(true);
    h.renew();
    expect((await run()).ok).toBe(true);
    expect(h.secrets).toHaveLength(3);
  });

  it('fails at once, and leaves no timer, when signaling cannot open', async () => {
    const h = await harness(() => ['succeeded']);
    h.signaling.ready = () => Promise.reject(new Error('signaling unavailable'));
    await expect(
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'shell')),
    ).rejects.toThrow('signaling unavailable');
    expect(h.sent).toHaveLength(0);
  });

  it('sends the exact document, with the time past which the machine runs it no more, and waits for the final result', async () => {
    const h = await harness(() => ['queued', 'running', 'succeeded']);
    const seen: string[] = [];
    const t0 = Date.now();
    const out = await runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'shell'), (s) =>
      seen.push(s),
    );
    expect(out.ok).toBe(true);
    expect(seen).toEqual(['queued', 'running', 'succeeded']);
    expect(h.sent[0]).toMatchObject({ kind: 'terminal.create', target: { kind: 'machine', id: 'm_1' } });
    const end = h.sent[0]?.not_after ?? 0;
    expect(end).toBeGreaterThanOrEqual(t0 + 60_000 + NOT_AFTER_SLACK_MS);
    expect(end).toBeLessThanOrEqual(Date.now() + 60_000 + NOT_AFTER_SLACK_MS);
    expect(h.bodies[0]).not.toHaveProperty('recent');
  });

  it('asks for a recent sign-in to give a machine access', async () => {
    const h = await harness(() => ['succeeded']);
    await runOperation(h.api, h.signaling, h.op, 'm_1', {
      kind: 'link.grant',
      key: opKey(),
      target: { kind: 'service', id: 'svc_01JDX5Q0Z8K3M4N5P6R7S8T9V1' },
      args: {
        rev: 'A'.repeat(22),
        grant_id: 'mgr_01JDX5Q0Z8K3M4N5P6R7S8T9W1',
        grantee: { kind: 'network' },
        not_after: Date.now() + 1000,
        display: 'All machines',
      },
    });
    expect(h.bodies[0]?.recent).toBe(true);
  });

  it('the listener-owner approval: foreign_listener, then a new document with listener_uid and a new key', async () => {
    const h = await harness(
      (doc) => (doc.kind === 'app.create' && doc.args.listener_uid === 999 ? ['succeeded'] : ['failed']),
      {
        code: 'foreign_listener',
        message: 'Port 8080 is served by UID 999.',
        retryable: false,
        listener: { uid: 999, user: 'ollama' },
      },
    );
    const first = await runOperation(h.api, h.signaling, h.op, 'm_1', appCreate('m_1', 'llm', 8080));
    expect(first.ok).toBe(false);
    if (first.ok) return;
    const l = listenerApproval(first.error);
    expect(l).toEqual({ uid: 999, user: 'ollama' });
    if (l === null || l === 'none') return;
    const second = await runOperation(h.api, h.signaling, h.op, 'm_1', appCreate('m_1', 'llm', 8080, l.uid));
    expect(second.ok).toBe(true);
    expect(h.sent[1]?.key).not.toBe(h.sent[0]?.key);
    expect(h.sent[1]).toMatchObject({ args: { label: 'llm', port: 8080, listener_uid: 999 } });
  });

  it('a result for another machine is ignored', async () => {
    const h = await harness(() => ['succeeded']);
    const api = {
      createSecret: h.api.createSecret,
      createOperation: async (r: OperationCreateRequest) =>
        h.api.createOperation({ ...r, machine_id: 'm_other' }),
    } as unknown as Api;
    const p = runOperation(api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'));
    const raced = await Promise.race([
      p.then(() => 'done'),
      new Promise((r) => setTimeout(() => r('waiting'), 30)),
    ]);
    expect(raced).toBe('waiting');
  });

  it("the machine's clock disagrees: its signed expired answer says so in words a person can act on", async () => {
    const h = await harness(() => ['failed'], {
      code: 'expired',
      message: 'the request arrived after its end',
      retryable: false,
    });
    expect(
      await runOperation(h.api, h.signaling, h.op, 'm_1', terminalStop('trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW')),
    ).toEqual({
      ok: false,
      error: { code: 'expired', message: OPERATION_TEXT.clock, retryable: false },
    });
  });
});

// The CP keeps no result, so a lost one is recovered by sending the very same body again under the
// same key; the engine answers it from its log of answers.
describe('runOperation: a lost result', () => {
  it('a step that never ends (the secret): the person hears within the deadline, and nothing is sent', async () => {
    const h = await harness(() => ['succeeded']);
    const never = new Promise<never>(() => {});
    const api = { ...h.api, createSecret: () => never } as unknown as Api;
    const t0 = Date.now();
    await expect(
      runOperation(api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(short)),
    ).rejects.toThrow(OPERATION_TEXT.notSent);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(h.bodies).toHaveLength(0);
  });

  it('a sending that never ends: the same body goes again, and the answer is the outcome', async () => {
    const h = await harness((_doc, n) => (n === 0 ? [] : ['succeeded']));
    const first = h.api.createOperation.bind(h.api);
    h.api.createOperation = async (r) => {
      const n = h.requests.length;
      const out = first(r);
      return n === 0 ? new Promise<never>(() => {}) : out;
    };
    expect(
      (await runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast)))
        .ok,
    ).toBe(true);
    expect(h.bodies.length).toBeGreaterThanOrEqual(2);
    expect(h.bodies[1]).toEqual(h.bodies[0]);
  });

  it('the socket reopens before the final result: the same body goes again, and its answer is the outcome', async () => {
    const h = await harness((_doc, n) => (n === 0 ? ['running'] : ['succeeded']));
    const seen: string[] = [];
    const out = runOperation(
      h.api,
      h.signaling,
      h.op,
      'm_1',
      terminalCreate('m_1', 'shell'),
      (s) => seen.push(s),
      h.on(fast),
    );
    h.clock.hold();
    // Before the final result: the first answer is in, and the clock has not moved.
    await until(() => expect(seen).toEqual(['running']));
    expect(h.requests).toHaveLength(1);
    h.reopen();
    h.clock.release();
    expect((await out).ok).toBe(true);
    expect(h.requests).toHaveLength(2);
    expect(h.bodies[1], 'a resend is the same body: the same sealed bytes').toEqual(h.bodies[0]);
    expect(seen).toEqual(['running', 'succeeded']);
  });

  it('no final result for resendMs (the engine dropped it): the same body goes again, the wait doubling once', async () => {
    const h = await harness((_doc, n) => (n < 3 ? [] : ['succeeded']));
    expect(
      (await runOperation(h.api, h.signaling, h.op, 'm_1', appDelete(APP), undefined, h.on(fast))).ok,
    ).toBe(true);
    expect(h.bodies).toHaveLength(4);
    for (const b of h.bodies) expect(b).toEqual(h.bodies[0]);
    const [t0 = 0, t1 = 0, t2 = 0, t3 = 0] = h.times;
    // The times are on the operation's own clock, exact; the slack is kept from when they were not.
    const SLACK = 5;
    expect(t1 - t0).toBeGreaterThanOrEqual(30 - SLACK);
    expect(t2 - t1, 'the second wait doubles').toBeGreaterThanOrEqual(60 - SLACK);
    expect(t3 - t2, 'the third is capped at twice resendMs').toBeGreaterThanOrEqual(60 - SLACK);
    expect(t3 - t2, 'the third is capped at twice resendMs').toBeLessThan(110);
  });

  it('a reopen while the first request is in flight: sent again once it is answered', async () => {
    let answer: () => void = () => {};
    const gate = new Promise<void>((res) => (answer = res));
    const h = await harness((_doc, n) => (n === 0 ? [] : ['succeeded']));
    const first = h.api.createOperation.bind(h.api);
    let inFlight = false;
    h.api.createOperation = async (r) => {
      if (h.requests.length === 0) {
        inFlight = true;
        await gate;
      }
      return first(r);
    };
    h.clock.hold();
    const out = runOperation(
      h.api,
      h.signaling,
      h.op,
      'm_1',
      terminalCreate('m_1', 'shell'),
      undefined,
      h.on({ timing: { timeoutMs: 2_000, resendMs: 500, minGapMs: 0 } }),
    );
    await until(() => expect(inFlight).toBe(true));
    h.reopen();
    answer();
    h.clock.release();
    expect((await out).ok).toBe(true);
    expect(h.requests).toHaveLength(2);
  });

  it('a burst of reopens sends at most one request per minGapMs', async () => {
    const h = await harness(() => []);
    h.clock.hold();
    const out = runOperation(
      h.api,
      h.signaling,
      h.op,
      'm_1',
      terminalCreate('m_1', 'x'),
      undefined,
      h.on({ timing: { timeoutMs: 400, resendMs: 10_000, minGapMs: 100 } }),
    );
    const ended = expect(out).rejects.toThrow(OPERATION_TEXT.noAnswer);
    await until(() => expect(h.requests).toHaveLength(1));
    for (let i = 0; i < 20; i++) h.reopen();
    await h.clock.advance(99);
    expect(h.requests, 'the resend waits out the gap').toHaveLength(1);
    await h.clock.advance(1);
    await until(() => expect(h.requests, 'twenty reopens, one resend').toHaveLength(2));
    h.clock.release();
    await ended;
    expect(h.requests, 'twenty reopens, one resend').toHaveLength(2);
  });

  it("a resent stop or delete refused not_found is no outcome, even with the control plane's list showing it gone: it may or may not have run", async () => {
    for (const doc of [appDelete(APP), terminalCreate('m_1', 'x')]) {
      const h = await harness(() => [], undefined, { refuse: (n) => (n > 0 ? notFound : null), listed: [] });
      await expect(
        runOperation(h.api, h.signaling, h.op, 'm_1', doc, undefined, h.on(short)),
        doc.kind,
      ).rejects.toThrow(OPERATION_TEXT.noAnswer);
      expect(h.requests.length, 'sent again until the deadline').toBeGreaterThan(2);
    }
  });

  it('resends that fail are tried again until the deadline, and nothing runs after it', async () => {
    const h = await harness(() => [], undefined, { refuse: (n) => (n > 0 ? offline : null) });
    await expect(
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(short)),
    ).rejects.toThrow(OPERATION_TEXT.noAnswer);
    const n = h.requests.length;
    expect(n).toBeGreaterThan(2);
    h.reopen();
    await h.clock.quiet();
    expect(h.requests, 'no resend after the outcome').toHaveLength(n);
    expect(h.handlers.size, 'the result listener is gone').toBe(0);
  });

  it('no answer by the deadline: the outcome is unknown, and the secret is asked of the machine again next time', async () => {
    const h = await harness(() => []);
    await expect(
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(short)),
    ).rejects.toThrow(OPERATION_TEXT.noAnswer);
    expect(h.secretsHeld.get('m_1')).toBeNull();
    const g = await harness(() => ['succeeded']);
    await runOperation(g.api, g.signaling, g.op, 'm_1', terminalCreate('m_1', 'x'), undefined, g.on(fast));
    expect(g.secretsHeld.get('m_1'), 'an answered operation keeps it').not.toBeNull();
  });

  it('a resend answered unauthenticated (signed out) ends the operation, which may or may not have run: nothing more is sent', async () => {
    const h = await harness(() => [], undefined, {
      refuse: (n) => (n > 0 ? problem(401, 'unauthenticated') : null),
    });
    await expect(
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast)),
    ).rejects.toThrow(OPERATION_TEXT.signedOutSent);
    h.reopen();
    await h.clock.quiet();
    expect(h.requests).toHaveLength(2);
  });

  it('aborted (sign-out): it ends at once and nothing more is sent', async () => {
    const h = await harness(() => []);
    const ctl = new AbortController();
    h.clock.hold();
    const out = runOperation(
      h.api,
      h.signaling,
      h.op,
      'm_1',
      terminalCreate('m_1', 'x'),
      undefined,
      h.on({ ...fast, signal: ctl.signal }),
    );
    await until(() => expect(h.requests).toHaveLength(1));
    ctl.abort();
    await expect(out).rejects.toThrow('cancelled');
    h.reopen();
    h.clock.release();
    await h.clock.quiet();
    expect(h.requests).toHaveLength(1);
    expect(h.handlers.size).toBe(0);
    const g = await harness(() => ['succeeded']);
    await expect(
      runOperation(g.api, g.signaling, g.op, 'm_1', terminalCreate('m_1', 'x'), undefined, {
        signal: ctl.signal,
      }),
    ).rejects.toThrow('cancelled');
    expect(g.requests).toHaveLength(0);
  });

  it('one seal for the operation: every sending carries the same sealed bytes', async () => {
    const h = await harness((_doc, n) => (n < 2 ? [] : ['succeeded']));
    expect(
      (await runOperation(h.api, h.signaling, h.op, 'm_1', appDelete(APP), undefined, h.on(fast))).ok,
    ).toBe(true);
    expect(h.bodies).toHaveLength(3);
    expect(new Set(h.bodies.map((b) => JSON.stringify(b))).size).toBe(1);
  });

  it('the first request refused by the control plane is no outcome: it was sent, so it may or may not have run; no resend', async () => {
    const h = await harness(() => [], undefined, { refuse: () => offline });
    const out = runOperation(
      h.api,
      h.signaling,
      h.op,
      'm_1',
      terminalCreate('m_1', 'x'),
      undefined,
      h.on(fast),
    );
    await expect(out).rejects.toThrow(OPERATION_TEXT.noAnswer);
    await expect(out).rejects.toMatchObject({ sent: true, code: 'unavailable' });
    h.reopen();
    await h.clock.quiet();
    expect(h.requests).toHaveLength(1);
  });

  it('the first request failing without the control plane saying so (the network): sent again, never ended silently', async () => {
    const h = await harness(() => ['succeeded'], undefined, {
      refuse: (n) => (n === 0 ? new TypeError('Failed to fetch') : null),
    });
    expect(
      (await runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast)))
        .ok,
    ).toBe(true);
    expect(h.bodies).toHaveLength(2);
    expect(h.bodies[1]).toEqual(h.bodies[0]);
  });
});

// The machine's secret comes from the machine, sealed to a key this browser made for the asking;
// the control plane carries it and can neither read it nor give this browser another.
describe('runOperation: the secret', () => {
  it('asked of the machine before the first operation, once, and kept as a key nothing can export', async () => {
    const h = await harness(() => ['succeeded']);
    expect(h.secretsHeld.get('m_1')).toBeNull();
    for (let i = 0; i < 2; i++)
      expect(
        (
          await runOperation(
            h.api,
            h.signaling,
            h.op,
            'm_1',
            terminalCreate('m_1', 'x'),
            undefined,
            h.on(fast),
          )
        ).ok,
      ).toBe(true);
    expect(h.secrets, 'asked once').toHaveLength(1);
    const held = h.secretsHeld.get('m_1');
    expect(held?.epoch).toBe(1);
    expect(held?.key.extractable).toBe(false);
    if (held) await expect(crypto.subtle.exportKey('raw', held.key)).rejects.toThrow();
    const s = h.secrets[0];
    expect(Object.keys(s ?? {}).sort()).toEqual(['epk', 'key', 'machine_id']);
    expect(s?.epk).toHaveLength(87);
    for (const b of h.bodies) expect(Object.keys(b).sort()).toEqual(['key', 'machine_id', 'request']);
  });

  it('a later epoch is the one the operation is sealed under', async () => {
    const h = await harness(() => ['succeeded'], undefined, { epoch: 4 });
    expect(
      (await runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast)))
        .ok,
    ).toBe(true);
    expect(h.secretsHeld.get('m_1')?.epoch).toBe(4);
  });

  it('takes no answer the machine did not sign for this asking: forged, rolled back, for another key', async () => {
    const forger = await FakeMachine.make('m_1');
    const cases: [string, SecretAnswer][] = [
      ['another machine key', (m, r) => m.answerSecret(r, { by: forger })],
      [
        'the epoch rolled back',
        async (m, r) => {
          const a = await m.answerSecret(r);
          return { ...a, epoch: a.epoch - 1 };
        },
      ],
      ['an older epoch sealed under the signed one', (m, r) => m.answerSecret(r, { sealEpoch: 1 })],
      [
        'another key asked with',
        async (m, r) => {
          const other = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
            'deriveBits',
          ])) as CryptoKeyPair;
          const epk = new Uint8Array(await crypto.subtle.exportKey('raw', other.publicKey));
          return m.answerSecret({ ...r, epk: encodeBase64Url(epk) });
        },
      ],
      [
        'a bad signature',
        async (m, r) => {
          const a = await m.answerSecret(r);
          return { ...a, sig: a.sig.slice(0, 10) + (a.sig[10] === 'A' ? 'B' : 'A') + a.sig.slice(11) };
        },
      ],
    ];
    for (const [what, a] of cases) {
      const h = await harness(() => ['succeeded'], undefined, { secret: () => [a], epoch: 2 });
      await expect(
        runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(short)),
        what,
      ).rejects.toThrow(OPERATION_TEXT.notSent);
      expect(h.bodies, what).toHaveLength(0);
      expect(h.secretsHeld.get('m_1'), what).toBeNull();
      expect(h.secrets.length, `${what}: asked again while waiting`).toBeGreaterThan(1);
    }
  });

  it('an answer for an earlier asking still counts', async () => {
    const h = await harness(() => ['succeeded'], undefined, {
      secret: (n) => (n === 0 ? [] : [async (m) => m.answerSecret(must(h.secrets[0]))]),
    });
    expect(
      (await runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast)))
        .ok,
    ).toBe(true);
  });

  it('the control plane refuses the asking: nothing was sent, and the words say so and what to do', async () => {
    for (const [code, text] of [
      ['engine_outdated', OPERATION_TEXT.outdated],
      ['unauthenticated', OPERATION_TEXT.signedOut],
      ['unavailable', OPERATION_TEXT.notSent],
    ] as const) {
      const h = await harness(() => [], undefined, { refuseSecret: () => problem(409, code) });
      const out = runOperation(
        h.api,
        h.signaling,
        h.op,
        'm_1',
        terminalCreate('m_1', 'x'),
        undefined,
        h.on(fast),
      );
      await expect(out, code).rejects.toThrow(text);
      await expect(out).rejects.toMatchObject({ sent: false, code });
      expect(h.requests).toHaveLength(0);
    }
  });

  describe("refused for the user's allowance, which everything they do shares", () => {
    const turns = { ...fast, turnMs: 100 };
    const run = (h: Awaited<ReturnType<typeof harness>>, o: OperationOptions) =>
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(o));

    it('waits its turn, for the secret and for the operation, which stays the same one', async () => {
      const taken = (n: number) => (n < 3 ? limited : null);
      const h = await harness(() => ['succeeded'], undefined, { refuseSecret: taken, refuse: taken });
      expect(await run(h, turns)).toMatchObject({ ok: true });
      expect([h.secrets.length, h.requests.length, h.sent.length]).toEqual([4, 4, 1]);
      expect(new Set(h.requests).size).toBe(1);
      for (let i = 1; i < 4; i++) expect(must(h.times[i]) - must(h.times[i - 1])).toBe(100);
    });

    it('ends by its deadline, and at once on another refusal', async () => {
      const h = await harness(() => [], undefined, { refuseSecret: () => limited });
      await expect(run(h, turns)).rejects.toThrow(OPERATION_TEXT.limited);
      expect(h.secrets).toHaveLength(20);
      const last = await harness(() => [], undefined, { refuse: () => limited });
      await expect(run(last, turns)).rejects.toThrow(OPERATION_TEXT.limitedSent);
      const refuse = (n: number) => (n === 0 ? limited : notFound);
      for (const opts of [{ refuse }, { refuseSecret: refuse }]) {
        const other = await harness(() => [], undefined, opts);
        await expect(run(other, turns)).rejects.toMatchObject({ code: 'not_found' });
      }
    });

    it('is shown while it waits for that, and for nothing else', async () => {
      const actions = new Actions();
      const seen: boolean[] = [];
      actions.subscribe(() => seen.push(actions.waiting()));
      const h = await harness(() => ['succeeded'], undefined, {
        refuseSecret: (n) => (n < 2 ? limited : null),
        refuse: (n) => (n < 2 ? limited : null),
      });
      Object.assign(h.op, { actions });
      expect(await run(h, turns)).toMatchObject({ ok: true });
      expect(seen).toEqual([true, false, true, false]);
      const none = await harness(() => [], undefined, { refuse: () => limited });
      Object.assign(none.op, { actions });
      await expect(run(none, turns)).rejects.toThrow();
      expect(actions.waiting()).toBe(false);
      let idle = false;
      void actions.idle().then(() => (idle = true));
      await turn();
      expect(idle, 'none is under way').toBe(true);
    });

    it('is told at once to a caller that does not wait', async () => {
      for (const opts of [{ refuse: () => limited }, { refuseSecret: () => limited }]) {
        const h = await harness(() => [], undefined, opts);
        await expect(run(h, fast)).rejects.toMatchObject({ code: 'rate_limited' });
        expect(h.secrets).toHaveLength(1);
      }
    });
  });

  describe('while the page asks the same machine for its secret', () => {
    const start = async (answer: (h: Awaited<ReturnType<typeof harness>>) => Promise<HeldSecret>) => {
      const h = await harness(() => ['succeeded']);
      h.op.secrets.expect('m_1', answer(h));
      const out = await runOperation(
        h.api,
        h.signaling,
        h.op,
        'm_1',
        terminalCreate('m_1', 'x'),
        undefined,
        h.on(fast),
      );
      expect(out).toMatchObject({ ok: true });
      return h.secrets.length;
    };

    it('takes that answer, and asks nothing itself', async () => {
      expect(await start((h) => h.machine.held())).toBe(0);
    });

    it('holds back what the page would ask next, from its start to its end', async () => {
      const h = await harness(() => ['succeeded'], undefined, { holdSocket: true });
      h.clock.hold();
      const actions = new Actions();
      Object.assign(h.op, { actions });
      h.op.secrets.expect('m_1', h.machine.held());
      h.op.secrets.expect('m_2', new Promise(() => {}));
      const out = runOperation(
        h.api,
        h.signaling,
        h.op,
        'm_1',
        terminalCreate('m_1', 'x'),
        undefined,
        h.on(fast),
      );
      const ends: string[] = [];
      void actions.idle().then(() => ends.push('idle'));
      void out.then(() => ends.push('created'));
      await turn();
      expect(ends).toEqual([]);
      h.clock.release();
      h.open();
      expect(await out).toMatchObject({ ok: true });
      await turn();
      expect(ends.sort()).toEqual(['created', 'idle']);
    });

    it('does not take the answer of one from before the machine had another secret', async () => {
      const h = await harness(() => ['succeeded']);
      h.op.secrets.expect('m_1', h.machine.held());
      h.renew();
      h.op.secrets.drop('m_1');
      const out = runOperation(
        h.api,
        h.signaling,
        h.op,
        'm_1',
        terminalCreate('m_1', 'x'),
        undefined,
        h.on(fast),
      );
      expect(await out).toMatchObject({ ok: true });
      expect([h.secrets.length, h.requests.length]).toEqual([1, 1]);
    });

    it('asks itself when that comes to nothing, or to no end', async () => {
      expect(await start(() => Promise.reject(new Error('no answer')))).toBe(1);
      expect(await start(() => new Promise(() => {}))).toBe(1);
    });
  });

  it('signed by a key other than the one the control plane named for the asking: not taken', async () => {
    const other = await FakeMachine.make('m_1');
    const h = await harness(() => ['succeeded'], undefined, { hostKey: () => other.hostKey });
    await expect(
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(short)),
    ).rejects.toThrow(OPERATION_TEXT.notSent);
    expect(h.secretsHeld.get('m_1')).toBeNull();
    expect(h.bodies).toHaveLength(0);
  });

  describe('replaced on the machine, which nobody told this page of', () => {
    const run = (h: Awaited<ReturnType<typeof harness>>, o: OperationOptions = fast) =>
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(o));

    it('makes an operation slow, not a failure, and the same one goes out again under its own key', async () => {
      const h = await harness(() => ['succeeded']);
      await run(h);
      h.renew();
      const n = h.requests.length;
      expect(await run(h)).toMatchObject({ ok: true });
      expect(h.secrets).toHaveLength(2);
      expect(h.sent).toHaveLength(2);
      const keys = new Set(h.bodies.slice(n).map((b) => b.key));
      expect([...keys]).toEqual([h.sent[1]?.key]);
      expect(must(h.times.at(-1)) - must(h.times[n])).toBeLessThan(4 * fast.timing.resendMs);
      // And the next has the new one from the start.
      expect(await run(h)).toMatchObject({ ok: true });
      expect(h.secrets).toHaveLength(2);
    });

    it('is asked for once, and a machine that says nothing with the same secret gets the same bytes', async () => {
      const h = await harness((_, n) => (n === 0 ? ['succeeded'] : []));
      await run(h);
      await expect(run(h)).rejects.toThrow(OPERATION_TEXT.noAnswer);
      expect(h.secrets).toHaveLength(2);
      expect(h.requests.length).toBeGreaterThan(3);
      expect(new Set(h.requests.slice(1)).size).toBe(1);
    });

    it('is not asked for once the machine has opened the operation, nor by one that just got it', async () => {
      const h = await harness((_, n) => (n === 1 ? ['running'] : n === 0 || n > 3 ? ['succeeded'] : []));
      await run(h);
      expect(await run(h)).toMatchObject({ ok: true });
      expect(h.secrets).toHaveLength(1);
      const quiet = await harness(() => []);
      await expect(run(quiet)).rejects.toThrow(OPERATION_TEXT.noAnswer);
      expect(quiet.secrets).toHaveLength(1);
    });

    it('ends no operation where the control plane refuses to ask for it', async () => {
      const refuseSecret = (n: number) => (n === 1 ? problem(401, 'unauthenticated') : null);
      const h = await harness((_, n) => (n === 0 || n > 3 ? ['succeeded'] : []), undefined, { refuseSecret });
      await run(h);
      expect(await run(h)).toMatchObject({ ok: true });
      expect(h.secrets).toHaveLength(2);
    });
  });

  it('held in page memory only: a new page asks the machine again', async () => {
    const h = await harness(() => ['succeeded']);
    await runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast));
    expect(h.secretsHeld.get('m_1')).not.toBeNull();
    const fresh: Operator = { secrets: new MachineSecrets(), cpOrigin: h.op.cpOrigin };
    await runOperation(h.api, h.signaling, fresh, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast));
    expect(h.secrets).toHaveLength(2);
  });
});

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error('missing');
  return v;
}

describe('machineSecret', () => {
  const ask = (h: Awaited<ReturnType<typeof harness>>, signal?: AbortSignal) =>
    machineSecret(h.api, h.signaling, h.op, 'm_1', {
      timers: h.clock.timers,
      ...(signal === undefined ? {} : { signal }),
    });

  it('is the machine’s, with the epoch the machine signed', async () => {
    const h = await harness(() => [], undefined, { epoch: 7 });
    const s = await ask(h);
    expect(s).toMatchObject({ epoch: 7, keyVersion: 1 });
    expect(s.key.extractable).toBe(false);
    expect(h.secrets).toHaveLength(1);
    await h.clock.quiet();
  });

  it('takes no epoch from the control plane: another one named beside the signed answer is no answer', async () => {
    const h = await harness(() => [], undefined, {
      epoch: 7,
      secret: () => [async (m, r) => ({ ...(await m.answerSecret(r)), epoch: 6 })],
    });
    await expect(ask(h)).rejects.toThrow('No answer');
    expect(h.secrets, 'asked once').toHaveLength(1);
    await h.clock.quiet();
  });

  it('refused, it ends at once; ended by the sign-in, nothing is sent', async () => {
    const h = await harness(() => [], undefined, { refuseSecret: () => offline });
    await expect(ask(h)).rejects.toBe(offline);
    const gone = await harness(() => []);
    await expect(ask(gone, AbortSignal.abort())).rejects.toThrow('ended');
    expect(gone.secrets).toHaveLength(0);
    await gone.clock.quiet();
  });
});

describe('awaitInventory', () => {
  const list = (ids: string[]) => ({
    machine_id: 'm_1',
    state_id: 'AAAAAAAAAAAAAAAAAAAAAA',
    seq: 0,
    resources: ids.map((id) => ({ ref: { kind: 'terminal', id }, label: 'x', state: 'running' })),
    unknown: [],
  });
  const api = (views: string[][]) => {
    let n = 0;
    return {
      reads: () => n,
      resources: async () => list(views[Math.min(n++, views.length - 1)] ?? []) as never,
    };
  };
  const trm = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA';

  it('a created resource: waits past the stale lists until it is listed', async () => {
    const a = api([[], [], [trm]]);
    expect(
      await awaitInventory(
        a,
        'm_1',
        terminalCreate('m_1', 'x'),
        { kind: 'terminal', id: trm },
        { delayMs: 1 },
      ),
    ).toBe(true);
    expect(a.reads()).toBe(3);
  });

  // The engine writes "starting" before tmux and "running" after, and a snapshot can land in
  // between; likewise "stopping" before "stopped".
  it('a terminal listed mid-operation ("starting", "stopping"): waits for its final state', async () => {
    const views = (states: string[]) => {
      let n = 0;
      return {
        reads: () => n,
        resources: async () =>
          ({
            ...list([]),
            resources: [
              {
                ref: { kind: 'terminal', id: trm },
                label: 'x',
                state: states[Math.min(n++, states.length - 1)],
              },
            ],
          }) as never,
      };
    };
    const created = views(['starting', 'starting', 'running']);
    expect(
      await awaitInventory(
        created,
        'm_1',
        terminalCreate('m_1', 'x'),
        { kind: 'terminal', id: trm },
        { delayMs: 1 },
      ),
    ).toBe(true);
    expect(created.reads(), 'a "starting" row is not the created terminal yet').toBe(3);
    const stopped = views(['running', 'stopping', 'stopped']);
    expect(await awaitInventory(stopped, 'm_1', terminalStop(trm), undefined, { delayMs: 1 })).toBe(true);
    expect(stopped.reads(), 'a "stopping" row is not the stopped terminal yet').toBe(3);
  });

  it('a deleted app: waits until it is gone, and gives up after its tries', async () => {
    const app = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1';
    const gone = api([[app], []]);
    expect(await awaitInventory(gone, 'm_1', appDelete(app), undefined, { delayMs: 1 })).toBe(true);
    expect(gone.reads()).toBe(2);
    const stuck = api([[app]]);
    expect(
      await awaitInventory(stuck, 'm_1', appDelete(app), undefined, { tries: 3, delayMs: 1 }),
      'a list that never caught up is reported stale',
    ).toBe(false);
    expect(stuck.reads()).toBe(3);
  });
});

// The control plane relays every request and every answer: it reads none and makes none.
describe('runOperation: the relay', () => {
  it('sends sealed bytes of one size, never the document', async () => {
    const h = await harness(() => ['succeeded']);
    const long = {
      ...terminalCreate('m_1', 'x'),
      args: { label: 'secret-label', cols: 80, rows: 24, cwd: '/home/me/private/project' },
    } as OperationDoc;
    // Judged on what was sent, whatever the machine made of it.
    for (const doc of [long, appCreate('m_1', 'web', 5173), terminalStop('trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW')])
      await runOperation(h.api, h.signaling, h.op, 'm_1', doc, undefined, h.on(short)).catch(() => {});
    expect(h.bodies).toHaveLength(3);
    expect(new Set(h.bodies.map((b) => b.request.length))).toEqual(new Set([10960]));
    for (const b of [...h.bodies, ...h.secrets]) {
      const text =
        JSON.stringify(b) + ('request' in b ? new TextDecoder().decode(decodeBase64Url(b.request)) : '');
      // Each longer than what sealed bytes hold by chance.
      for (const word of [
        'secret-label',
        'private',
        '"port":5173',
        'terminal',
        'app.create',
        'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW',
        '"kind"',
        'not_after',
      ])
        expect(text, word).not.toContain(word);
    }
  });

  it('takes no answer the machine did not sign for this request', async () => {
    const forger = await FakeMachine.make('m_1');
    const forged = async (m: FakeMachine, req: OperationCreateRequest, doc: OperationDoc) =>
      m.answer(req, { key: doc.key, state: 'succeeded' }, { by: forger });
    const otherRequest = async (m: FakeMachine, req: OperationCreateRequest, doc: OperationDoc) => {
      const flipped =
        req.request.slice(0, 20) + (req.request[20] === 'A' ? 'B' : 'A') + req.request.slice(21);
      return m.answer({ ...req, request: flipped }, { key: doc.key, state: 'succeeded' });
    };
    const otherKey = async (m: FakeMachine, req: OperationCreateRequest) =>
      m.answer(req, { key: 'opkey-other', state: 'succeeded' });
    const resigned = async (m: FakeMachine, req: OperationCreateRequest, doc: OperationDoc) => {
      const a = await m.answer(req, {
        key: doc.key,
        state: 'failed',
        error: { code: 'internal', message: 'x', retryable: false },
      });
      const b = await m.answer(req, { key: doc.key, state: 'succeeded' });
      return { sealed: a.sealed, sig: b.sig }; // a failure turned success keeps no signature
    };
    // A failure whose words are not UTF-8: decoded leniently it would be a refusal with a
    // replacement character, and so an outcome.
    const badText = async (m: FakeMachine, req: OperationCreateRequest, doc: OperationDoc) =>
      m.answer(
        req,
        { state: 'failed' },
        {
          plain: new Uint8Array([
            ...new TextEncoder().encode(
              `{"key":"${doc.key}","state":"failed","error":{"code":"internal","message":"x`,
            ),
            0xff,
            ...new TextEncoder().encode('","retryable":false}}'),
          ]),
        },
      );
    for (const [what, a] of [
      ['forged', forged],
      ['another request', otherRequest],
      ['another key', otherKey],
      ['swapped signature', resigned],
      ['not UTF-8', badText],
    ] as const) {
      const h = await harness(() => [a]);
      await expect(
        runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(short)),
        what,
      ).rejects.toThrow(OPERATION_TEXT.noAnswer);
    }
  });

  it("a refusal the control plane makes up, signed by nobody, is not an answer: the page keeps sending the same body, and the machine's answer is the outcome", async () => {
    const clear = async (m: FakeMachine, req: OperationCreateRequest, doc: OperationDoc) => {
      const a = await m.answer(req, {
        key: doc.key,
        state: 'failed',
        error: { code: 'not_found', message: 'not found', retryable: false },
      });
      return { sealed: a.sealed, sig: '' };
    };
    const h = await harness((_doc, n) => (n < 2 ? [clear] : ['succeeded']));
    expect(
      (await runOperation(h.api, h.signaling, h.op, 'm_1', appDelete(APP), undefined, h.on(fast))).ok,
    ).toBe(true);
    expect(h.bodies).toHaveLength(3);
    expect(new Set(h.bodies.map((b) => JSON.stringify(b))).size).toBe(1);
  });

  it('a genuine failure is the outcome, a genuine success too: neither can be turned into the other', async () => {
    const h = await harness(() => ['failed'], { code: 'not_found', message: 'gone', retryable: false });
    expect(
      await runOperation(
        h.api,
        h.signaling,
        h.op,
        'm_1',
        terminalStop('trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW'),
        undefined,
        h.on(fast),
      ),
    ).toEqual({
      ok: false,
      error: { code: 'not_found', message: 'gone', retryable: false },
    });
  });

  it("an old engine, on the control plane's word once the request went: it may or may not have run, and the words say what to do", async () => {
    const h = await harness(() => [], undefined, { refuse: () => problem(409, 'engine_outdated') });
    await expect(
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast)),
    ).rejects.toThrow(OPERATION_TEXT.outdatedSent);
    expect(h.requests).toHaveLength(1);
  });
});

// An engine too old to seal takes machine.update in the clear, as it always did, so that it can be
// updated from here; every other operation only says it is too old.
describe('runOperation: an engine too old to seal', () => {
  const outdated = problem(409, 'engine_outdated');

  async function legacy(where: 'secret' | 'operation', answer: (key: string) => Partial<OperationResult>[]) {
    const h = await harness(() => [], undefined, where === 'secret' ? { refuseSecret: () => outdated } : {});
    const bodies: OperationCreateRequest[] = [];
    const sealedTried: OperationCreateRequest[] = [];
    const api = {
      ...h.api,
      createSecret: h.api.createSecret,
      createOperation: async (req: OperationCreateRequest) => {
        const clear = (() => {
          try {
            return JSON.parse(new TextDecoder().decode(decodeBase64Url(req.request))) as OperationDoc;
          } catch {
            return null;
          }
        })();
        if (clear === null) {
          sealedTried.push(req);
          throw outdated;
        }
        bodies.push(req);
        setTimeout(() => {
          for (const m of answer(req.key))
            h.handlers.get(req.key)?.({
              v: 1,
              id: '01JDX5Q0Z8K3M4N5P6R7S8T9AB',
              type: 'operation.result',
              machine_id: 'm_1',
              key: req.key,
              ...m,
            } as OperationResult);
        }, 0);
        return { key: req.key };
      },
    } as unknown as Api;
    return { h, api, bodies, sealedTried };
  }

  for (const where of ['secret', 'operation'] as const) {
    it(`machine.update, refused engine_outdated to the ${where}: sent in the clear, without not_after, and the clear answer is the outcome`, async () => {
      const { h, api, bodies, sealedTried } = await legacy(where, () => [
        { state: 'running' },
        { state: 'succeeded' },
      ]);
      const doc = machineUpdate('m_1', 'v0.3.0');
      const seen: string[] = [];
      const out = await runOperation(api, h.signaling, h.op, 'm_1', doc, (s) => seen.push(s), h.on(fast));
      expect(out.ok).toBe(true);
      expect(seen).toEqual(['running', 'succeeded']);
      expect(sealedTried).toHaveLength(where === 'secret' ? 0 : 1);
      const b = must(bodies[0]);
      expect(Object.keys(b).sort()).toEqual(['key', 'machine_id', 'request']);
      expect(JSON.parse(new TextDecoder().decode(decodeBase64Url(b.request)))).toEqual({
        key: doc.key,
        kind: 'machine.update',
        target: { kind: 'machine', id: 'm_1' },
        args: { version: '0.3.0' },
      });
    });
  }

  it('a sealed answer is not taken for a clear request', async () => {
    const { h, api } = await legacy('secret', () => [{ sealed: 'AAAA', sig: 'AAAA', state: 'succeeded' }]);
    await expect(
      runOperation(api, h.signaling, h.op, 'm_1', machineUpdate('m_1', '0.3.0'), undefined, h.on(short)),
    ).rejects.toThrow(OPERATION_TEXT.noAnswer);
  });

  it('any other operation: nothing is sent in the clear, and the words say to update the engine', async () => {
    for (const where of ['secret', 'operation'] as const) {
      const { h, api, bodies } = await legacy(where, () => [{ state: 'succeeded' }]);
      // Refused once the sealed request went, the words are those of any request the control plane
      // refused after sending.
      const text = where === 'secret' ? OPERATION_TEXT.outdated : OPERATION_TEXT.outdatedSent;
      await expect(
        runOperation(api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast)),
        where,
      ).rejects.toThrow(text);
      expect(bodies, where).toHaveLength(0);
    }
  });
});

// What stands behind an operation under Lock: the key this browser holds the machine to, and what it is
// shown. The test says what heed finds.
describe('runOperation under Lock', () => {
  const locked = async (
    results: Parameters<typeof harness>[0],
    opts: Parameters<typeof harness>[2] = {},
    heed: () => Promise<void> = async () => {},
  ) => {
    const h = await harness(results, undefined, opts);
    const codes: string[] = [];
    const proofs: { key: string; rqh: Uint8Array; notAfter: number }[] = [];
    const pinned: KnownMachine = {
      account: 'u_1',
      machineId: 'm_1',
      machineKey: decodeBase64Url(h.machine.hostKey.pub),
      keyVersion: h.machine.hostKey.key_version,
      lockKey: null,
      state: 'on',
      lockId: null,
      head: null,
      at: 0,
    };
    const op: Operator = {
      ...h.op,
      lock: {
        machine: async (_id, named) => {
          if (
            named !== null &&
            (named.pub !== h.machine.hostKey.pub || named.key_version !== pinned.keyVersion)
          )
            throw new LockStop('identity');
          return pinned;
        },
        operation: async (_id, a) => {
          proofs.push({ key: a.key, rqh: a.requestHash, notAfter: a.notAfter });
          return `proof-${proofs.length}`;
        },
        secret: async (_id, epk) => `for-${encodeBase64Url(epk)}`,
        heed: async (_id, code) => {
          codes.push(code);
          await heed();
        },
      },
    };
    const run = (doc: OperationDoc, o: OperationOptions = fast) =>
      runOperation(h.api, h.signaling, op, 'm_1', doc, undefined, h.on(o));
    /** The control plane passes on a refusal: a code, and nothing the machine signed. */
    const refuse = (key: string, lock: 'pass_required' | 'pass_ended') =>
      h.handlers.get(key)?.({
        v: 1,
        id: '01JDX5Q0Z8K3M4N5P6R7S8T9AB',
        type: 'operation.result',
        machine_id: 'm_1',
        key,
        lock,
      });
    return { h, op, run, codes, proofs, refuse };
  };
  const stopped = async (p: Promise<unknown>): Promise<Stop | null> => {
    const e: unknown = await p.then(
      () => null,
      (x: unknown) => x,
    );
    return e instanceof LockStop ? e.what : null;
  };

  it('shows the machine what goes with this very request, and with the asking for its secret', async () => {
    const { h, run, proofs } = await locked(() => ['succeeded']);
    expect((await run(terminalCreate('m_1', 'x'))).ok).toBe(true);
    const body = must(h.bodies[0]);
    const asked = must(h.secrets[0]);
    expect(asked.lock).toBe(`for-${asked.epk}`);
    expect(body.lock).toBe('proof-1');
    expect(proofs).toEqual([
      {
        key: body.key,
        rqh: await requestHash(decodeBase64Url(body.request)),
        notAfter: h.sent[0]?.not_after,
      },
    ]);
  });

  it('sends nothing more than before where there is nothing to show', async () => {
    const h = await harness(() => ['succeeded']);
    await runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, h.on(fast));
    expect(Object.keys(must(h.bodies[0])).sort()).toEqual(['key', 'machine_id', 'request']);
    expect(Object.keys(must(h.secrets[0])).sort()).toEqual(['epk', 'key', 'machine_id']);
  });

  it('takes no secret from a machine under another key than its own', async () => {
    const other = await FakeMachine.make('m_1');
    const { h, run } = await locked(() => ['succeeded'], {
      hostKey: () => other.hostKey,
      secret: () => [(_m, r) => other.answerSecret(r)],
    });
    expect(await stopped(run(terminalCreate('m_1', 'x')))).toBe('identity');
    expect(h.bodies).toEqual([]);
  });

  it('uses no secret that was held for the machine under another key', async () => {
    const { h, op, run } = await locked(() => ['succeeded']);
    const other = await FakeMachine.make('m_1');
    op.secrets.keep('m_1', await other.held());
    expect((await run(terminalCreate('m_1', 'x'))).ok).toBe(true);
    expect(h.secrets).toHaveLength(1);
    // Nothing went out sealed to it, for whoever holds it to read.
    expect(h.requests).toHaveLength(1);
  });

  it('sends no update in the clear because the control plane calls the machine too old', async () => {
    const outdated = new ProblemError({
      type: 'about:blank',
      title: 'Refused',
      status: 409,
      code: 'engine_outdated',
    });
    for (const opts of [{ refuseSecret: () => outdated }, { refuse: () => outdated }]) {
      const { h, run } = await locked(() => ['succeeded'], opts);
      await expect(run(machineUpdate('m_1', '0.3.0'), short)).rejects.toThrow();
      for (const b of h.bodies) expect(b.lock).toBeDefined();
      expect(h.sent.every((d) => 'not_after' in d)).toBe(true);
    }
  });

  it('a code alone settles nothing: the machine is asked, and the same operation goes once more', async () => {
    const { h, run, codes, proofs, refuse } = await locked((_doc, n) => (n === 0 ? [] : ['succeeded']));
    h.clock.hold();
    const doc = terminalCreate('m_1', 'x');
    const out = run(doc);
    await until(() => expect(h.bodies).toHaveLength(1));
    refuse(doc.key, 'pass_required');
    await until(() => expect(h.bodies).toHaveLength(2));
    h.clock.release();
    expect((await out).ok).toBe(true);
    expect(codes).toEqual(['pass_required']);
    expect(h.sent.map((d) => d.key)).toEqual([doc.key, doc.key]);
    // Its secret too is asked for anew: what turned the machine away may have changed it.
    expect(h.secrets).toHaveLength(2);
    expect(proofs).toHaveLength(2);
  });

  it('a code again and again asks once, and an answer that is signed still counts', async () => {
    const { h, run, codes, refuse } = await locked((_doc, n) => (n === 0 ? [] : ['succeeded']));
    h.clock.hold();
    const doc = terminalCreate('m_1', 'x');
    const out = run(doc);
    await until(() => expect(h.bodies).toHaveLength(1));
    for (let i = 0; i < 5; i++) refuse(doc.key, 'pass_ended');
    await until(() => expect(h.bodies).toHaveLength(2));
    h.clock.release();
    expect((await out).ok).toBe(true);
    expect(codes).toHaveLength(1);
  });

  it('ends with what the machine says it needs, and a silent machine ends nothing', async () => {
    for (const what of ['unlock', 'silent'] as const) {
      const { h, run, refuse } = await locked(
        () => [],
        {},
        () => Promise.reject(new LockStop(what)),
      );
      h.clock.hold();
      const doc = terminalCreate('m_1', 'x');
      const out = run(doc, short);
      const end = stopped(out);
      const words = out.then(
        () => '',
        (e: unknown) => (e instanceof Error ? e.message : ''),
      );
      await until(() => expect(h.bodies).toHaveLength(1));
      refuse(doc.key, 'pass_required');
      h.clock.release();
      expect(await end).toBe(what === 'unlock' ? 'unlock' : null);
      // Either way it had gone out, and nobody has signed that it was not done.
      expect(await words).toContain('It may or may not have done this');
    }
  });
});
