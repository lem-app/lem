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

import { decodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { ProblemError, type Api } from './client';
import {
  appCreate,
  appDelete,
  awaitInventory,
  listenerApproval,
  runOperation,
  terminalCreate,
} from './operations';
import type { OperationResult, Signaling } from './signaling';
import type { OperationDoc } from './types';

/**
 * A fake CP and agent: results(doc, n) are the states answered to the n-th
 * request (0-based); a state left out is a result that went nowhere.
 * reopen() announces a new signaling socket, as SignalingSocket does.
 */
function harness(
  results: (doc: OperationDoc, n: number) => OperationResult['state'][],
  error?: OperationResult['error'],
  opts: { holdSocket?: boolean; refuse?: (n: number) => Error | null } = {},
) {
  const handlers = new Map<string, (m: OperationResult) => void>();
  const opens = new Set<() => void>();
  const sent: OperationDoc[] = [];
  const requests: string[] = [];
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
  };
  const api = {
    createOperation: async (machineId: string, request: string) => {
      const n = requests.length;
      requests.push(request);
      const refused = opts.refuse?.(n) ?? null;
      if (refused !== null) throw refused;
      const doc = JSON.parse(new TextDecoder().decode(decodeBase64Url(request))) as OperationDoc;
      sent.push(doc);
      setTimeout(() => {
        for (const state of results(doc, n)) {
          handlers.get(doc.key)?.({
            v: 1,
            id: '01JDX5Q0Z8K3M4N5P6R7S8T9AB',
            type: 'operation.result',
            machine_id: machineId,
            key: doc.key,
            state,
            ...(state === 'failed' && error ? { error } : {}),
          });
        }
      }, 0);
      return { key: doc.key };
    },
  } as unknown as Api;
  return { api, signaling, sent, requests, open, reopen, handlers };
}

const fast = { timeoutMs: 2_000, resendMs: 30 };
const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1';
const tick = (ms = 0) => new Promise((res) => setTimeout(res, ms));

describe('runOperation', () => {
  it('does not send the request until the signaling socket is open', async () => {
    // First CI run, 2026-11-28: the agent answered before the socket had
    // opened, the result went nowhere, and the page waited on "Publishing…".
    const h = harness(() => ['succeeded'], undefined, { holdSocket: true });
    const out = runOperation(h.api, h.signaling, 'm_1', terminalCreate('m_1', 'shell'));
    await new Promise((res) => setTimeout(res, 20));
    expect(h.sent).toHaveLength(0);
    h.open();
    expect((await out).ok).toBe(true);
    expect(h.sent).toHaveLength(1);
  });

  it('fails at once, and leaves no timer, when signaling cannot open', async () => {
    const h = harness(() => ['succeeded']);
    h.signaling.ready = () => Promise.reject(new Error('signaling unavailable'));
    await expect(runOperation(h.api, h.signaling, 'm_1', terminalCreate('m_1', 'shell'))).rejects.toThrow(
      'signaling unavailable',
    );
    expect(h.sent).toHaveLength(0);
  });

  it('sends the exact document bytes and waits for the final result', async () => {
    const h = harness(() => ['queued', 'running', 'succeeded']);
    const seen: string[] = [];
    const out = await runOperation(h.api, h.signaling, 'm_1', terminalCreate('m_1', 'shell'), (s) =>
      seen.push(s),
    );
    expect(out.ok).toBe(true);
    expect(seen).toEqual(['queued', 'running', 'succeeded']);
    expect(h.sent[0]).toMatchObject({ kind: 'terminal.create', target: { kind: 'machine', id: 'm_1' } });
  });

  it('the listener-owner approval: foreign_listener, then a new document with listener_uid and a new key', async () => {
    const h = harness(
      (doc) => (doc.kind === 'app.create' && doc.args.listener_uid === 999 ? ['succeeded'] : ['failed']),
      {
        code: 'foreign_listener',
        message: 'Port 8080 is served by UID 999.',
        retryable: false,
        listener: { uid: 999, user: 'ollama' },
      },
    );
    const first = await runOperation(h.api, h.signaling, 'm_1', appCreate('m_1', 'llm', 8080));
    expect(first.ok).toBe(false);
    if (first.ok) return;
    const l = listenerApproval(first.error);
    expect(l).toEqual({ uid: 999, user: 'ollama' });
    if (l === null || l === 'none') return;
    const second = await runOperation(h.api, h.signaling, 'm_1', appCreate('m_1', 'llm', 8080, l.uid));
    expect(second.ok).toBe(true);
    expect(h.sent[1]?.key).not.toBe(h.sent[0]?.key);
    expect(h.sent[1]).toMatchObject({ args: { label: 'llm', port: 8080, listener_uid: 999 } });
  });

  it('a result for another machine is ignored', async () => {
    const h = harness(() => ['succeeded']);
    const api = {
      createOperation: async (_m: string, request: string) => h.api.createOperation('m_other', request),
    } as unknown as Api;
    const p = runOperation(api, h.signaling, 'm_1', terminalCreate('m_1', 'x'));
    const raced = await Promise.race([
      p.then(() => 'done'),
      new Promise((r) => setTimeout(() => r('waiting'), 30)),
    ]);
    expect(raced).toBe('waiting');
  });
});

