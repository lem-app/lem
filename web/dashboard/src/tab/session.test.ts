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

// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { TabSessionRequest } from '@/api/types';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { Landing } from './address';
import { CLEAR_MARK } from './clear';
import type { TabConfig } from './config';
import { FakeLocks, FakeTabCp } from './fake-cp';
import { binding, codeHash, newKey, publicJwk, sign, signedString, thumbprint } from './keys';
import { dashboardTabUrl, land, startOpen } from './open';
import { TabSession, type Locks } from './session';
import { TabApi } from './api';
import { FAILED_TEXT, TabShell, failedText } from './shell';
import { keepPending, MemoryTabStore, PENDING_MS, type PendingOpen } from './store';

const ORIGIN = 'https://tabcdefghijklmnopqrst.u.lem.test';
const CP = 'https://app.lem.test';
const cfg: TabConfig = {
  cpOrigin: CP,
  suffix: 'u.lem.test',
  port: '',
  build: '0123456789ab',
  origin: ORIGIN,
  core: 'abcdefghijklmnopqrst',
  label: 'tabcdefghijklmnopqrst',
};

class MemStorage {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

function world() {
  const cp = new FakeTabCp(ORIGIN);
  const store = new MemoryTabStore();
  const locks = new FakeLocks() as unknown as Locks;
  const session = new TabSession({ origin: ORIGIN, api: cp, store, locks });
  return { cp, api: cp, store, locks, session };
}

/** The fragment the bounce sends, read back. */
function fragmentOf(url: string): Record<string, string> {
  const u = new URL(url);
  return Object.fromEntries(
    u.hash
      .slice(1)
      .split('&')
      .map((p) => p.split('=') as [string, string]),
  );
}

/** A whole open: start, the dashboard's mint, the land. */
async function opened(w: ReturnType<typeof world>, path: string | null = null) {
  const url = await startOpen(w.store, { cpOrigin: CP, label: cfg.label, path, w: null, now: Date.now() });
  const f = fragmentOf(url);
  const code = w.cp.mint(f.b ?? '');
  const r = await land({ origin: ORIGIN, ...w, now: Date.now() }, f.i ?? null, code);
  return { url, f, code, r };
}

describe('keys and signed strings (ADR-0014 §5.2)', () => {
  it('[secure] refuses a field that holds LF, which would make two strings sign alike', () => {
    expect(() => signedString('token', ORIGIN, ['a\nb'])).toThrow();
    expect(signedString('connect', ORIGIN, ['n', 'fp', 'auto'])).toBe(
      `lem-tab/1 connect\n${ORIGIN}\nn\nfp\nauto`,
    );
  });

  it('[secure] makes a key whose private half cannot be exported, and P1363 signatures', async () => {
    const k = await newKey();
    expect(k.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('jwk', k.privateKey)).rejects.toThrow();
    const sig = await sign(k.privateKey, 'token', ORIGIN, ['n']);
    expect(decodeBase64Url(sig)).toHaveLength(64);
    const jwk = await publicJwk(k.publicKey);
    expect(Object.keys(jwk).sort()).toEqual(['crv', 'kty', 'x', 'y']);
  });

  it('thumbprints as RFC 7638 and binds as SHA-256(o ‖ jkt)', async () => {
    const jwk = await publicJwk((await newKey()).publicKey);
    const canon = `{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`;
    const want = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canon)));
    expect(encodeBase64Url(await thumbprint(jwk))).toBe(encodeBase64Url(want));
    const o = encodeBase64Url(new Uint8Array(32).fill(1));
    const jkt = encodeBase64Url(want);
    const m = new Uint8Array(64);
    m.set(new Uint8Array(32).fill(1), 0);
    m.set(want, 32);
    expect(await binding(o, jkt)).toBe(
      encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', m))),
    );
  });
});

describe('the pending opens (§4.2 step 2)', () => {
  it('keeps at most 16, each for 300 s', () => {
    const p = (i: number, time: number) => ({ i: String(i), time }) as unknown as PendingOpen;
    const list = Array.from({ length: 20 }, (_, i) => p(i, 1000 + i));
    expect(keepPending(list, 1020).map((x) => x.i)).toEqual(
      Array.from({ length: 16 }, (_, i) => String(19 - i)),
    );
    expect(keepPending([p(1, 0)], PENDING_MS)).toEqual([]);
  });
});

