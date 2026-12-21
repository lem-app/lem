// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { decodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import type { MachinePin } from '@/device/store';
import { FakeMachine, vectorDevice } from '@/test-device';
import { ProblemError, type Api } from './client';
import {
  appCreate,
  appDelete,
  awaitInventory,
  listenerApproval,
  OPERATION_TEXT,
  runOperation,
  terminalCreate,
  terminalStop,
  type OperationDevice,
  type Operator,
} from './operations';
import type { OperationResult, Signaling } from './signaling';
import type { OperationCreateRequest, OperationDoc, OperationReply, OpError } from './types';

type Answer =
  | OperationReply['state']
  | ((
      m: FakeMachine,
      req: OperationCreateRequest,
      doc: OperationDoc,
    ) => Promise<{ sealed: string; sig: string } | null>);

/** results(doc, n): what the machine answers the n-th request (0-based); none is a result lost. */
async function harness(
  results: (doc: OperationDoc, n: number) => Answer[],
  error?: OpError,
  opts: {
    holdSocket?: boolean;
    refuse?: (n: number) => Error | null;
    /** null: the resource list read fails. */
    listed?: string[] | null;
    pin?: (p: MachinePin) => MachinePin | null;
  } = {},
) {
  const machine = await FakeMachine.make('m_1');
  const { device } = await vectorDevice();
  const pin = opts.pin === undefined ? machine.pin : opts.pin(machine.pin);
  if (pin !== null) await device.setPin('m_1', pin);
  const op: Operator = { device, cpOrigin: machine.b.cpOrigin };
  const handlers = new Map<string, (m: OperationResult) => void>();
  const opens = new Set<() => void>();
  const sent: OperationDoc[] = [];
  const requests: string[] = [];
  const bodies: OperationCreateRequest[] = [];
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
  const api = {
    createOperation: async (req: OperationCreateRequest) => {
      const n = requests.length;
      requests.push(req.request);
      bodies.push(req);
      times.push(Date.now());
      const refused = opts.refuse?.(n) ?? null;
      if (refused !== null) throw refused;
      const doc = await machine.open(req.request);
      sent.push(doc);
      setTimeout(() => {
        void (async () => {
          for (const a of results(doc, n)) {
            const out =
              typeof a === 'function'
                ? await a(machine, req, doc)
                : await machine.answer(req.request, {
                    key: doc.key,
                    state: a,
                    ...(a === 'failed' && error ? { error } : {}),
                  });
            if (out !== null) deliver(req.key, req.machine_id, out);
          }
        })();
      }, 0);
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
  } as unknown as Api & { createOperation: (r: OperationCreateRequest) => Promise<{ key: string }> };
  return { api, signaling, op, machine, sent, requests, bodies, times, open, reopen, handlers, deliver };
}

const problem = (
  status: number,
  code: 'not_found' | 'unavailable' | 'unauthenticated' | 'engine_outdated' | 'page_outdated',
) => new ProblemError({ type: 'about:blank', title: code, status, code });
const notFound = problem(404, 'not_found');
const offline = problem(503, 'unavailable');
const fast = { timing: { timeoutMs: 2_000, resendMs: 30, minGapMs: 0 } };
const short = { timing: { timeoutMs: 150, resendMs: 20, minGapMs: 0 } };
const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1';
const tick = (ms = 0) => new Promise((res) => setTimeout(res, ms));

describe('runOperation', () => {
  it('does not send the request until the signaling socket is open', async () => {
    // A result that arrives before the socket opens goes nowhere, and the page waits forever.
    const h = await harness(() => ['succeeded'], undefined, { holdSocket: true });
    const out = runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'shell'));
    await new Promise((res) => setTimeout(res, 20));
    expect(h.sent).toHaveLength(0);
    h.open();
    expect((await out).ok).toBe(true);
    expect(h.sent).toHaveLength(1);
  });

  it('fails at once, and leaves no timer, when signaling cannot open', async () => {
    const h = await harness(() => ['succeeded']);
    h.signaling.ready = () => Promise.reject(new Error('signaling unavailable'));
    await expect(
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'shell')),
    ).rejects.toThrow('signaling unavailable');
    expect(h.sent).toHaveLength(0);
  });

  it('sends the exact document bytes and waits for the final result', async () => {
    const h = await harness(() => ['queued', 'running', 'succeeded']);
    const seen: string[] = [];
    const out = await runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'shell'), (s) =>
      seen.push(s),
    );
    expect(out.ok).toBe(true);
    expect(seen).toEqual(['queued', 'running', 'succeeded']);
    expect(h.sent[0]).toMatchObject({ kind: 'terminal.create', target: { kind: 'machine', id: 'm_1' } });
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
});