// The control plane keeps no result: one routed while the signaling socket
// was reconnecting, or produced while the agent's control session was down,
// is lost. The page resends the same bytes under the same key and is
// answered from the agent's operation log (ADR-0004 §3.4).
describe('runOperation: a lost result', () => {
  it('the socket reopens before the final result: the same bytes go again, and their answer is the outcome', async () => {
    const h = harness((_doc, n) => (n === 0 ? ['running'] : ['succeeded']));
    const seen: string[] = [];
    const out = runOperation(h.api, h.signaling, 'm_1', terminalCreate('m_1', 'shell'), (s) => seen.push(s));
    await tick(10);
    expect(h.requests).toHaveLength(1);
    h.reopen();
    expect((await out).ok).toBe(true);
    expect(h.requests).toHaveLength(2);
    expect(h.requests[1], 'a resend is the same bytes, so the same key and hash').toBe(h.requests[0]);
    expect(seen).toEqual(['running', 'succeeded']);
  });

  it('no final result for resendMs (the agent dropped it): the same bytes go again', async () => {
    const h = harness((_doc, n) => (n < 2 ? [] : ['succeeded']));
    expect((await runOperation(h.api, h.signaling, 'm_1', appDelete(APP), undefined, fast)).ok).toBe(true);
    expect(h.requests).toEqual([h.requests[0], h.requests[0], h.requests[0]]);
  });

  it('a reopen while the first request is in flight: sent again once it is answered', async () => {
    let answer: () => void = () => {};
    const gate = new Promise<void>((res) => (answer = res));
    const h = harness((_doc, n) => (n === 0 ? [] : ['succeeded']));
    const first = h.api.createOperation.bind(h.api);
    h.api.createOperation = async (m, r) => {
      if (h.requests.length === 0) await gate;
      return first(m, r);
    };
    const out = runOperation(h.api, h.signaling, 'm_1', terminalCreate('m_1', 'shell'));
    await tick(10);
    h.reopen();
    answer();
    expect((await out).ok).toBe(true);
    expect(h.requests).toHaveLength(2);
  });

  it('a resent stop or delete refused not_found: the resource is gone, which is success', async () => {
    const gone = new ProblemError({
      type: 'about:blank',
      title: 'Not found',
      status: 404,
      code: 'not_found',
    });
    const h = harness(() => [], undefined, { refuse: (n) => (n > 0 ? gone : null) });
    expect(await runOperation(h.api, h.signaling, 'm_1', appDelete(APP), undefined, fast)).toEqual({
      ok: true,
    });
    // A create is not answered by its target's absence: it waits out the deadline.
    const c = harness(() => [], undefined, { refuse: (n) => (n > 0 ? gone : null) });
    await expect(
      runOperation(c.api, c.signaling, 'm_1', terminalCreate('m_1', 'x'), undefined, {
        timeoutMs: 150,
        resendMs: 20,
      }),
    ).rejects.toThrow('no result from the machine');
  });

  it('resends that fail are tried again until the deadline, and nothing runs after it', async () => {
    const offline = new ProblemError({
      type: 'about:blank',
      title: 'Unavailable',
      status: 503,
      code: 'unavailable',
    });
    const h = harness(() => [], undefined, { refuse: (n) => (n > 0 ? offline : null) });
    await expect(
      runOperation(h.api, h.signaling, 'm_1', terminalCreate('m_1', 'x'), undefined, {
        timeoutMs: 150,
        resendMs: 20,
      }),
    ).rejects.toThrow('no result from the machine');
    const n = h.requests.length;
    expect(n).toBeGreaterThan(2);
    h.reopen();
    await tick(60);
    expect(h.requests, 'no resend after the outcome').toHaveLength(n);
    expect(h.handlers.size, 'the result listener is gone').toBe(0);
  });

  it('the first request failing is the outcome: no resend', async () => {
    const offline = new ProblemError({
      type: 'about:blank',
      title: 'Unavailable',
      status: 503,
      code: 'unavailable',
    });
    const h = harness(() => [], undefined, { refuse: () => offline });
    await expect(
      runOperation(h.api, h.signaling, 'm_1', terminalCreate('m_1', 'x'), undefined, fast),
    ).rejects.toThrow('Unavailable');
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
