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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REOPEN_MS, SignalingSocket, type OperationResult } from './signaling';

/** A WebSocket the test opens, fails and closes by hand. */
class FakeWS {
  static readonly OPEN = 1;
  static all: FakeWS[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(readonly url: string) {
    FakeWS.all.push(this);
  }
  accept(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  /** A failed attempt: error, then close, as browsers do. */
  fail(): void {
    this.readyState = 3;
    this.onerror?.();
    this.onclose?.({ code: 1006 });
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  send(): void {}
  close(): void {
    this.drop(1000);
  }
  deliver(json: string): void {
    this.onmessage?.({ data: json });
  }
}

const RESULT =
  '{"v":1,"type":"operation.result","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","machine_id":"m_01JDX5Q0Z8K3M4N5P6R7S8T9MC","key":"opkey-1","op_id":"op_01JDX5Q0Z8K3M4N5P6R7S8T9QP","state":"succeeded","target":{"kind":"terminal","id":"trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW"}}';

const ws = (i: number): FakeWS => {
  const w = FakeWS.all[i];
  if (w === undefined) throw new Error(`no socket ${i}`);
  return w;
};

async function opened(s: SignalingSocket): Promise<void> {
  const r = s.ready();
  ws(FakeWS.all.length - 1).accept();
  await r;
}

describe('SignalingSocket: reopening while an operation waits', () => {
  beforeEach(() => {
    FakeWS.all = [];
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWS);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('opens again after a drop, backs off after a failed attempt, and announces each open', async () => {
    const s = new SignalingSocket('https://app.lem.test');
    const opens = vi.fn();
    s.onOpen(opens);
    const got: OperationResult[] = [];
    s.onOperation('opkey-1', (m) => got.push(m));
    await opened(s);
    expect(ws(0).url).toBe('wss://app.lem.test/v1/signaling');
    expect(opens).toHaveBeenCalledTimes(1);

    ws(0).drop();
    expect(FakeWS.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(REOPEN_MS);
    expect(FakeWS.all).toHaveLength(2);
    ws(1).fail();
    await vi.advanceTimersByTimeAsync(REOPEN_MS);
    expect(FakeWS.all, 'the next attempt waits twice as long').toHaveLength(2);
    await vi.advanceTimersByTimeAsync(REOPEN_MS);
    expect(FakeWS.all).toHaveLength(3);
    ws(2).accept();
    expect(opens).toHaveBeenCalledTimes(2);
    ws(2).deliver(RESULT);
    expect(got.map((m) => m.state)).toEqual(['succeeded']);
  });

  it('does not reopen when nothing waits, after the session ended (4001), or after close()', async () => {
    const s = new SignalingSocket('https://app.lem.test');
    await opened(s);
    ws(0).drop();
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all, 'no operation waits').toHaveLength(1);

    const off = s.onOperation('opkey-1', () => {});
    await opened(s);
    ws(1).drop(4001);
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all, 'signed out: a reopen would only be refused').toHaveLength(2);

    await opened(s);
    s.close();
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all, 'closed on purpose').toHaveLength(3);
    off();
  });

  it('stops trying once the operation is no longer waiting', async () => {
    const s = new SignalingSocket('https://app.lem.test');
    const off = s.onOperation('opkey-1', () => {});
    await opened(s);
    ws(0).drop();
    off();
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all).toHaveLength(1);
  });
});
