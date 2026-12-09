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
 * The tab session, as the shell holds it (ADR-0014 §5): the current key in
 * lem-tab, and a read token in this page's memory only.
 *
 * Rule (§5.2): whatever creates or extends access (a connection, the
 * signaling socket, Stop sharing) carries a fresh signature by the current
 * key over a nonce the control plane issued once; a read token serves reads
 * only (me, presence). Every signature is made while holding the Web Lock
 * lem-tab-exchange shared, around reading the current record, signing and
 * sending, so an exchange (which holds it exclusively) never runs between
 * another tab's read and its request (§4.1).
 *
 * Nothing here is ever posted to a frame: the frame gets init and the
 * connection messages the driver builds (runtime/connection.ts), none of
 * which carries the token, a key, a signature, a nonce or an open's secret.
 *
 * What a token request can answer (§8), each the page's end but live:
 *   none      no current record: never opened here, or lem-tab gone
 *   unknown   a key no tab session has held (its row long deleted): clears.
 *             Only the token route's own unknown_key says so; any other 404
 *             (own tabs switched off answers not_found to every route, the
 *             nonce route included; a signature that no longer verifies) is
 *             a failure that clears nothing (PR #252 review, S2-2)
 *   rekeyed   the current record names a key a later open superseded (the
 *             window that opened closed between its exchange and its
 *             write): never clears; a new open
 *   signed_out, expired, share_ended, gone, replaced   the row's end
 */

import { ProblemError } from '@/api/client';
import type {
  ConnectionCreateRequest,
  ConnectionCreateResponse,
  MachineListResponse,
  PresenceResponse,
  TabEnd,
  TabMeResponse,
  TabTokenResponse,
} from '@/api/types';
import type { ConnectionApi } from '@/runtime/connection';
import type { TabApiLike } from './api';
import { sign, type Purpose } from './keys';
import type { CurrentKey, TabStore } from './store';

export const EXCHANGE_LOCK = 'lem-tab-exchange';
/** A token this close to its end is renewed before use. */
export const RENEW_BEFORE_MS = 30_000;
/** The longest the lock is ever held by one holder: past it, it is let go
 * and the holder fails, whatever it still waits for (a request is cut at
 * TAB_FETCH_MS, tab/api.ts). Every other window of this host queues behind
 * a holder, so none may hold it across an unbounded wait (S3-2). */
export const LOCK_HOLD_MS = 15_000;

export type Ended = Exclude<TabEnd, 'rekeyed'>;
export type Outcome =
  | { state: 'live' }
  | { state: Ended }
  | { state: 'rekeyed' }
  | { state: 'unknown' }
  | { state: 'none' };
export type End = Exclude<Outcome, { state: 'live' }>;

/** What the shell asks of navigator.locks (tests: a fake). */
export interface Locks {
  request(name: string, options: { mode: LockMode }, fn: () => Promise<unknown>): Promise<unknown>;
}

/** The lock was let go at LOCK_HOLD_MS with its holder still waiting. */
export class LockHeldTooLong extends Error {
  constructor() {
    super('lem-tab-exchange held too long');
    this.name = 'LockHeldTooLong';
  }
}

/** fn while holding lem-tab-exchange in mode, at most LOCK_HOLD_MS; its
 * result (the lock manager resolves with the callback's, and lets the lock
 * go when that settles). fn is not stopped when the bound lets go, so it
 * asks held() before any write only the lock's holder may make (N1). */
export function locked<T>(locks: Locks, mode: LockMode, fn: (held: () => boolean) => Promise<T>): Promise<T> {
  return locks.request(EXCHANGE_LOCK, { mode }, () => {
    let holding = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        holding = false;
        reject(new LockHeldTooLong());
      }, LOCK_HOLD_MS);
    });
    return Promise.race([fn(() => holding), bound]).finally(() => {
      holding = false;
      clearTimeout(timer);
    });
  }) as Promise<T>;
}