// The CP keeps no result, so a lost one is recovered by resending the same bytes under the
// same key; the engine answers from its operation log.
describe('runOperation: a lost result', () => {
  it('a seal or a proof that never ends: the person hears within the deadline, and nothing is sent', async () => {
    const h = await harness(() => ['succeeded']);
    const never = new Promise<never>(() => {});
    const d = h.op.device;
    if (d === null) throw new Error('no device');
    const stuck = (o: Partial<OperationDevice>): Operator => ({
      cpOrigin: h.op.cpOrigin,
      device: { pin: (id) => d.pin(id), proveOperation: (b, r) => d.proveOperation(b, r), ...o },
    });
    for (const op of [stuck({ pin: () => never }), stuck({ proveOperation: () => never })]) {
      const t0 = Date.now();
      await expect(
        runOperation(h.api, h.signaling, op, 'm_1', terminalCreate('m_1', 'x'), undefined, short),
      ).rejects.toThrow(OPERATION_TEXT.noAnswer);
      expect(Date.now() - t0).toBeLessThan(2_000);
    }
    expect(h.bodies).toHaveLength(0);
  });

  it('the socket reopens before the final result: the same bytes go again, and their answer is the outcome', async () => {
    const h = await harness((_doc, n) => (n === 0 ? ['running'] : ['succeeded']));
    const seen: string[] = [];
    const out = runOperation(
      h.api,
      h.signaling,
      h.op,
      'm_1',
      terminalCreate('m_1', 'shell'),
      (s) => seen.push(s),
      fast,
    );
    await tick(10);
    expect(h.requests).toHaveLength(1);
    h.reopen();
    expect((await out).ok).toBe(true);
    expect(h.requests).toHaveLength(2);
    expect(h.requests[1], 'a resend is the same bytes, so the same key and hash').toBe(h.requests[0]);
    expect(seen).toEqual(['running', 'succeeded']);
  });

  it('no final result for resendMs (the engine dropped it): the same bytes go again, the wait doubling once', async () => {
    const h = await harness((_doc, n) => (n < 3 ? [] : ['succeeded']));
    expect((await runOperation(h.api, h.signaling, h.op, 'm_1', appDelete(APP), undefined, fast)).ok).toBe(
      true,
    );
    expect(h.requests).toEqual([h.requests[0], h.requests[0], h.requests[0], h.requests[0]]);
    const [t0 = 0, t1 = 0, t2 = 0, t3 = 0] = h.times;
    // A real timer can fire a millisecond or two before Date.now() shows its full delay.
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
    h.api.createOperation = async (r) => {
      if (h.requests.length === 0) await gate;
      return first(r);
    };
    const out = runOperation(
      h.api,
      h.signaling,
      h.op,
      'm_1',
      terminalCreate('m_1', 'shell'),
      undefined,
      fast,
    );
    await tick(10);
    h.reopen();
    answer();
    expect((await out).ok).toBe(true);
    expect(h.requests).toHaveLength(2);
  });

  it('a burst of reopens sends at most one request per minGapMs', async () => {
    const h = await harness(() => []);
    const out = runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, {
      timing: { timeoutMs: 400, resendMs: 10_000, minGapMs: 100 },
    });
    await tick(10);
    for (let i = 0; i < 20; i++) h.reopen();
    await tick(50);
    expect(h.requests, 'the resend waits out the gap').toHaveLength(1);
    await tick(100);
    expect(h.requests, 'twenty reopens, one resend').toHaveLength(2);
    await expect(out).rejects.toThrow(OPERATION_TEXT.noAnswer);
  });

  it('a resent stop or delete refused not_found is done only if the machine list shows it gone', async () => {
    const gone = await harness(() => [], undefined, { refuse: (n) => (n > 0 ? notFound : null), listed: [] });
    expect(
      await runOperation(gone.api, gone.signaling, gone.op, 'm_1', appDelete(APP), undefined, fast),
    ).toEqual({
      ok: true,
    });
    // Still listed (the 404 was for something else), or the list unreadable: not success.
    for (const listed of [[APP], null]) {
      const h = await harness(() => [], undefined, { refuse: (n) => (n > 0 ? notFound : null), listed });
      await expect(
        runOperation(h.api, h.signaling, h.op, 'm_1', appDelete(APP), undefined, short),
        `listed ${JSON.stringify(listed)}`,
      ).rejects.toThrow(OPERATION_TEXT.noAnswer);
    }
    // A create is not answered by its target's absence.
    const c = await harness(() => [], undefined, { refuse: (n) => (n > 0 ? notFound : null), listed: [] });
    await expect(
      runOperation(c.api, c.signaling, c.op, 'm_1', terminalCreate('m_1', 'x'), undefined, short),
    ).rejects.toThrow(OPERATION_TEXT.noAnswer);
  });

  it('resends that fail are tried again until the deadline, and nothing runs after it', async () => {
    const h = await harness(() => [], undefined, { refuse: (n) => (n > 0 ? offline : null) });
    await expect(
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, short),
    ).rejects.toThrow(OPERATION_TEXT.noAnswer);
    const n = h.requests.length;
    expect(n).toBeGreaterThan(2);
    h.reopen();
    await tick(60);
    expect(h.requests, 'no resend after the outcome').toHaveLength(n);
    expect(h.handlers.size, 'the result listener is gone').toBe(0);
  });

  it('a resend answered unauthenticated (signed out) ends the operation: nothing more is sent', async () => {
    const h = await harness(() => [], undefined, {
      refuse: (n) => (n > 0 ? problem(401, 'unauthenticated') : null),
    });
    await expect(
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, fast),
    ).rejects.toThrow('unauthenticated');
    h.reopen();
    await tick(100);
    expect(h.requests).toHaveLength(2);
  });

  it('aborted (sign-out): it ends at once and nothing more is sent', async () => {
    const h = await harness(() => []);
    const ctl = new AbortController();
    const out = runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, {
      ...fast,
      signal: ctl.signal,
    });
    await tick(10);
    ctl.abort();
    await expect(out).rejects.toThrow('cancelled');
    h.reopen();
    await tick(100);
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

  it('every resend carries a new counter and a new proof over the same sealed bytes', async () => {
    const h = await harness((_doc, n) => (n < 2 ? [] : ['succeeded']));
    expect((await runOperation(h.api, h.signaling, h.op, 'm_1', appDelete(APP), undefined, fast)).ok).toBe(
      true,
    );
    const ctrs = h.bodies.map((b) => b.ctr);
    expect(ctrs).toHaveLength(3);
    expect(
      [...ctrs].sort((a, b) => a - b),
      'each one higher',
    ).toEqual(ctrs);
    expect(new Set(ctrs).size).toBe(3);
    expect(new Set(h.bodies.map((b) => b.dp)).size).toBe(3);
    expect(new Set(h.bodies.map((b) => b.request)).size).toBe(1);
  });

  it('the first request failing is the outcome: no resend', async () => {
    const h = await harness(() => [], undefined, { refuse: () => offline });
    await expect(
      runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, fast),
    ).rejects.toThrow('unavailable');
    h.reopen();
    await tick(60);
    expect(h.requests).toHaveLength(1);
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
      await runOperation(h.api, h.signaling, h.op, 'm_1', doc, undefined, short).catch(() => {});
    expect(h.bodies).toHaveLength(3);
    expect(new Set(h.bodies.map((b) => b.request.length))).toEqual(new Set([10960]));
    for (const b of h.bodies) {
      const text = JSON.stringify(b) + new TextDecoder().decode(decodeBase64Url(b.request));
      for (const word of ['secret-label', 'private', '5173', 'terminal', 'app.create', 'trm_', '"kind"'])
        expect(text, word).not.toContain(word);
    }
  });

  it('takes no answer the pinned machine did not sign for this request: the control plane forging one, or another machine', async () => {
    const forged = async (m: FakeMachine, req: OperationCreateRequest, doc: OperationDoc) =>
      m.answer(req.request, { key: doc.key, state: 'succeeded' }, await FakeMachine.make('m_1'));
    const otherRequest = async (m: FakeMachine, req: OperationCreateRequest, doc: OperationDoc) => {
      const flipped =
        req.request.slice(0, 20) + (req.request[20] === 'A' ? 'B' : 'A') + req.request.slice(21);
      return m.answer(flipped, { key: doc.key, state: 'succeeded' });
    };
    const otherKey = async (m: FakeMachine, req: OperationCreateRequest) =>
      m.answer(req.request, { key: 'opkey-other', state: 'succeeded' });
    const resigned = async (m: FakeMachine, req: OperationCreateRequest, doc: OperationDoc) => {
      const a = await m.answer(req.request, {
        key: doc.key,
        state: 'failed',
        error: { code: 'internal', message: 'x', retryable: false },
      });
      const b = await m.answer(req.request, { key: doc.key, state: 'succeeded' });
      return { sealed: a.sealed, sig: b.sig }; // a failure turned success keeps no signature
    };
    for (const [what, a] of [
      ['forged', forged],
      ['another request', otherRequest],
      ['another key', otherKey],
      ['swapped signature', resigned],
    ] as const) {
      const h = await harness(() => [a]);
      await expect(
        runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, short),
        what,
      ).rejects.toThrow(OPERATION_TEXT.noAnswer);
    }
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
        fast,
      ),
    ).toEqual({
      ok: false,
      error: { code: 'not_found', message: 'gone', retryable: false },
    });
  });

  it('a machine not linked here, or linked before it had a secret: nothing is sent, and the words say what to do', async () => {
    for (const [pin, text] of [
      [() => null, OPERATION_TEXT.unlinked],
      [
        (p: MachinePin) => ({ pub: p.pub, key_version: p.key_version, hostname: p.hostname }),
        OPERATION_TEXT.relink,
      ],
    ] as const) {
      const h = await harness(() => ['succeeded'], undefined, { pin });
      await expect(
        runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, fast),
      ).rejects.toThrow(text);
      expect(h.requests).toHaveLength(0);
    }
  });

  it('an old engine or an old page: refused with words a person can act on', async () => {
    for (const [code, text] of [
      ['engine_outdated', OPERATION_TEXT.outdated],
      ['page_outdated', OPERATION_TEXT.page],
    ] as const) {
      const h = await harness(() => [], undefined, { refuse: () => problem(409, code) });
      await expect(
        runOperation(h.api, h.signaling, h.op, 'm_1', terminalCreate('m_1', 'x'), undefined, fast),
      ).rejects.toThrow(text);
      expect(h.requests).toHaveLength(1);
    }
  });
});
