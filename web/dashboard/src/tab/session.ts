// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Whatever creates or extends access carries a fresh signature over a nonce the control plane
// issued once; a read token serves reads only.
// Signing runs under lem-tab-exchange held shared, so an exchange (exclusive) never runs between
// another tab's read and its request.
// Nothing here is ever posted to a frame.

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
import { BrowserRun } from './run';
import type { CurrentKey, TabStore } from './store';

export const EXCHANGE_LOCK = 'lem-tab-exchange';
export const RENEW_BEFORE_MS = 30_000;
// Every other window of this host queues behind a holder, so none may hold it across an unbounded
// wait.
export const LOCK_HOLD_MS = 15_000;

export type Ended = Exclude<TabEnd, 'rekeyed'>;
export type Outcome =
  { state: 'live' } | { state: Ended } | { state: 'rekeyed' } | { state: 'unknown' } | { state: 'none' };
export type End = Exclude<Outcome, { state: 'live' }>;

export interface Locks {
  request(name: string, options: { mode: LockMode }, fn: () => Promise<unknown>): Promise<unknown>;
}

export class LockHeldTooLong extends Error {
  constructor() {
    super('lem-tab-exchange held too long');
    this.name = 'LockHeldTooLong';
  }
}

// fn is not stopped when the bound lets go: it asks held() before any write only the lock's holder
// may make.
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
  origin: string;
  api: TabApiLike;
  store: TabStore;
  locks: Locks;
  now?: () => number;
}

export class SessionOver extends Error {
  constructor(readonly end: End) {
    super('This tab is no longer signed in.');
    this.name = 'SessionOver';
  }
}

const unauthenticated = (): ProblemError =>
  new ProblemError({ type: 'about:blank', title: 'Signed out', status: 401, code: 'unauthenticated' });

export class TabSession {
  readonly run = new BrowserRun();
  private token: { value: string; until: number } | null = null;
  private refreshing: Promise<Outcome> | null = null;
  private over: End | null = null;
  private made: { cid: string; jkt: string } | null = null;
  private readonly ends = new Set<(e: End) => void>();
  private readonly now: () => number;

  constructor(private readonly d: TabSessionDeps) {
    this.now = d.now ?? Date.now;
  }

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

  take(r: TabTokenResponse): Outcome {
    if (r.state === 'live') {
      this.token = { value: r.token, until: this.now() + r.expires_in * 1000 };
      return { state: 'live' };
    }
    if (r.state === 'rekeyed') return { state: 'rekeyed' };
    return this.end({ state: r.state });
  }

  private withCurrent<T>(fn: (cur: CurrentKey) => Promise<T>): Promise<T> {
    return locked(this.d.locks, 'shared', async () => {
      const cur = await this.d.store.current();
      if (cur === null) throw new SessionOver({ state: 'none' });
      return fn(cur);
    });
  }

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
          (nonce, jkt, sig) => this.d.api.token(this.run.with({ nonce, jkt, sig })),
        );
      } catch (e) {
        if (e instanceof SessionOver) return this.end(e.end);
        // Only the token route's own unknown_key clears; any other not_found (own tabs switched
        // off) clears nothing.
        if (e instanceof ProblemError && e.problem.code === 'unknown_key')
          return this.end({ state: 'unknown' });
        throw e;
      }
      const out = this.take(r.value);
      if (out.state !== 'rekeyed') return out;
      // Another window's open made another key current: ask with it. The same key again: this one
      // was superseded.
      const cur = await this.d.store.current();
      if (cur === null) return this.end({ state: 'none' });
      if (cur.jkt === r.jkt) return this.end({ state: 'rekeyed' });
    }
    return this.end({ state: 'rekeyed' });
  }

  async readToken(): Promise<string> {
    const t = this.token;
    if (t !== null && t.until - this.now() > RENEW_BEFORE_MS) return t.value;
    const out = await this.refresh();
    if (out.state !== 'live' || this.token === null) throw unauthenticated();
    return this.token.value;
  }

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

  private async refused(e: unknown): Promise<never> {
    if (e instanceof ProblemError && e.problem.code === 'not_found') await this.refresh().catch(() => {});
    throw e;
  }

  // The user, machine, resource and share come from the tab session, not this request.
  async createConnection(req: ConnectionCreateRequest): Promise<ConnectionCreateResponse> {
    try {
      // replaces is signed after transport: the CP checks the same line.
      const replaces = req.replaces;
      const r = await this.signed(
        'connect',
        (n) =>
          replaces === undefined ? [n, req.fp_b, req.transport] : [n, req.fp_b, req.transport, replaces],
        (nonce, jkt, sig) =>
          this.d.api.connect(
            this.run.with({
              fp_b: req.fp_b,
              transport: req.transport,
              ...(replaces === undefined ? {} : { replaces }),
              nonce,
              jkt,
              sig,
            }),
          ),
      );
      this.made = { cid: r.value.cid, jkt: r.jkt };
      return r.value;
    } catch (e) {
      return this.refused(e);
    }
  }

  // Another window's open made its own key current, and the control plane dropped what was made
  // under the one before.
  async superseded(cid: string): Promise<boolean> {
    const made = this.made;
    if (made?.cid !== cid) return false;
    return locked(this.d.locks, 'shared', async () => {
      const cur = await this.d.store.current();
      return cur !== null && cur.jkt !== made.jkt;
    });
  }

  async revoke(shareId: string): Promise<void> {
    try {
      await this.signed(
        'revoke',
        (n) => [n, shareId],
        (nonce, jkt, sig) => this.d.api.revoke(shareId, this.run.with({ nonce, jkt, sig })),
      );
    } catch (e) {
      await this.refused(e);
    }
  }

  socketAuth(nonce: string): Promise<{ jkt: string; sig: string; run?: string }> {
    return this.withCurrent(async (cur) =>
      this.run.with({ jkt: cur.jkt, sig: await sign(cur.key, 'socket', this.d.origin, [nonce]) }),
    );
  }

  connectionApi(machineId: string): ConnectionApi {
    return {
      createConnection: (req) => this.createConnection(req),
      superseded: (cid) => this.superseded(cid),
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
