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
import { REOPEN_MS, STABLE_MS, SignalingSocket, TAB_AUTH_TRIES, type OperationResult } from './signaling';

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
  sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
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
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // no jitter: each wait exactly as long as its step
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('opens again after a drop, backs off after a failed attempt, and announces each open', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    const opens = vi.fn();
    s.onOpen(opens);
    const got: OperationResult[] = [];
    s.onOperation('opkey-1', (m) => got.push(m));
    await opened(s);
    expect(ws(0).url, '[secure] the user the page was built for, on every upgrade').toBe(
      'wss://app.lem.test/v1/signaling?user=u_1',
    );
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

  it('reopens after 4000, 1001 and 1006', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    s.onOperation('opkey-1', () => {});
    for (const [i, code] of [4000, 1001, 1006].entries()) {
      await opened(s);
      ws(i).deliver(RESULT); // a working socket: the wait starts over
      ws(i).drop(code);
      await vi.advanceTimersByTimeAsync(REOPEN_MS);
      expect(FakeWS.all, `after ${code}`).toHaveLength(i + 2);
    }
  });

  it('does not reopen when nothing waits, after 4001 (signed out) or 4002 (a bug), or after close()', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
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
    ws(2).drop(4002);
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all, 'a contract violation does not reconnect (wire catalogue)').toHaveLength(3);

    await opened(s);
    s.close();
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all, 'closed on purpose').toHaveLength(4);
    off();
  });

  it("[secure] 4003, the session another user's: the page ends before the connections hear, and nothing reopens", async () => {
    const order: string[] = [];
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => order.push('ended'));
    s.onOperation('opkey-1', () => {});
    s.onClose((code, reopens) => order.push(`close ${code} ${reopens}`));
    await opened(s);
    ws(0).drop(4003);
    expect(order).toEqual(['ended', 'close 4003 false']);
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all, 'another user: never reopened').toHaveLength(1);
    await expect(s.send({ type: 'heartbeat', ts: 1 })).rejects.toThrow();
    expect(FakeWS.all, 'nor opened again on demand').toHaveLength(1);
  });

  it('a CP that accepts and closes at once: the wait keeps doubling (no storm)', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    const opens = vi.fn();
    s.onOpen(opens);
    s.onOperation('opkey-1', () => {});
    await opened(s);
    for (let t = 0; t < 10_000; t += 50) {
      const last = ws(FakeWS.all.length - 1);
      if (last.readyState === 0) last.accept();
      if (last.readyState === 1) last.drop(4000);
      await vi.advanceTimersByTimeAsync(50);
    }
    // 0.5 + 1 + 2 + 4 s of waits fit in 10 s: four reopens, not twenty.
    expect(FakeWS.all.length).toBeLessThanOrEqual(5);
    expect(opens.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it('each wait is jittered by up to 20 %, so tabs do not reconnect in step', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    s.onOperation('opkey-1', () => {});
    await opened(s);
    ws(0).drop();
    await vi.advanceTimersByTimeAsync(0.8 * REOPEN_MS);
    expect(FakeWS.all).toHaveLength(2);
  });

  it('the wait starts over once a socket has stayed open STABLE_MS', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    s.onOperation('opkey-1', () => {});
    await opened(s);
    ws(0).drop();
    await vi.advanceTimersByTimeAsync(REOPEN_MS);
    ws(1).accept(); // opened at once, then dropped: the next wait doubles
    ws(1).drop();
    await vi.advanceTimersByTimeAsync(REOPEN_MS);
    expect(FakeWS.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(REOPEN_MS);
    expect(FakeWS.all).toHaveLength(3);
    ws(2).accept();
    await vi.advanceTimersByTimeAsync(STABLE_MS);
    ws(2).drop();
    await vi.advanceTimersByTimeAsync(REOPEN_MS);
    expect(FakeWS.all, 'stable for STABLE_MS: back to the first wait').toHaveLength(4);
  });

  it('stops trying once the operation is no longer waiting', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    const off = s.onOperation('opkey-1', () => {});
    await opened(s);
    ws(0).drop();
    off();
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all).toHaveLength(1);
  });
});