export interface TabSessionDeps {
  /** This page's own t origin, the signed strings' origin line. */
  origin: string;
  api: TabApiLike;
  store: TabStore;
  locks: Locks;
  now?: () => number;
}

/** The session is over for this page: nothing more is asked. */
export class SessionOver extends Error {
  constructor(readonly end: End) {
    super('This tab is no longer signed in.');
    this.name = 'SessionOver';
  }
}

const unauthenticated = (): ProblemError =>
  new ProblemError({ type: 'about:blank', title: 'Signed out', status: 401, code: 'unauthenticated' });

export class TabSession {
  private token: { value: string; until: number } | null = null;
  private refreshing: Promise<Outcome> | null = null;
  private over: End | null = null;
  private readonly ends = new Set<(e: End) => void>();
  private readonly now: () => number;

  constructor(private readonly d: TabSessionDeps) {
    this.now = d.now ?? Date.now;
  }

  /** The page's end, once learned: told once. */
  onEnd(fn: (e: End) => void): () => void {
    this.ends.add(fn);
    return () => this.ends.delete(fn);
  }

  get ended(): End | null {
    return this.over;
  }

  private end(e: End): End {
    if (this.over === null) {
      this.over = e;
      this.token = null;
      for (const fn of [...this.ends]) fn(e);
    }
    return this.over;
  }

  /** The exchange's answer (tab/open.ts), or a token request's. */
  take(r: TabTokenResponse): Outcome {
    if (r.state === 'live') {
      this.token = { value: r.token, until: this.now() + r.expires_in * 1000 };
      return { state: 'live' };
    }
    if (r.state === 'rekeyed') return { state: 'rekeyed' };
    return this.end({ state: r.state });
  }

  /** Under the shared lock: the current record read, then fn (sign, send). */
  private withCurrent<T>(fn: (cur: CurrentKey) => Promise<T>): Promise<T> {
    return locked(this.d.locks, 'shared', async () => {
      const cur = await this.d.store.current();
      if (cur === null) throw new SessionOver({ state: 'none' });
      return fn(cur);
    });
  }

  /** A request signed for purpose over a fresh nonce; a nonce refused as
   * spent or stale (409) is asked for again, twice at most. The jkt it went
   * out under comes back with its answer. */
  private async signed<T>(
    purpose: Purpose,
    fields: (nonce: string) => string[],
    send: (nonce: string, jkt: string, sig: string) => Promise<T>,
  ): Promise<{ value: T; jkt: string }> {
    for (let attempt = 0; ; attempt++) {
      const { nonce } = await this.d.api.nonce();
      try {
        return await this.withCurrent(async (cur) => {
          const sig = await sign(cur.key, purpose, this.d.origin, fields(nonce));
          return { value: await send(nonce, cur.jkt, sig), jkt: cur.jkt };
        });
      } catch (e) {
        if (attempt < 2 && e instanceof ProblemError && e.problem.code === 'conflict') continue;
        throw e;
      }
    }
  }

