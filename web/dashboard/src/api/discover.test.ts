// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import { FakeMachine, vectorDevice } from '@/test-device';
import { ProblemError, type Api } from './client';
import { discoverApps, type AppDiscovery } from './discover';
import { OPERATION_TEXT } from './operations';
import type { OperationResult, Signaling } from './signaling';
import type { OperationCreateRequest, OperationDoc, OperationReply, ProblemCode } from './types';

function fakeSignaling(): Signaling & { emit: (m: OperationResult) => void } {
  const byKey = new Map<string, (m: OperationResult) => void>();
  return {
    ready: async () => {},
    onOpen: () => () => {},
    onOperation: (key: string, fn: (m: OperationResult) => void) => {
      byKey.set(key, fn);
      return () => byKey.delete(key);
    },
    emit: (m: OperationResult) => byKey.get(m.key)?.(m),
  } as unknown as Signaling & { emit: (m: OperationResult) => void };
}

async function world(answer?: (doc: OperationDoc) => OperationReply) {
  const machine = await FakeMachine.make('m_1');
  const { device } = await vectorDevice();
  await device.setPin('m_1', machine.pin);
  await device.keepSecret('m_1', await machine.held());
  const sig = fakeSignaling();
  const sent: OperationDoc[] = [];
  const createOperation = vi.fn(async (req: OperationCreateRequest) => {
    const doc = await machine.open(req.request);
    sent.push(doc);
    if (answer !== undefined) {
      const a = await machine.answer(req, answer(doc));
      setTimeout(() =>
        sig.emit({
          v: 1,
          id: '01JDX5Q0Z8K3M4N5P6R7S8T9AB',
          type: 'operation.result',
          machine_id: 'm_1',
          key: req.key,
          ...a,
        }),
      );
    }
    return { key: req.key };
  });
  const api = { createOperation } as unknown as Api;
  return { api, sig, op: { device, cpOrigin: machine.b.cpOrigin }, sent, createOperation };
}

const LIST: AppDiscovery = {
  v: 1,
  listeners: [{ port: 5173, addr: '127.0.0.1', foreign: false, title: '<b>vite</b>' }],
  truncated: false,
};

describe('discoverApps', () => {
  it('asks with an app.discover of no arguments and takes the list from the sealed answer', async () => {
    const w = await world((doc) => ({ key: doc.key, state: 'succeeded', discovery: LIST }));
    const out = await discoverApps(w.api, w.sig, w.op, 'm_1');
    expect(w.sent[0]).toMatchObject({
      kind: 'app.discover',
      target: { kind: 'machine', id: 'm_1' },
      args: {},
    });
    expect(out).toEqual({ kind: 'listed', discovery: LIST });
  });

  it('a list the contract refuses is no answer: a bidi control in a title', async () => {
    const bad = {
      ...LIST,
      listeners: [{ port: 1, addr: '127.0.0.1', foreign: false, title: 'a\u202eb' }],
    } as AppDiscovery;
    const w = await world((doc) => ({ key: doc.key, state: 'succeeded', discovery: bad }));
    const out = await discoverApps(w.api, w.sig, w.op, 'm_1', { timeoutMs: 100 });
    expect(out.kind).toBe('error');
  });

  it('reads a failed result as an error', async () => {
    const w = await world((doc) => ({
      key: doc.key,
      state: 'failed',
      error: { code: 'internal', message: 'listener check failed', retryable: false },
    }));
    expect(await discoverApps(w.api, w.sig, w.op, 'm_1')).toEqual({
      kind: 'error',
      message: 'listener check failed',
    });
  });

  it.each<[ProblemCode, number]>([
    ['engine_outdated', 409],
    ['bad_request', 400],
    ['not_found', 404],
  ])('is "unsupported" when the control plane answers %s, and asks once', async (code, status) => {
    const w = await world();
    w.createOperation.mockImplementation(async () =>
      Promise.reject(new ProblemError({ type: 'about:blank', title: 'refused', status, code })),
    );
    expect(await discoverApps(w.api, w.sig, w.op, 'm_1')).toEqual({ kind: 'unsupported' });
    expect(w.createOperation).toHaveBeenCalledTimes(1);
  });

  it("is an error on any other refusal, in the page's words, not the control plane's", async () => {
    const w = await world();
    w.createOperation.mockImplementation(async () =>
      Promise.reject(
        new ProblemError({
          type: 'about:blank',
          title: 'Too many requests',
          status: 429,
          code: 'rate_limited',
        }),
      ),
    );
    expect(await discoverApps(w.api, w.sig, w.op, 'm_1')).toEqual({
      kind: 'error',
      message: OPERATION_TEXT.noAnswer,
    });
  });
});