describe('an open (§4.2)', () => {
  it('[secure] bounces with exactly i, b and w, and keeps o and the key at home', async () => {
    const w = world();
    const url = await startOpen(w.store, {
      cpOrigin: CP,
      label: cfg.label,
      path: '/x',
      w: 'AAAAAAAAAAAAAAAAAAAAAA',
      now: 1,
    });
    expect(url.startsWith(`${CP}/tab/${cfg.label}#`)).toBe(true);
    const f = fragmentOf(url);
    expect(Object.keys(f).sort()).toEqual(['b', 'i', 'w']);
    const rec = [...w.store.pending.values()][0];
    expect(rec?.path).toBe('/x');
    expect(url).not.toContain(rec?.o ?? '-');
    expect(f.b).toBe(await binding(rec?.o ?? '', rec?.jkt ?? ''));
    expect(() => dashboardTabUrl(CP, 'aabcdefghijklmnopqrst', 'i', 'b', null)).toThrow();
  });

  it("bounces in the form the dashboard's /tab/<label> takes", async () => {
    // The dashboard's parser (lib/own-tab.ts, ADR-0014 step 5): i, b and w
    // only, in that order, no encoding, the fragment at most 160 chars.
    const ID16 = /^[A-Za-z0-9_-]{21}[AQgw]$/;
    const B32 = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
    for (const wv of [null, 'AAAAAAAAAAAAAAAAAAAAAw']) {
      const url = await startOpen(world().store, {
        cpOrigin: CP,
        label: cfg.label,
        path: null,
        w: wv,
        now: 1,
      });
      const hash = new URL(url).hash.slice(1);
      expect(hash.length).toBeLessThanOrEqual(160);
      const parts = hash.split('&').map((p) => p.split('='));
      expect(parts.map(([k]) => k)).toEqual(wv === null ? ['i', 'b'] : ['i', 'b', 'w']);
      expect(ID16.test(parts[0]?.[1] ?? '')).toBe(true);
      expect(B32.test(parts[1]?.[1] ?? '')).toBe(true);
      if (wv !== null) expect(parts[2]?.[1]).toBe(wv);
    }
  });

  it('exchanges the code under the exclusive lock, then makes the key current', async () => {
    const w = world();
    const { r, code } = await opened(w, '/deep?x=1');
    expect(r).toEqual({ state: 'live', path: '/deep?x=1' });
    const cur = await w.store.current();
    expect(cur?.jkt).toBe(w.cp.row?.current);
    const req = w.cp.calls.find((c) => c.route === 'session')?.body as Extract<
      TabSessionRequest,
      { o: string }
    >;
    expect(Object.keys(req).sort()).toEqual(['code', 'jwk', 'o', 'sig']);
    expect(req.code).toBe(code);
    expect(await codeHash(code)).toHaveLength(43);
    expect(w.store.pending.size).toBe(0);
  });

  it('[secure] burns a code that lands with no record, before anything else', async () => {
    const w = world();
    const code = w.cp.mint('x');
    const r = await land({ origin: ORIGIN, ...w, now: Date.now() }, 'AAAAAAAAAAAAAAAAAAAAAA', code);
    expect(r).toEqual({ state: 'no_record' });
    expect(w.cp.calls).toEqual([{ route: 'session', body: { code } }]);
    expect(w.cp.codes.get(code)?.spent).toBe(true);
    expect(await w.store.current()).toBe(null);
  });

  it("[secure] burns a code for another open's record, and that record is not used", async () => {
    const w = world();
    await startOpen(w.store, { cpOrigin: CP, label: cfg.label, path: null, w: null, now: Date.now() });
    const mine = [...w.store.pending.keys()][0] ?? '';
    // Mallory's code, bound to her own o and key, sent to the victim's
    // window under another i.
    const code = w.cp.mint('mallory-binding');
    const r = await land({ origin: ORIGIN, ...w, now: Date.now() }, 'BBBBBBBBBBBBBBBBBBBBBA', code);
    expect(r.state).toBe('no_record');
    expect(w.cp.codes.get(code)?.spent).toBe(true);
    expect(w.store.pending.has(mine)).toBe(true);
    // And under the victim's own i: the binding is not hers, refused.
    const r2 = await land({ origin: ORIGIN, ...w, now: Date.now() }, mine, w.cp.mint('mallory-binding'));
    expect(r2.state).toBe('refused');
    expect(await w.store.current()).toBe(null);
  });

  it('[secure] burns a code the fragment carried with no open ID', async () => {
    const w = world();
    const code = w.cp.mint('x');
    expect((await land({ origin: ORIGIN, ...w, now: Date.now() }, null, code)).state).toBe('no_record');
    expect(w.cp.codes.get(code)?.spent).toBe(true);
  });
});