describe('SignalingSocket: cycle, the old socket first (ADR-0017 §2)', () => {
  beforeEach(() => {
    FakeWS.all = [];
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWS);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('lets a half-open socket go at once, says closed, opens a new one, and hears the old one no more', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    const closes: [number, boolean][] = [];
    s.onClose((code, reopens) => closes.push([code, reopens]));
    const opens = vi.fn();
    s.onOpen(opens);
    const got: OperationResult[] = [];
    s.onOperation('opkey-1', (m) => got.push(m));
    await opened(s);
    const old = ws(0);
    // Half-open: its close never comes on its own.
    old.close = () => {};
    s.cycle();
    expect(closes).toEqual([[1006, true]]);
    expect(FakeWS.all, 'a new socket at once, no backoff').toHaveLength(2);
    ws(1).accept();
    expect(opens).toHaveBeenCalledTimes(2);
    old.deliver(RESULT);
    expect(got, 'nothing from the socket let go').toEqual([]);
    ws(1).deliver(RESULT);
    expect(got).toHaveLength(1);
    // Its close, late, says nothing more and opens nothing.
    old.drop(1006);
    await vi.advanceTimersByTimeAsync(REOPEN_MS * 8);
    expect(closes).toHaveLength(1);
    expect(FakeWS.all).toHaveLength(2);
    s.close();
  });

  it('nothing while no socket is needed, and nothing once closed for good', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    await opened(s);
    s.cycle();
    expect(FakeWS.all).toHaveLength(1);
    s.onOperation('opkey-1', () => {});
    s.close();
    s.cycle();
    expect(FakeWS.all).toHaveLength(1);
  });
});

describe('SignalingSocket: a close does not end the connections (D-1)', () => {
  beforeEach(() => {
    FakeWS.all = [];
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWS);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('a close is announced with its code; nothing is synthesised for the connections', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    const toConn = vi.fn();
    s.onCid('AAAAAAAAAAAAAAAAAAAAAA', toConn);
    const closes = vi.fn();
    s.onClose(closes);
    await opened(s);
    ws(0).drop(4000);
    expect(toConn, 'no connection.closed made up for the cid').not.toHaveBeenCalled();
    expect(closes).toHaveBeenCalledWith(4000, true);
    await opened(s);
    ws(1).drop(4001);
    expect(closes).toHaveBeenLastCalledWith(4001, false);
    await opened(s);
    ws(2).drop(4002);
    expect(closes).toHaveBeenLastCalledWith(4002, false);
    expect(toConn).not.toHaveBeenCalled();
  });

  it('reopens while a connection is registered, though no operation waits', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    const off = s.onCid('AAAAAAAAAAAAAAAAAAAAAA', () => {});
    const opens = vi.fn();
    s.onOpen(opens);
    await opened(s);
    ws(0).drop(4000);
    await vi.advanceTimersByTimeAsync(REOPEN_MS);
    expect(FakeWS.all, 'a connection waits for signaling').toHaveLength(2);
    ws(1).accept();
    expect(opens).toHaveBeenCalledTimes(2);
    ws(1).drop(4001);
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all, 'never after 4001').toHaveLength(2);
    off();
    await opened(s);
    ws(2).drop(4000);
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all, 'nothing registered: no reopen').toHaveLength(3);
  });

  it('an old socket that finishes closing after a new one opened leaves the new one alone (N4)', async () => {
    const s = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    s.onCid('AAAAAAAAAAAAAAAAAAAAAA', () => {});
    const closes = vi.fn();
    s.onClose(closes);
    await opened(s);
    ws(0).readyState = 2; // CLOSING: its close event has not fired yet
    const sent = s.send({ type: 'heartbeat', ts: 1 });
    expect(FakeWS.all, 'a new socket for the send').toHaveLength(2);
    ws(1).accept();
    await sent;
    ws(0).drop(4000);
    expect(closes, 'the superseded socket says nothing').not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10 * REOPEN_MS);
    expect(FakeWS.all, 'and schedules no reopen').toHaveLength(2);
    const before = ws(1).sent.length;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(ws(1).sent.length, "the new socket's heartbeat still runs").toBe(before + 1);
    expect(ws(0).sent, 'none on the old one').toHaveLength(0);
  });
});

