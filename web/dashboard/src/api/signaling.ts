// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ulid } from '@/lib/ids';
import type { SignalingIn, SignalingOut } from './types';
import { decodeSignaling, encodeSignaling } from './wire';

export type CidMessage = Extract<SignalingIn, { cid: string }>;
export type OperationResult = Extract<SignalingIn, { type: 'operation.result' }>;
export type RosterAckMessage = Extract<SignalingIn, { type: 'roster.ack' }>;
export type SecretResult = Extract<SignalingIn, { type: 'secret.result' }>;

export interface Signaling {
  // Nothing routed to this session before the socket opens reaches it; the CP does not replay.
  ready(): Promise<void>;
  send(msg: SignalingOut): Promise<void>;
  onCid(cid: string, fn: (m: CidMessage) => void): () => void;
  onOperation(key: string, fn: (m: OperationResult) => void): () => void;
  onSecret(key: string, fn: (m: SecretResult) => void): () => void;
  onOpen(fn: () => void): () => void;
  onClose(fn: (code: number, reopens: boolean) => void): () => void;
}

export const SIGNALING_PATH = '/v1/signaling';

export interface TabSocketOptions {
  url: string;
  auth: (nonce: string) => Promise<{ jkt: string; sig: string }>;
  onCopy: (copy: 'off' | 'ask') => void;
}
const HEARTBEAT_MS = 25_000;
// The backoff restarts only once a socket delivered a message or stayed open STABLE_MS: one the
// CP accepts and closes at once (restarting, fell behind) does not reset it.
export const REOPEN_MS = 500;
const REOPEN_MAX_MS = 8_000;
export const STABLE_MS = 5_000;
// Never after 4001 (signed out), 4002 (contract violation or failed tab auth) or 4003 (user
// mismatch).
const REOPEN_AFTER = new Set([1001, 1006, 4000]);
// A tab socket refused at its auth (tab.auth late or unverified) is retried at the same backoff,
// at most this many times in a row.
export const TAB_AUTH_TRIES = 3;
const CONTRACT = 4002;
export const USER_MISMATCH = 4003;

export class SignalingSocket implements Signaling {
  private ws: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private readonly byCid = new Map<string, (m: CidMessage) => void>();
  private readonly byKey = new Map<string, (m: OperationResult) => void>();
  private readonly rosterAcks = new Set<(m: RosterAckMessage) => void>();
  private readonly bySecret = new Map<string, (m: SecretResult) => void>();
  private readonly opens = new Set<() => void>();
  private readonly closes = new Set<(code: number, reopens: boolean) => void>();
  private reopenTimer: ReturnType<typeof setTimeout> | null = null;
  private reopenMs = REOPEN_MS;
  private shut = false;
  private readonly url: string;
  private readonly onUserMismatch: () => void;

  private readonly tab: TabSocketOptions | null;
  private authFails = 0;

  // The user goes in ?user= because a browser cannot set a WebSocket's headers; a mismatch closes
  // with USER_MISMATCH and is never reopened. A tab socket is its session's only after answering
  // tab.challenge: nothing is sent or taken before.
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
    // Each socket's handlers act only on what that socket set up: an old socket closing after a new
    // one started leaves the new one alone.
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
      let authed = this.tab === null;
      let challenged = false;
      ws.onopen = () => {
        if (this.shut) {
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
          if (this.ws !== ws) return;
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
          // The page closes its connections before they hear of this close.
          this.shut = true;
          this.onUserMismatch();
        }
        const reopens = !this.shut && this.reopensAfter(e.code, !authed);
        // Not ended here: the host keeps each until its lease lapses, and each decides what a close
        // means.
        for (const fn of [...this.closes]) fn(e.code, reopens);
        this.reopen(reopens);
      };
      ws.onmessage = (e: MessageEvent) => {
        if (typeof e.data !== 'string') return;
        let m: SignalingIn;
        try {
          m = decodeSignaling(e.data);
        } catch {
          return;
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
          tab?.onCopy(m.copy);
          return;
        }
        if (m.type === 'roster.ack') {
          for (const fn of [...this.rosterAcks]) fn(m);
          return;
        }
        if (m.type === 'operation.result') this.byKey.get(m.key)?.(m);
        else if (m.type === 'secret.result') this.bySecret.get(m.key)?.(m);
        else if (m.type !== 'heartbeat') this.byCid.get(m.cid)?.(m);
      };
    });
    this.opening = mine;
    return mine;
  }

  private needed(): boolean {
    return this.byKey.size > 0 || this.bySecret.size > 0 || this.byCid.size > 0;
  }

  private reopensAfter(code: number, refused: boolean): boolean {
    if (REOPEN_AFTER.has(code)) return true;
    return this.tab !== null && (refused || code === CONTRACT) && this.authFails <= TAB_AUTH_TRIES;
  }

  private reopen(reopens: boolean): void {
    if (this.shut || !reopens || !this.needed() || this.reopenTimer !== null) return;
    this.reopenTimer = setTimeout(
      () => {
        this.reopenTimer = null;
        if (this.shut || !this.needed()) return;
        this.connect().catch(() => {});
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

  // A machine's signed roster head, as it sent it: the device verifies it against its pin.
  onRosterAck(fn: (m: RosterAckMessage) => void): () => void {
    this.rosterAcks.add(fn);
    return () => {
      this.rosterAcks.delete(fn);
    };
  }

  onSecret(key: string, fn: (m: SecretResult) => void): () => void {
    this.bySecret.set(key, fn);
    return () => {
      if (this.bySecret.get(key) === fn) this.bySecret.delete(key);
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

  close(): void {
    this.shut = true;
    if (this.reopenTimer !== null) clearTimeout(this.reopenTimer);
    this.reopenTimer = null;
    this.ws?.close();
  }
}