describe('the tab session (§5.2, §8)', () => {
  it('signs a token request over a fresh nonce and keeps the token in memory only', async () => {
    const w = world();
    await opened(w);
    const s = new TabSession({ origin: ORIGIN, api: w.cp, store: w.store, locks: w.locks });
    expect(await s.refresh()).toEqual({ state: 'live' });
    const t = await s.readToken();
    expect(w.cp.tokens.has(t)).toBe(true);
  });

  it('asks for another nonce when one was spent (409 conflict)', async () => {
    const w = world();
    await opened(w);
    const nonce = w.cp.nonce.bind(w.cp);
    let first = true;
    vi.spyOn(w.cp, 'nonce').mockImplementation(async () => {
      if (!first) return nonce();
      first = false;
      return { nonce: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
    });
    const s = new TabSession({ origin: ORIGIN, api: w.cp, store: w.store, locks: w.locks });
    expect(await s.refresh()).toEqual({ state: 'live' });
  });

  it('[secure] rekeyed asks again with the current key, and with the same key ends rekeyed', async () => {
    const w = world();
    await opened(w);
    // Another window's open re-keys the row; this page's current record
    // still names the first key, so the token says rekeyed...
    const first = await w.store.current();
    await opened(w);
    const second = await w.store.current();
    expect(second?.jkt).not.toBe(first?.jkt);
    // ... read again: the record names the second key now, so it is live.
    const s = new TabSession({ origin: ORIGIN, api: w.cp, store: w.store, locks: w.locks });
    expect(await s.refresh()).toEqual({ state: 'live' });
    // A record left naming the superseded key: rekeyed, once read again.
    if (first !== null) await w.store.setCurrent(first);
    const s2 = new TabSession({ origin: ORIGIN, api: w.cp, store: w.store, locks: w.locks });
    const before = w.cp.calls.filter((c) => c.route === 'token').length;
    expect(await s2.refresh()).toEqual({ state: 'rekeyed' });
    // Asked once: the same key is not asked again.
    expect(w.cp.calls.filter((c) => c.route === 'token').length - before).toBe(1);
  });

  it('[secure] a key no tab session held is unknown; no current record is none', async () => {
    const w = world();
    const s = new TabSession({ origin: ORIGIN, api: w.cp, store: w.store, locks: w.locks });
    expect(await s.refresh()).toEqual({ state: 'none' });
    const w2 = world();
    await opened(w2);
    w2.cp.row = null;
    const s2 = new TabSession({ origin: ORIGIN, api: w2.cp, store: w2.store, locks: w2.locks });
    expect(await s2.refresh()).toEqual({ state: 'unknown' });
  });

  it('[secure] connect and revoke carry a fresh signature, never the read token', async () => {
    const w = world();
    await opened(w);
    const s = new TabSession({ origin: ORIGIN, api: w.cp, store: w.store, locks: w.locks });
    await s.refresh();
    const token = await s.readToken();
    await expect(
      s.createConnection({ user_id: 'u', machine_id: 'm', resource: 'r', fp_b: 'fp', transport: 'auto' }),
    ).rejects.toBeInstanceOf(ProblemError);
    await s.revoke('shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1');
    const sent = w.cp.calls.filter((c) => c.route === 'connect' || c.route === 'revoke');
    expect(sent).toHaveLength(2);
    for (const c of sent) {
      expect(JSON.stringify(c.body)).not.toContain(token);
      expect(Object.keys(c.body as object)).toEqual(expect.arrayContaining(['nonce', 'jkt', 'sig']));
    }
  });
});

describe('the end of a tab session (§8)', () => {
  async function ended(
    state: 'signed_out' | 'expired' | 'share_ended' | 'gone' | 'replaced' | 'unknown',
    kind: 'terminal' | 'app' = 'app',
  ) {
    const w = world();
    await opened(w);
    const cur = await w.store.current();
    if (cur !== null) await w.store.setKind(cur.jkt, kind);
    if (state === 'unknown') w.cp.row = null;
    else w.cp.end(state);
    const storage = new MemStorage();
    const clear = vi.fn(async () => true);
    const go = vi.fn();
    const landing: Landing = { kind: 'front' };
    const shell = new TabShell({
      cfg,
      landing,
      store: w.store,
      api: w.cp,
      locks: w.locks,
      storage: storage as unknown as Storage,
      go,
      clear,
    });
    await shell.run();
    await vi.waitFor(() => expect(shell.screen.s === 'ended' || go.mock.calls.length > 0).toBe(true));
    return { shell, clear, go, storage, w };
  }

  it('[secure] signed_out clears the app before it says so, and the mark goes once cleared', async () => {
    const { shell, clear, storage } = await ended('signed_out');
    expect(clear).toHaveBeenCalledWith({ user_id: '', core: cfg.core }, cfg.suffix, cfg.port);
    expect(shell.screen).toEqual({ s: 'ended', end: { state: 'signed_out' } });
    expect(storage.getItem(CLEAR_MARK)).toBe(null);
  });

  it('[secure] a clear that did not finish stays owed, and runs first at the next load', async () => {
    const w = world();
    await opened(w);
    w.cp.end('signed_out');
    const storage = new MemStorage();
    const failing = vi.fn(async () => false);
    const s1 = new TabShell({
      cfg,
      landing: { kind: 'front' },
      store: w.store,
      api: w.cp,
      locks: w.locks,
      storage: storage as unknown as Storage,
      go: vi.fn(),
      clear: failing,
    });
    await s1.run();
    await vi.waitFor(() => expect(s1.screen.s).toBe('ended'));
    expect(storage.getItem(CLEAR_MARK)).toBe('1');
    const order: string[] = [];
    const ok = vi.fn(async () => {
      order.push('clear');
      return true;
    });
    const nonce = w.cp.nonce.bind(w.cp);
    vi.spyOn(w.cp, 'nonce').mockImplementation(() => {
      order.push('nonce');
      return nonce();
    });
    const s2 = new TabShell({
      cfg,
      landing: { kind: 'front' },
      store: w.store,
      api: w.cp,
      locks: w.locks,
      storage: storage as unknown as Storage,
      go: vi.fn(),
      clear: ok,
    });
    await s2.run();
    expect(order[0]).toBe('clear');
  });

  it('[secure] expired, gone and replaced keep the app data', async () => {
    for (const st of ['expired', 'gone', 'replaced'] as const) {
      const { shell, clear, storage } = await ended(st);
      expect(clear).not.toHaveBeenCalled();
      expect(storage.getItem(CLEAR_MARK)).toBe(null);
      expect(shell.screen).toEqual({ s: 'ended', end: { state: st } });
    }
  });

  it('[secure] share_ended clears; a terminal has nothing to clear', async () => {
    expect((await ended('share_ended')).clear).toHaveBeenCalled();
    expect((await ended('share_ended', 'terminal')).clear).not.toHaveBeenCalled();
  });

  it('[secure] an unknown key clears, is forgotten, and the tab opens again', async () => {
    const { clear, go, w } = await ended('unknown');
    expect(clear).toHaveBeenCalled();
    expect(await w.store.current()).toBe(null);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('[secure] rekeyed never clears: it opens again', async () => {
    const w = world();
    await opened(w);
    const first = await w.store.current();
    await opened(w);
    if (first !== null) await w.store.setCurrent(first);
    const clear = vi.fn(async () => true);
    const go = vi.fn();
    const shell = new TabShell({
      cfg,
      landing: { kind: 'deep', path: '/p' },
      store: w.store,
      api: w.cp,
      locks: w.locks,
      storage: new MemStorage() as unknown as Storage,
      go,
      clear,
    });
    await shell.run();
    await vi.waitFor(() => expect(go).toHaveBeenCalled());
    expect(clear).not.toHaveBeenCalled();
    // The new open keeps the path for the interstitial.
    expect([...w.store.pending.values()].some((p) => p.path === '/p')).toBe(true);
  });

  it('a load with no current record opens, keeping its path', async () => {
    const w = world();
    const go = vi.fn();
    const shell = new TabShell({
      cfg,
      landing: { kind: 'deep', path: '/a?b' },
      store: w.store,
      api: w.cp,
      locks: w.locks,
      storage: null,
      go,
    });
    await shell.run();
    expect(go).toHaveBeenCalledTimes(1);
    expect(String(go.mock.calls[0]?.[0])).toMatch(
      /^https:\/\/app\.lem\.test\/tab\/tabcdefghijklmnopqrst#i=[A-Za-z0-9_-]{22}&b=[A-Za-z0-9_-]{43}$/,
    );
    expect([...w.store.pending.values()][0]?.path).toBe('/a?b');
  });
});

describe('a limit (§5.2)', () => {
  const answer = (body: string) => () =>
    Promise.resolve(new Response(body, { status: 429, headers: { 'Retry-After': '30' } }));
  const limited = {
    type: 'about:blank',
    title: 'Too many requests',
    status: 429,
    code: 'rate_limited',
  } as const;

  it("says whose limit it was: this browser's, or the network's", async () => {
    const own = await new TabApi(answer(JSON.stringify(limited))).nonce().catch((e: unknown) => e);
    expect(own).toBeInstanceOf(ProblemError);
    expect(failedText(own)).toBe(FAILED_TEXT.limited);
    expect(failedText(new ProblemError({ ...limited, scope: 'network' }))).toBe(FAILED_TEXT.limitedNetwork);
  });

  it('takes a 429 whose body this contract does not know as a limit, never the network', async () => {
    const e = await new TabApi(answer('{"code":"rate_limited","scope":"network","x":1}'))
      .nonce()
      .catch((x: unknown) => x);
    expect(failedText(e)).toBe(FAILED_TEXT.limited);
    const other = await new TabApi(() => Promise.resolve(new Response('nope', { status: 500 })))
      .nonce()
      .catch((x: unknown) => x);
    expect(failedText(other)).toBe(FAILED_TEXT.network);
  });
});
