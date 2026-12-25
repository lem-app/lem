// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * Tests only: the tab API as the control plane answers it
 * (internal/cp/live/tabs.go), in memory, signatures verified with WebCrypto
 * as the CP verifies them. Never imported by the shell.
 */

import { ProblemError } from '@/api/client';
import type {
  ConnectionCreateResponse,
  PresenceResponse,
  ProblemCode,
  TabConnectionCreateRequest,
  TabEnd,
  TabJwk,
  TabMeResponse,
  TabNonceResponse,
  TabRevokeRequest,
  TabSessionRequest,
  TabTokenRequest,
  TabTokenResponse,
} from '@/api/types';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { TabApiLike } from './api';
import { binding, codeHash, randomB64, signedString, thumbprint, type Purpose } from './keys';

const problem = (status: number, code: ProblemCode) =>
  new ProblemError({ type: 'about:blank', title: code, status, code });

interface Row {
  keys: Map<string, CryptoKey>;
  current: string;
  state: Exclude<TabEnd, 'rekeyed'> | 'live';
  run: string | undefined;
}

export class FakeTabCp implements TabApiLike {
  readonly calls: { route: string; body: unknown }[] = [];
  readonly codes = new Map<string, { b: string; spent: boolean }>();
  readonly nonces = new Set<string>();
  // Of the sign-in the browser is in now, and of those before it.
  row: Row | null = null;
  private earlier: Row[] = [];
  // Whether the person trusts the browser they signed in with.
  short = false;
  tokens = new Set<string>();
  meBody: TabMeResponse = {
    user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
    owner_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
    machine_id: 'm_alpha',
    resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA',
    kind: 'terminal',
    account_name: 'Account',
    copy: 'ask',
  };

  constructor(readonly origin: string) {}

  /** What the dashboard's POST /v1/tabs would mint for binding b. */
  mint(b: string): string {
    const code = randomB64(32);
    this.codes.set(code, { b, spent: false });
    return code;
  }

  private rowOf(jkt: string): Row | undefined {
    return [this.row, ...this.earlier].find((r) => r?.keys.has(jkt)) ?? undefined;
  }

  private async verify(jkt: string, purpose: Purpose, fields: string[], sig: string): Promise<boolean> {
    const key = this.rowOf(jkt)?.keys.get(jkt);
    if (key === undefined) return false;
    return crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      decodeBase64Url(sig),
      new TextEncoder().encode(signedString(purpose, this.origin, fields)),
    );
  }

  private otherRun(row: Row | undefined, run: string | undefined): boolean {
    return this.short && (run === undefined || run !== row?.run);
  }

  private spend(nonce: string): void {
    if (!this.nonces.delete(nonce)) throw problem(409, 'conflict');
  }

  private issue(): TabTokenResponse {
    const t = randomB64(32);
    this.tokens.add(t);
    return { state: 'live', token: t, expires_in: 300 };
  }

  nonce(): Promise<TabNonceResponse> {
    this.calls.push({ route: 'nonce', body: null });
    const n = randomB64(32);
    this.nonces.add(n);
    return Promise.resolve({ nonce: n });
  }

  async session(req: TabSessionRequest): Promise<TabTokenResponse> {
    this.calls.push({ route: 'session', body: req });
    const c = this.codes.get(req.code);
    if (c === undefined || c.spent) throw problem(404, 'not_found');
    c.spent = true;
    if (!('o' in req)) throw problem(404, 'not_found');
    const jkt = encodeBase64Url(await thumbprint(req.jwk));
    if ((await binding(req.o, jkt)) !== c.b) throw problem(404, 'not_found');
    const pub = await importJwk(req.jwk);
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pub,
      decodeBase64Url(req.sig),
      new TextEncoder().encode(signedString('session', this.origin, [await codeHash(req.code)])),
    );
    if (!ok) throw problem(404, 'not_found');
    if (this.short && req.run === undefined) throw problem(404, 'not_found');
    const was = this.row?.state === 'live' ? this.row : null;
    if (was === null && this.row !== null) this.earlier.push(this.row);
    this.row = was ?? { keys: new Map(), current: jkt, state: 'live', run: req.run };
    this.row.keys.set(jkt, pub);
    const from = was?.current;
    this.row.current = jkt;
    this.row.run = req.run;
    return { ...this.issue(), ...(from === undefined ? {} : { rekeyed_from: from }) };
  }

  async token(req: TabTokenRequest): Promise<TabTokenResponse> {
    this.calls.push({ route: 'token', body: req });
    this.spend(req.nonce);
    // A key no row holds: the token route's own code; a held key's
    // signature that does not verify: the uniform not_found.
    const row = this.rowOf(req.jkt);
    if (row === undefined) throw problem(404, 'unknown_key');
    if (!(await this.verify(req.jkt, 'token', [req.nonce], req.sig))) throw problem(404, 'not_found');
    if (row.current !== req.jkt) return { state: 'rekeyed' };
    if (row.state !== 'live') return { state: row.state };
    if (this.otherRun(row, req.run)) return { state: 'signed_out' };
    return this.issue();
  }

  private check(token: string): void {
    if (!this.tokens.has(token)) throw problem(401, 'unauthenticated');
  }

  me(token: string): Promise<TabMeResponse> {
    this.calls.push({ route: 'me', body: null });
    this.check(token);
    return Promise.resolve(this.meBody);
  }

  presence(token: string): Promise<PresenceResponse> {
    this.calls.push({ route: 'presence', body: null });
    this.check(token);
    return Promise.resolve({ online: true, attached_by: [] });
  }

  async connect(req: TabConnectionCreateRequest): Promise<ConnectionCreateResponse> {
    this.calls.push({ route: 'connect', body: req });
    this.spend(req.nonce);
    const fields = [
      req.nonce,
      req.fp_b,
      req.transport,
      ...(req.replaces === undefined ? [] : [req.replaces]),
    ];
    if (
      this.otherRun(this.rowOf(req.jkt), req.run) ||
      !(await this.verify(req.jkt, 'connect', fields, req.sig))
    )
      throw problem(404, 'not_found');
    throw problem(503, 'unavailable');
  }

  async revoke(shareId: string, req: TabRevokeRequest): Promise<void> {
    this.calls.push({ route: 'revoke', body: { shareId, ...req } });
    this.spend(req.nonce);
    if (
      this.otherRun(this.rowOf(req.jkt), req.run) ||
      !(await this.verify(req.jkt, 'revoke', [req.nonce, shareId], req.sig))
    )
      throw problem(404, 'not_found');
  }

  /** The cookie is gone and someone signs in again: the last sign-in's row stays as it is. */
  nextSignIn(): void {
    if (this.row !== null) this.earlier.push(this.row);
    this.row = null;
  }

  /** The row ends. */
  end(state: Exclude<TabEnd, 'rekeyed'>): void {
    if (this.row !== null) this.row.state = state;
    this.tokens.clear();
  }
}

export function importJwk(jwk: TabJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey('jwk', { ...jwk }, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
}

/** Web Locks in memory: shared holders together, exclusive alone. */
export class FakeLocks {
  readonly held: ('shared' | 'exclusive')[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  request(name: string, opts: { mode?: LockMode }, fn: () => Promise<unknown>): Promise<unknown> {
    void name;
    const mode = opts.mode ?? 'exclusive';
    const run = async () => {
      this.held.push(mode);
      try {
        return await fn();
      } finally {
        this.held.pop();
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
}
