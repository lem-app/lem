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
 * operation waits or a connection is registered is opened again, and every
 * open and close is announced: the control plane keeps no result, so the
 * operation resends its document over the new socket (api/operations.ts);
 * it keeps no connection either, so a connection reconnects once signaling
 * and its machine are back (runtime/connection.ts, ADR-0002 notes L32).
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
  /** fn runs each time the current socket closes (or an attempt to open one
   * fails), with its close code and whether a socket will be opened again
   * (reopensAfter). Nothing is synthesised for the connections: each decides
   * for itself (runtime/connection.ts). */
  onClose(fn: (code: number, reopens: boolean) => void): () => void;
  /** ADR-0017 §2, the old socket first: the socket open now is let go at
   * once, as one the network closed (onClose with 1006, reopening), and a
   * new one is opened, on which a connection asks for its restart. Nothing
   * while no socket is needed. */
  cycle(): void;
}

export const SIGNALING_PATH = '/v1/signaling';

/** A tab shell's socket (ADR-0014 §5.2), on its own t host. */
export interface TabSocketOptions {
  /** wss://<the t host>/__lem/tab/signaling */
  url: string;
  /** Signs the socket's challenge with the tab session's current key. */
  auth: (nonce: string) => Promise<{ jkt: string; sig: string }>;
  /** The owner lowered program copy (tab.copy); the shell only lowers. */
  onCopy: (copy: 'off' | 'ask') => void;
}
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
 * upgrade). Never after 4001 (signed out), 4002 (a contract violation:
 * a bug, wire catalogue; a tab's socket: TAB_AUTH_TRIES) or 4003
 * (USER_MISMATCH). */
const REOPEN_AFTER = new Set([1001, 1006, 4000]);
/** A tab's socket refused at its auth (the CP's 4002 when tab.auth came
 * late or did not verify, say because the Web Lock was held up; or the
 * shell's own close when it could not answer the challenge) is opened
 * again too, at the same backoff, this many times in a row at most: then
 * the connection says signaling closed and the bar offers Reconnect
 * (PR #252 review, S3-6). A socket that stays open STABLE_MS starts the
 * count over. */
export const TAB_AUTH_TRIES = 3;
/** The CP's close of a socket that broke the contract or failed its auth. */
const CONTRACT = 4002;
/** The close of an upgrade whose ?user= is not the session's user: the
 * browser signed in as someone else in another tab. */
export const USER_MISMATCH = 4003;

export class SignalingSocket implements Signaling {
  private ws: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private readonly byCid = new Map<string, (m: CidMessage) => void>();
  private readonly byKey = new Map<string, (m: OperationResult) => void>();
  private readonly opens = new Set<() => void>();
  private readonly closes = new Set<(code: number, reopens: boolean) => void>();
  private reopenTimer: ReturnType<typeof setTimeout> | null = null;
  private reopenMs = REOPEN_MS;
  private shut = false;
  private readonly url: string;
  private readonly onUserMismatch: () => void;

  private readonly tab: TabSocketOptions | null;
  /** A tab socket's refused auths in a row. */
  private authFails = 0;

  /** origin: the control plane's. user: the user this page was built for,
   * named in ?user= on every upgrade (a browser cannot set a WebSocket's
   * headers); the control plane closes one naming another user than the
   * session's with USER_MISMATCH, which ends the page (onForeign) and is
   * never reopened. Or a tab shell's socket (ADR-0014 §5.2): no cookie and
   * no user; a socket is its tab session's only once it answered the
   * control plane's tab.challenge with tab.auth, and nothing is sent or
   * taken before. */
  constructor(origin: string, user: string, onForeign: () => void);
  constructor(tab: TabSocketOptions);
  constructor(a: string | TabSocketOptions, user = '', onForeign: () => void = () => {}) {
    if (typeof a === 'string') {
      if (user === '') throw new Error('no user');
      this.url = `${a.replace(/^https:/, 'wss:')}${SIGNALING_PATH}?user=${encodeURIComponent(user)}`;
      this.tab = null;
    } else {
      this.url = a.url;
      this.tab = a;
    }
    this.onUserMismatch = onForeign;
  }

  private connect(): Promise<WebSocket> {
    if (this.shut) return Promise.reject(new Error('signaling closed'));
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
    if (this.opening) return this.opening;
    // Each socket's handlers act only on what that socket set up: an old
    // socket that finishes closing after a new one was started leaves the
    // new one's attempt, heartbeat and reopen alone, and says nothing to
    // the connections (review operation-result 1, N4).
    let mine: Promise<WebSocket> | null = null;
    mine = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      let openedAt: number | null = null;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const settled = () => {
        if (this.opening === mine) this.opening = null;
      };
      const opened = () => {
        this.ws = ws;
        settled();
        openedAt = Date.now();
        heartbeat = setInterval(() => {
          if (this.ws === ws) ws.send(encodeSignaling({ type: 'heartbeat', ts: Date.now() }, ulid()));
        }, HEARTBEAT_MS);
        resolve(ws);
        for (const fn of [...this.opens]) fn();
      };
      // A tab's socket is open only once it answered its challenge.
      let authed = this.tab === null;
      let challenged = false;
      ws.onopen = () => {
        if (this.shut) {
          // Closed while this one was opening: it is never used.
          settled();
          reject(new Error('signaling closed'));
          ws.close();
          return;
        }
        if (authed) opened();
      };
      ws.onerror = () => {
        settled();
        reject(new Error('signaling unavailable'));
      };
      ws.onclose = (e: CloseEvent) => {
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = null;
        settled();
        if (openedAt !== null) {
          if (this.ws !== ws) return; // superseded: a newer socket is current
          this.ws = null;
          if (Date.now() - openedAt >= STABLE_MS) {
            this.reopenMs = REOPEN_MS;
            this.authFails = 0;
          }
        }
        if (this.tab !== null && !REOPEN_AFTER.has(e.code) && (!authed || e.code === CONTRACT))
          this.authFails++;
        reject(new Error('signaling closed'));
        if (e.code === USER_MISMATCH) {
          // The page's sign-in has ended: nothing is reopened, and the
          // page closes its connections before they hear of this close.
          this.shut = true;
          this.onUserMismatch();
        }
        const reopens = !this.shut && this.reopensAfter(e.code, !authed);
        // The connections are not ended here: the host keeps each until its
        // lease lapses (ADR-0002 §10, notes L32), and each connection
        // decides what a close means for it.
        for (const fn of [...this.closes]) fn(e.code, reopens);
        this.reopen(reopens);
      };
      ws.onmessage = (e: MessageEvent) => {
        if (typeof e.data !== 'string') return;
        // A socket let go (cycle) says nothing more.
        if (openedAt !== null && this.ws !== ws) return;
        let m: SignalingIn;
        try {
          m = decodeSignaling(e.data);
        } catch {
          return; // refused by the contract: dropped
        }
        const tab = this.tab;
        if (tab !== null && !authed) {
          // The challenge first, once; anything else first ends the socket.
          if (m.type !== 'tab.challenge' || challenged) {
            ws.close();
            return;
          }
          challenged = true;
          tab.auth(m.nonce).then(
            ({ jkt, sig }) => {
              if (ws.readyState !== WebSocket.OPEN || this.shut) return;
              ws.send(encodeSignaling({ type: 'tab.auth', jkt, sig }, ulid()));
              authed = true;
              opened();
            },
            () => ws.close(),
          );
          return;
        }
        this.reopenMs = REOPEN_MS;
        if (m.type === 'tab.challenge') return;
        if (m.type === 'tab.copy') {
          // A tab's socket only; the dashboard's takes none.
          tab?.onCopy(m.copy);
          return;
        }
        if (m.type === 'operation.result') this.byKey.get(m.key)?.(m);
        else if (m.type !== 'heartbeat') this.byCid.get(m.cid)?.(m);
      };
    });
    this.opening = mine;
    return mine;
  }

  /** Something still needs a socket: an operation waiting for its result,
   * or a connection (which reconnects once signaling is back). */
  private needed(): boolean {
    return this.byKey.size > 0 || this.byCid.size > 0;
  }

  /** Whether a socket closed with code is opened again (while one is
   * needed); refused: a tab's socket that never got past its auth. */
  private reopensAfter(code: number, refused: boolean): boolean {
    if (REOPEN_AFTER.has(code)) return true;
    return this.tab !== null && (refused || code === CONTRACT) && this.authFails <= TAB_AUTH_TRIES;
  }

  /** Opens a socket again after a close (a failed attempt closes too),
   * while one is needed. */
  private reopen(reopens: boolean): void {
    if (this.shut || !reopens || !this.needed() || this.reopenTimer !== null) return;
    this.reopenTimer = setTimeout(
      () => {
        this.reopenTimer = null;
        if (this.shut || !this.needed()) return;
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

  onClose(fn: (code: number, reopens: boolean) => void): () => void {
    this.closes.add(fn);
    return () => {
      this.closes.delete(fn);
    };
  }

  cycle(): void {
    if (this.shut || !this.needed()) return;
    const ws = this.ws;
    if (ws !== null) {
      // Let go now: its own close, whenever it comes, finds itself
      // superseded and says nothing more. A half-open socket may take a
      // while to close; the control plane must not find it answering.
      this.ws = null;
      try {
        ws.close(1000);
      } catch {
        // already closing
      }
      for (const fn of [...this.closes]) fn(1006, true);
    }
    if (this.opening !== null) return;
    if (this.reopenTimer !== null) clearTimeout(this.reopenTimer);
    this.reopenTimer = null;
    this.connect().catch(() => {}); // its close schedules the next attempt
  }

  /** Closes the socket for good (the page's sign-in has ended): nothing
   * opens one again, and its heartbeat stops. */
  close(): void {
    this.shut = true;
    if (this.reopenTimer !== null) clearTimeout(this.reopenTimer);
    this.reopenTimer = null;
    this.ws?.close();
  }
}