  /** Asks for a read token (§5.2): live, or why this page's session ended
   * (§8). Asked again at once with the current record's key when it names
   * another than the one a rekeyed went out under. One at a time. */
  refresh(): Promise<Outcome> {
    if (this.over !== null) return Promise.resolve(this.over);
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<Outcome> {
    for (let i = 0; i < 3; i++) {
      let r: { value: TabTokenResponse; jkt: string };
      try {
        r = await this.signed(
          'token',
          (n) => [n],
          (nonce, jkt, sig) => this.d.api.token({ nonce, jkt, sig }),
        );
      } catch (e) {
        if (e instanceof SessionOver) return this.end(e.end);
        // A key no tab session has held (§8 "unknown"): the token route's
        // own code, never a not_found (which clears nothing).
        if (e instanceof ProblemError && e.problem.code === 'unknown_key')
          return this.end({ state: 'unknown' });
        throw e;
      }
      const out = this.take(r.value);
      if (out.state !== 'rekeyed') return out;
      // Another window's open made another key current: ask with it. The
      // same key again: this one was superseded and never made current.
      const cur = await this.d.store.current();
      if (cur === null) return this.end({ state: 'none' });
      if (cur.jkt === r.jkt) return this.end({ state: 'rekeyed' });
    }
    return this.end({ state: 'rekeyed' });
  }

  /** A live read token: the one held, or a new one. */
  async readToken(): Promise<string> {
    const t = this.token;
    if (t !== null && t.until - this.now() > RENEW_BEFORE_MS) return t.value;
    const out = await this.refresh();
    if (out.state !== 'live' || this.token === null) throw unauthenticated();
    return this.token.value;
  }

  /** A read; a token refused (401) is renewed once. */
  private async read<T>(fn: (token: string) => Promise<T>): Promise<T> {
    const t = await this.readToken();
    try {
      return await fn(t);
    } catch (e) {
      if (!(e instanceof ProblemError) || e.problem.code !== 'unauthenticated') throw e;
      if (this.token?.value === t) this.token = null;
      return fn(await this.readToken());
    }
  }

  me(): Promise<TabMeResponse> {
    return this.read((t) => this.d.api.me(t));
  }

  presence(): Promise<PresenceResponse> {
    return this.read((t) => this.d.api.presence(t));
  }

  /** A refusal of something that needed power: the session may have
   * ended, which a token request says (and the page's end handler shows). */
  private async refused(e: unknown): Promise<never> {
    if (e instanceof ProblemError && e.problem.code === 'not_found') await this.refresh().catch(() => {});
    throw e;
  }

  /** connection.create for the tab session's one resource (§5.2): the
   * user, machine, resource and share come from the tab session, not this
   * request. */
  async createConnection(req: ConnectionCreateRequest): Promise<ConnectionCreateResponse> {
    try {
      // replaces, when there is one, is signed after transport (the CP
      // checks the same line).
      const replaces = req.replaces;
      const r = await this.signed(
        'connect',
        (n) =>
          replaces === undefined ? [n, req.fp_b, req.transport] : [n, req.fp_b, req.transport, replaces],
        (nonce, jkt, sig) =>
          this.d.api.connect({
            fp_b: req.fp_b,
            transport: req.transport,
            ...(replaces === undefined ? {} : { replaces }),
            nonce,
            jkt,
            sig,
          }),
      );
      return r.value;
    } catch (e) {
      return this.refused(e);
    }
  }

  /** The owner's Stop sharing (§7.3). */
  async revoke(shareId: string): Promise<void> {
    try {
      await this.signed(
        'revoke',
        (n) => [n, shareId],
        (nonce, jkt, sig) => this.d.api.revoke(shareId, { nonce, jkt, sig }),
      );
    } catch (e) {
      await this.refused(e);
    }
  }

  /** The signaling socket's answer to its challenge (§5.2). */
  socketAuth(nonce: string): Promise<{ jkt: string; sig: string }> {
    return this.withCurrent(async (cur) => ({
      jkt: cur.jkt,
      sig: await sign(cur.key, 'socket', this.d.origin, [nonce]),
    }));
  }

  /** What the connection driver asks of the control plane, on the tab
   * API: a permit, and while signaling is lost, whether the machine is
   * online, which this resource's presence says (machineId is the tab
   * session's machine, for the driver's lookup). */
  connectionApi(machineId: string): ConnectionApi {
    return {
      createConnection: (req) => this.createConnection(req),
      machines: async (): Promise<MachineListResponse> => {
        const p = await this.presence();
        return {
          machines: [
            { machine_id: machineId, alias: '', status: 'active', online: p.online, key_version: 1 },
          ],
        };
      },
      sharedPresence: () => this.presence(),
    };
  }
}
