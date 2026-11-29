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

/**
 * The signaling WebSocket (ADR-0002 §9): one per dashboard tab, on cp_origin,
 * cookie-authenticated. Messages are validated against the signaling channel
 * both ways; connection messages are routed by cid to the connection that
 * opened it, operation results by key. A socket that closes while an
 * operation waits is opened again, and every open is announced: the control
 * plane keeps no result, so the operation resends its document over the
 * new socket (api/operations.ts).
 */

import { ulid } from '@/lib/ids';
import type { SignalingIn, SignalingOut } from './types';
import { decodeSignaling, encodeSignaling } from './wire';

export type CidMessage = Extract<SignalingIn, { cid: string }>;
export type OperationResult = Extract<SignalingIn, { type: 'operation.result' }>;

/** What a connection needs from signaling; a fake implements it in tests. */
export interface Signaling {
  /** Resolves once the socket is open: nothing routed to this session
   * before then reaches it, and the control plane does not replay. */
  ready(): Promise<void>;
  send(msg: SignalingOut): Promise<void>;
  onCid(cid: string, fn: (m: CidMessage) => void): () => void;
  onOperation(key: string, fn: (m: OperationResult) => void): () => void;
  /** fn runs each time a socket opens: whatever was routed to this session
   * while none was open is lost. */
  onOpen(fn: () => void): () => void;
}

export const SIGNALING_PATH = '/v1/signaling';
const HEARTBEAT_MS = 25_000;
/** The first reopen waits about this long (±20 %), each next one twice as
 * long, at most REOPEN_MAX_MS. The wait starts over only once a socket has
 * delivered a message or stayed open STABLE_MS: one that the CP accepts
 * and closes at once (it is restarting, the socket fell behind) does not
 * reset it. */
export const REOPEN_MS = 500;
const REOPEN_MAX_MS = 8_000;
export const STABLE_MS = 5_000;
/** The closes after which a socket is opened again: 4000 (the CP restarts,
 * or the socket fell behind), 1001 and 1006 (the network, a refused
 * upgrade). Never after 4001 (signed out) or 4002 (a contract violation:
 * a bug, wire catalogue). */
const REOPEN_AFTER = new Set([1001, 1006, 4000]);

export class SignalingSocket implements Signaling {
  private ws: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private readonly byCid = new Map<string, (m: CidMessage) => void>();
  private readonly byKey = new Map<string, (m: OperationResult) => void>();
  private readonly opens = new Set<() => void>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private reopenTimer: ReturnType<typeof setTimeout> | null = null;
  private reopenMs = REOPEN_MS;
  private shut = false;
  private readonly url: string;

  constructor(origin: string = location.origin) {
    this.url = origin.replace(/^https:/, 'wss:') + SIGNALING_PATH;
  }

  private connect(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
    if (this.opening) return this.opening;
    this.opening = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      let openedAt: number | null = null;
      ws.onopen = () => {
        this.ws = ws;
        this.opening = null;
        openedAt = Date.now();
        this.heartbeat = setInterval(
          () => void this.send({ type: 'heartbeat', ts: Date.now() }),
          HEARTBEAT_MS,
        );
        resolve(ws);
        for (const fn of [...this.opens]) fn();
      };
      ws.onerror = () => {
        this.opening = null;
        reject(new Error('signaling unavailable'));
      };
      ws.onclose = (e: CloseEvent) => {
        if (this.ws === ws) this.ws = null;
        if (this.heartbeat) clearInterval(this.heartbeat);
        this.heartbeat = null;
        // Every connection this socket opened ends with it (the host's lease
        // is tied to the opening socket, ADR-0002 §10).
        for (const [cid, fn] of [...this.byCid])
          fn({ v: 1, id: ulid(), type: 'connection.closed', cid, reason: 'failed' });
        if (openedAt !== null && Date.now() - openedAt >= STABLE_MS) this.reopenMs = REOPEN_MS;
        this.reopen(e.code);
      };
      ws.onmessage = (e: MessageEvent) => {
        this.reopenMs = REOPEN_MS;
        if (typeof e.data !== 'string') return;
        let m: SignalingIn;
        try {
          m = decodeSignaling(e.data);
        } catch {
          return; // refused by the contract: dropped
        }
        if (m.type === 'operation.result') this.byKey.get(m.key)?.(m);
        else if (m.type !== 'heartbeat') this.byCid.get(m.cid)?.(m);
      };
    });
    return this.opening;
  }

  /** Opens a socket again after a close (a failed attempt closes too),
   * while an operation waits for its result. */
  private reopen(code: number): void {
    if (this.shut || !REOPEN_AFTER.has(code) || this.byKey.size === 0 || this.reopenTimer !== null) return;
    this.reopenTimer = setTimeout(
      () => {
        this.reopenTimer = null;
        if (this.shut || this.byKey.size === 0) return;
        this.connect().catch(() => {}); // its close schedules the next attempt
      },
      this.reopenMs * (0.8 + 0.4 * Math.random()),
    );
    this.reopenMs = Math.min(this.reopenMs * 2, REOPEN_MAX_MS);
  }

  async ready(): Promise<void> {
    await this.connect();
  }

  async send(msg: SignalingOut): Promise<void> {
    const ws = await this.connect();
    ws.send(encodeSignaling(msg, ulid()));
  }

  onCid(cid: string, fn: (m: CidMessage) => void): () => void {
    this.byCid.set(cid, fn);
    return () => {
      if (this.byCid.get(cid) === fn) this.byCid.delete(cid);
    };
  }

  onOperation(key: string, fn: (m: OperationResult) => void): () => void {
    this.byKey.set(key, fn);
    return () => {
      if (this.byKey.get(key) === fn) this.byKey.delete(key);
    };
  }

  onOpen(fn: () => void): () => void {
    this.opens.add(fn);
    return () => {
      this.opens.delete(fn);
    };
  }

  close(): void {
    this.shut = true;
    if (this.reopenTimer !== null) clearTimeout(this.reopenTimer);
    this.reopenTimer = null;
    this.ws?.close();
  }
}
