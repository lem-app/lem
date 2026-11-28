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

// A bare signaling client, speaking the control server's WebSocket protocol
// from Node the way an attacker would: no browser, no runtime, no
// credentials. Node trusts the run's CA through NODE_EXTRA_CA_CERTS
// (playwright-entry.sh).

import { CONTROL_HOST } from './topology.ts';

export type Msg = Record<string, unknown> & { type?: unknown };

export class SignalingSocket {
  private readonly queue: Msg[] = [];
  private waiters: Array<() => void> = [];
  closed = false;

  private constructor(readonly ws: WebSocket) {
    ws.addEventListener('message', (ev: MessageEvent) => {
      try {
        this.queue.push(JSON.parse(String(ev.data)) as Msg);
      } catch {
        this.queue.push({ type: '__unparseable', raw: String(ev.data) });
      }
      this.wake();
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      this.wake();
    });
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** Opens wss://lem.test<path>; rejects if the upgrade is refused. */
  static open(path: string, timeoutMs = 10_000): Promise<SignalingSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://${CONTROL_HOST}${path}`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`open ${path}: timeout`));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new SignalingSocket(ws));
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`open ${path}: refused`));
      });
    });
  }

  send(msg: Msg): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** The next message matching pred, or null on timeout or close. */
  async next(pred: (m: Msg) => boolean, timeoutMs: number): Promise<Msg | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = this.queue.findIndex(pred);
      if (i >= 0) return this.queue.splice(i, 1)[0] ?? null;
      const left = deadline - Date.now();
      if (left <= 0 || this.closed) return null;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  /** Every message received so far that no next() consumed. */
  pending(): Msg[] {
    return [...this.queue];
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

const isType =
  (...types: string[]) =>
  (m: Msg): boolean =>
    typeof m.type === 'string' && types.includes(m.type);

export interface OfferResult {
  offer: Msg | null;
  /** The control server's error message, if it sent one instead. */
  error: Msg | null;
}

/**
 * Asks for a connection to uid as an unauthenticated connector and returns
 * the offer the device sends back (relayed by the control server), or the
 * error the server answers with.
 */
export async function requestOffer(uid: string, timeoutMs = 15_000): Promise<OfferResult> {
  const s = await SignalingSocket.open(`/ws/client/${uid}`);
  try {
    s.send({ type: 'request', uid, force_relay: false });
    const m = await s.next(isType('offer', 'error'), timeoutMs);
    return { offer: m?.type === 'offer' ? m : null, error: m?.type === 'error' ? m : null };
  } finally {
    s.close();
  }
}

export interface TurnCredential {
  urls: string[];
  username: string;
  credential: string;
}

/** The TURN entries (those carrying credentials) in an offer's ice_servers. */
export function turnCredentials(offer: Msg): TurnCredential[] {
  const ice = Array.isArray(offer.ice_servers) ? (offer.ice_servers as unknown[]) : [];
  const out: TurnCredential[] = [];
  for (const s of ice) {
    if (typeof s !== 'object' || s === null) continue;
    const e = s as Record<string, unknown>;
    const urls = Array.isArray(e.urls) ? e.urls.map(String) : typeof e.urls === 'string' ? [e.urls] : [];
    if (!urls.some((u) => u.startsWith('turn:') || u.startsWith('turns:'))) continue;
    if (typeof e.username !== 'string' || typeof e.credential !== 'string') continue;
    out.push({ urls, username: e.username, credential: e.credential });
  }
  return out;
}

export { isType };
