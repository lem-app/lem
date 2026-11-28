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
import type { Api } from './client';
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

function harness(
  results: (doc: OperationDoc) => OperationResult['state'][],
  error?: OperationResult['error'],
  opts: { holdSocket?: boolean } = {},
) {
  const handlers = new Map<string, (m: OperationResult) => void>();
  const sent: OperationDoc[] = [];
  let open: () => void = () => {};
  const opened = new Promise<void>((res) => (open = res));
  if (!opts.holdSocket) open();
  const signaling: Signaling = {
    ready: () => opened,
    send: async () => {},
    onCid: () => () => {},
    onOperation: (key, fn) => {
      handlers.set(key, fn);
      return () => handlers.delete(key);
    },
  };
  const api = {
    createOperation: async (machineId: string, request: string) => {
      const doc = JSON.parse(new TextDecoder().decode(decodeBase64Url(request))) as OperationDoc;
      sent.push(doc);
      setTimeout(() => {
        for (const state of results(doc)) {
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
  return { api, signaling, sent, open };
}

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