describe("SignalingSocket: a tab's socket (ADR-0014 §5.2)", () => {
  const CHALLENGE =
    '{"v":1,"type":"tab.challenge","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","nonce":"TpKC1a6jwIqBS1W1hykpgypFibKD7-N1BuxKrfum4BusST_4mSrfhRX52xaY-aF_zlfsUWJpx1Q"}';
  const COPY_OFF = '{"v":1,"type":"tab.copy","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","copy":"off"}';
  const SIG = { jkt: 'TBa1A-47a30moT34KqiluCLinCUJ0KCtOR6AXWQlhzk', sig: 'x' };

  beforeEach(() => {
    FakeWS.all = [];
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWS);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function tabSocket(auth: (nonce: string) => Promise<{ jkt: string; sig: string }>) {
    const onCopy = vi.fn();
    const s = new SignalingSocket({ url: 'wss://t.u.lem.test/__lem/tab/signaling', auth, onCopy });
    return { s, onCopy };
  }

  it('[secure] takes the challenge first, once: anything else first closes it, unanswered', async () => {
    const auth = vi.fn(async () => SIG);
    const { s, onCopy } = tabSocket(auth);
    void s.ready().catch(() => {});
    ws(0).accept();
    ws(0).deliver(COPY_OFF);
    expect(ws(0).readyState, '[secure] a socket whose first frame was not the challenge stayed open').toBe(3);
    expect(auth, '[secure] signed for a socket that was not challenged first').not.toHaveBeenCalled();
    expect(onCopy, '[secure] took tab.copy before the auth').not.toHaveBeenCalled();

    void s.ready().catch(() => {});
    const second = ws(FakeWS.all.length - 1);
    second.accept();
    second.deliver(CHALLENGE);
    second.deliver(CHALLENGE);
    expect(second.readyState, '[secure] a second challenge before the auth was taken').toBe(3);
    expect(auth).toHaveBeenCalledTimes(1);
    s.close();
  });

  it('[secure] takes tab.copy once authed, on a tab socket; the dashboard socket takes none', async () => {
    const { s, onCopy } = tabSocket(async () => SIG);
    const r = s.ready();
    ws(0).accept();
    ws(0).deliver(CHALLENGE);
    await r;
    expect(JSON.parse(ws(0).sent[0] ?? '{}')).toMatchObject({ type: 'tab.auth', ...SIG });
    ws(0).deliver(COPY_OFF);
    expect(onCopy, '[secure] the owner lowering copy did not reach the tab').toHaveBeenCalledWith('off');
    s.close();

    const d = new SignalingSocket('https://app.lem.test', 'u_1', () => {});
    await opened(d);
    const last = ws(FakeWS.all.length - 1);
    last.deliver(CHALLENGE);
    last.deliver(COPY_OFF);
    expect(last.sent, '[secure] the dashboard socket answered a challenge').toHaveLength(0);
    expect(last.readyState).toBe(1);
    d.close();
  });

  it('[secure] after a refused auth or 4002 it opens again, bounded, and says so each time', async () => {
    let refuse = false;
    const auth = vi.fn(async () => {
      if (refuse) throw new Error('no key');
      return SIG;
    });
    const { s } = tabSocket(auth);
    s.onCid('cid-1', () => {}); // a connection needs signaling
    const closes: [number, boolean][] = [];
    s.onClose((code, reopens) => closes.push([code, reopens]));
    const r = s.ready();
    ws(0).accept();
    ws(0).deliver(CHALLENGE);
    await r;
    // The CP refused it (its 5 s for tab.auth ran out while the lock was
    // held elsewhere): it is opened again, and the bar says reconnecting.
    ws(0).drop(4002);
    expect(closes.at(-1), '[secure] 4002 on a tab socket was final').toEqual([4002, true]);
    await vi.advanceTimersByTimeAsync(REOPEN_MS);
    expect(FakeWS.all).toHaveLength(2);
    // Refused again and again (the shell cannot sign): at most
    // TAB_AUTH_TRIES more, at a growing wait, then it stops.
    refuse = true;
    for (let t = 0; t < 120_000; t += 100) {
      const last = ws(FakeWS.all.length - 1);
      if (last.readyState === 0) {
        last.accept();
        last.deliver(CHALLENGE);
      }
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(FakeWS.all.length, '[secure] a refused auth was opened again without bound').toBeLessThanOrEqual(
      2 + TAB_AUTH_TRIES,
    );
    expect(FakeWS.all.length, '[secure] a refused auth was not opened again').toBeGreaterThan(2);
    expect(closes.at(-1)?.[1], 'the last close says it is not reopened: Reconnect').toBe(false);
    s.close();
  });
});
