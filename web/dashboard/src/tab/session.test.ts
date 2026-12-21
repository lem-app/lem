// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { ShareItem, TabSessionRequest, TabShare } from '@/api/types';
import type { Loaded } from '@/app-context';
import { othersType } from '@/components/workspace/AgentOthers';
import { originCore } from '@lem/runtime/lem-label.js';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { LandGrant, Landing } from './address';
import { grantMac, grantMembers, packGrant, rosterBytes } from '@/device/delegation';
import { CLEAR_MARK } from './clear';
import type { TabConfig } from './config';
import { FakeLocks, FakeTabCp } from './fake-cp';
import { binding, codeHash, newKey, publicJwk, sign, signedString, thumbprint } from './keys';
import { dashboardTabUrl, land, startOpen } from './open';
import { TabSession, type Locks } from './session';
import { TabApi, TabLimited, retryAfter } from './api';
import {
  FAILED_TEXT,
  TAB_COPY_ASK_MS,
  TabShell,
  failedText,
  frameOriginFor,
  pathFits,
  othersTypeIn,
  presenceFact,
  sharesFor,
  waitWords,
} from './shell';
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

function fragmentOf(url: string): Record<string, string> {
  const u = new URL(url);
  return Object.fromEntries(
    u.hash
      .slice(1)
      .split('&')
      .map((p) => p.split('=') as [string, string]),
  );
}

async function opened(w: ReturnType<typeof world>, path: string | null = null) {
  const url = await startOpen(w.store, { cpOrigin: CP, label: cfg.label, path, w: null, now: Date.now() });
  const f = fragmentOf(url);
  const code = w.cp.mint(f.b ?? '');
  const r = await land({ origin: ORIGIN, ...w, now: Date.now() }, f.i ?? null, code);
  return { url, f, code, r };
}

describe('keys and signed strings', () => {
  it('refuses a field that holds LF, which would make two strings sign alike', () => {
    expect(() => signedString('token', ORIGIN, ['a\nb'])).toThrow();
    expect(signedString('connect', ORIGIN, ['n', 'fp', 'auto'])).toBe(
      `lem-tab/1 connect\n${ORIGIN}\nn\nfp\nauto`,
    );
  });

  it('makes a key whose private half cannot be exported, and P1363 signatures', async () => {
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

describe('the pending opens', () => {
  it('keeps at most 16, each for 300 s', () => {
    const p = (i: number, time: number) => ({ i: String(i), time }) as unknown as PendingOpen;
    const list = Array.from({ length: 20 }, (_, i) => p(i, 1000 + i));
    expect(keepPending(list, 1020).map((x) => x.i)).toEqual(
      Array.from({ length: 16 }, (_, i) => String(19 - i)),
    );
    expect(keepPending([p(1, 0)], PENDING_MS)).toEqual([]);
  });
});

describe('an open', () => {
  it('bounces with exactly i, b, n and w, and keeps o and the key at home', async () => {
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
    expect(Object.keys(f).sort()).toEqual(['b', 'i', 'n', 'w']);
    const rec = [...w.store.pending.values()][0];
    expect(rec?.path).toBe('/x');
    expect(url).not.toContain(rec?.o ?? '-');
    expect(f.b).toBe(await binding(rec?.o ?? '', rec?.jkt ?? ''));
    // n is kept with the open, to check the grant the dashboard seals with it.
    expect(f.n).toBe(rec?.n);
    expect(decodeBase64Url(f.n ?? '')).toHaveLength(32);
    expect(f.n).not.toBe(rec?.o);
    expect(() => dashboardTabUrl(CP, 'aabcdefghijklmnopqrst', 'i', 'b', 'n', null)).toThrow();
  });

  it("bounces in the form the dashboard's /tab/<label> takes", async () => {
    // The dashboard's parser takes i, b, n and w only, in that order, unencoded,
    // the fragment at most 224 chars.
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
      expect(hash.length).toBeLessThanOrEqual(224);
      const parts = hash.split('&').map((p) => p.split('='));
      expect(parts.map(([k]) => k)).toEqual(wv === null ? ['i', 'b', 'n'] : ['i', 'b', 'n', 'w']);
      expect(ID16.test(parts[0]?.[1] ?? '')).toBe(true);
      expect(B32.test(parts[1]?.[1] ?? '')).toBe(true);
      expect(B32.test(parts[2]?.[1] ?? '')).toBe(true);
      if (wv !== null) expect(parts[3]?.[1]).toBe(wv);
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

  it('burns a code that lands with no record, before anything else', async () => {
    const w = world();
    const code = w.cp.mint('x');
    const r = await land({ origin: ORIGIN, ...w, now: Date.now() }, 'AAAAAAAAAAAAAAAAAAAAAA', code);
    expect(r).toEqual({ state: 'no_record' });
    expect(w.cp.calls).toEqual([{ route: 'session', body: { code } }]);
    expect(w.cp.codes.get(code)?.spent).toBe(true);
    expect(await w.store.current()).toBe(null);
  });

  it("burns a code for another open's record, and that record is not used", async () => {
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

  it('burns a code the fragment carried with no open ID', async () => {
    const w = world();
    const code = w.cp.mint('x');
    expect((await land({ origin: ORIGIN, ...w, now: Date.now() }, null, code)).state).toBe('no_record');
    expect(w.cp.codes.get(code)?.spent).toBe(true);
  });
});

describe("the browser's grant at the land", () => {
  const MACHINE_PUB = encodeBase64Url(new Uint8Array(32).fill(7));
  const fields = {
    sig: new Uint8Array(64).fill(1),
    notAfterMs: 0,
    dk: new Uint8Array(32).fill(2),
    seq: 1,
    head: new Uint8Array(32).fill(3),
    machinePub: MACHINE_PUB,
    keyVersion: 4,
  };
  const ENTRIES = ['{"seq":0}', '{"seq":1}'];
  const members = (s: string): LandGrant => {
    const f = Object.fromEntries(
      s
        .slice(1)
        .split('&')
        .map((p) => p.split('=') as [string, string]),
    );
    return { d: f.d ?? '', r: f.r ?? '', m: f.m ?? '' };
  };
  // The dashboard's side: the grant sealed with the n of the open's fragment, or another.
  async function landWith(
    make: (n: string) => Promise<LandGrant | null>,
  ): Promise<{ w: ReturnType<typeof world>; r: Awaited<ReturnType<typeof land>>; n: string }> {
    const w = world();
    const url = await startOpen(w.store, {
      cpOrigin: CP,
      label: cfg.label,
      path: null,
      w: null,
      now: Date.now(),
    });
    const f = fragmentOf(url);
    const code = w.cp.mint(f.b ?? '');
    const r = await land({ origin: ORIGIN, ...w, now: Date.now() }, f.i ?? null, code, await make(f.n ?? ''));
    return { w, r, n: f.n ?? '' };
  }
  const sealed = (d: Uint8Array, entries: readonly string[]) => (n: string) =>
    grantMembers(d, entries, n).then(members);

  it("a grant sealed with this open's n is kept with the key, o and the public JWK", async () => {
    const { w, r, n } = await landWith(sealed(packGrant(fields), ENTRIES));
    expect(r.state).toBe('live');
    const cur = await w.store.current();
    expect(cur?.grant).toEqual({ ...fields, entries: ENTRIES });
    const req = w.cp.calls.find((c) => c.route === 'session')?.body as Extract<
      TabSessionRequest,
      { o: string }
    >;
    expect(cur?.o).toBe(req.o);
    expect(cur?.jwk).toEqual(req.jwk);
    // n went nowhere but the fragment.
    expect(n).toHaveLength(43);
    expect(JSON.stringify(w.cp.calls)).not.toContain(n);
  });

  it('none without a grant: the key is current, the tab connects to nothing', async () => {
    const { w, r } = await landWith(async () => null);
    expect(r.state).toBe('live');
    const cur = await w.store.current();
    expect(cur).not.toBeNull();
    expect(cur?.grant).toBeUndefined();
  });

  const refused: [string, (n: string) => Promise<LandGrant | null>][] = [
    [
      'sealed with another n',
      async () => sealed(packGrant(fields), ENTRIES)(encodeBase64Url(new Uint8Array(32).fill(9))),
    ],
    [
      'a seal of another d',
      async (n) => ({
        ...(await sealed(packGrant(fields), ENTRIES)(n)),
        d: encodeBase64Url(packGrant({ ...fields, seq: 2 })),
      }),
    ],
    [
      'a seal of another r',
      async (n) => ({
        ...(await sealed(packGrant(fields), ENTRIES)(n)),
        r: encodeBase64Url(rosterBytes(['{"seq":9}'])),
      }),
    ],
    ['no seal', async (n) => ({ ...(await sealed(packGrant(fields), ENTRIES)(n)), m: '' })],
    ['a d of 175 bytes', sealed(packGrant(fields).slice(0, 175), ENTRIES)],
    ['a d of 177 bytes', sealed(new Uint8Array([...packGrant(fields), 0]), ENTRIES)],
    ['r not an array', async (n) => grantSealed(n, packGrant(fields), '{"a":"b"}')],
    ['r of no entries', async (n) => grantSealed(n, packGrant(fields), '[]')],
    ['r holding a number', async (n) => grantSealed(n, packGrant(fields), '["a",1]')],
    ['r not JSON', async (n) => grantSealed(n, packGrant(fields), 'nope')],
    ['r of 33 entries', async (n) => grantSealed(n, packGrant(fields), JSON.stringify(Array(33).fill('a')))],
  ];
  async function grantSealed(n: string, d: Uint8Array, rText: string): Promise<LandGrant> {
    const r = new TextEncoder().encode(rText);
    const m = await grantMac(decodeBase64Url(n), d, r);
    return { d: encodeBase64Url(d), r: encodeBase64Url(r), m: encodeBase64Url(m) };
  }
  for (const [what, make] of refused)
    it(`${what}: no grant is kept, and the session is the tab's as without one`, async () => {
      const { w, r } = await landWith(make);
      expect(r.state).toBe('live');
      const cur = await w.store.current();
      expect(cur).not.toBeNull();
      expect(cur?.grant).toBeUndefined();
    });

  it('a later open replaces the key and with it the grant', async () => {
    const { w } = await landWith(sealed(packGrant(fields), ENTRIES));
    expect((await w.store.current())?.grant).toBeDefined();
    await opened(w);
    expect((await w.store.current())?.grant).toBeUndefined();
  });

  it('a refused exchange keeps nothing, grant or not', async () => {
    const w = world();
    const url = await startOpen(w.store, {
      cpOrigin: CP,
      label: cfg.label,
      path: null,
      w: null,
      now: Date.now(),
    });
    const f = fragmentOf(url);
    const g = await sealed(packGrant(fields), ENTRIES)(f.n ?? '');
    const r = await land(
      { origin: ORIGIN, ...w, now: Date.now() },
      f.i ?? null,
      w.cp.mint('another-binding'),
      g,
    );
    expect(r.state).toBe('refused');
    expect(await w.store.current()).toBeNull();
  });
});

describe('the tab session', () => {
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

  it('rekeyed asks again with the current key, and with the same key ends rekeyed', async () => {
    const w = world();
    await opened(w);
    // Another window's open re-keys the row.
    const first = await w.store.current();
    await opened(w);
    const second = await w.store.current();
    expect(second?.jkt).not.toBe(first?.jkt);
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

  it('a key no tab session held is unknown; no current record is none', async () => {
    const w = world();
    const s = new TabSession({ origin: ORIGIN, api: w.cp, store: w.store, locks: w.locks });
    expect(await s.refresh()).toEqual({ state: 'none' });
    const w2 = world();
    await opened(w2);
    w2.cp.row = null;
    const s2 = new TabSession({ origin: ORIGIN, api: w2.cp, store: w2.store, locks: w2.locks });
    expect(await s2.refresh()).toEqual({ state: 'unknown' });
  });

  it('connect and revoke carry a fresh signature, never the read token', async () => {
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

describe('the end of a tab session', () => {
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

  it('signed_out clears the app before it says so, and the mark goes once cleared', async () => {
    const { shell, clear, storage } = await ended('signed_out');
    expect(clear).toHaveBeenCalledWith({ user_id: '', core: cfg.core }, cfg.suffix, cfg.port);
    expect(shell.screen).toEqual({ s: 'ended', end: { state: 'signed_out' } });
    expect(storage.getItem(CLEAR_MARK)).toBe(null);
  });

  it('a clear that did not finish stays owed, and runs first at the next load', async () => {
    const w = world();
    await opened(w);
    const cur = await w.store.current();
    if (cur !== null) await w.store.setKind(cur.jkt, 'app');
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

  it('expired, gone and replaced keep the app data', async () => {
    for (const st of ['expired', 'gone', 'replaced'] as const) {
      const { shell, clear, storage } = await ended(st);
      expect(clear).not.toHaveBeenCalled();
      expect(storage.getItem(CLEAR_MARK)).toBe(null);
      expect(shell.screen).toEqual({ s: 'ended', end: { state: st } });
    }
  });

  it('share_ended clears; a terminal has nothing to clear', async () => {
    expect((await ended('share_ended')).clear).toHaveBeenCalled();
    expect((await ended('share_ended', 'terminal')).clear).not.toHaveBeenCalled();
  });

  it('an unknown key clears, is forgotten, and the tab opens again', async () => {
    const { clear, go, w } = await ended('unknown');
    expect(clear).toHaveBeenCalled();
    expect(await w.store.current()).toBe(null);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('rekeyed never clears: it opens again', async () => {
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
      /^https:\/\/app\.lem\.test\/tab\/tabcdefghijklmnopqrst#i=[A-Za-z0-9_-]{22}&b=[A-Za-z0-9_-]{43}&n=[A-Za-z0-9_-]{43}$/,
    );
    expect([...w.store.pending.values()][0]?.path).toBe('/a?b');
  });
});

describe('a limit', () => {
  const answer = (body: string) => () =>
    Promise.resolve(new Response(body, { status: 429, headers: { 'Retry-After': '30' } }));
  const limited = {
    type: 'about:blank',
    title: 'Too many requests',
    status: 429,
    code: 'rate_limited',
  } as const;

  it('says whose limit it was, and waits the Retry-After before Try again', async () => {
    const own = await new TabApi(answer(JSON.stringify(limited))).nonce().catch((e: unknown) => e);
    expect(own).toBeInstanceOf(TabLimited);
    expect(failedText(own, 1000)).toEqual({
      text: `${FAILED_TEXT.limited} Try again in 30 seconds.`,
      retryAt: 31_000,
    });
    const net = await new TabApi(answer(JSON.stringify({ ...limited, scope: 'network' })))
      .nonce()
      .catch((e: unknown) => e);
    expect(failedText(net, 0).text).toBe(`${FAILED_TEXT.limitedNetwork} Try again in 30 seconds.`);
    const other = await new TabApi(() => Promise.resolve(new Response('nope', { status: 500 })))
      .nonce()
      .catch((x: unknown) => x);
    expect(failedText(other)).toEqual({ text: FAILED_TEXT.network });
  });

  it('reads Retry-After as seconds or a date, within an hour, and nothing else', () => {
    const h = (v: string) => new Headers({ 'Retry-After': v });
    expect(retryAfter(h('120'))).toBe(120);
    expect(retryAfter(h('99999'))).toBe(3600);
    expect(retryAfter(h('Wed, 21 Oct 2015 07:28:30 GMT'), Date.UTC(2015, 9, 21, 7, 28, 0))).toBe(30);
    expect(retryAfter(h('-1'))).toBe(null);
    expect(retryAfter(h('soon'))).toBe(null);
    expect(retryAfter(new Headers())).toBe(null);
    expect([null, 1, 45, 60, 61, 600].map((s) => waitWords(s))).toEqual([
      'in a minute',
      'in a moment',
      'in 45 seconds',
      'in a minute',
      'in 2 minutes',
      'in 10 minutes',
    ]);
  });
});

describe("the frame's origin", () => {
  const base = {
    user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
    machine_id: 'm_alpha',
    resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1',
    kind: 'app' as const,
  };
  const cfgFor = async (m: typeof base) => ({
    cpOrigin: CP,
    suffix: 'u.lem.test',
    port: '',
    core: await originCore({
      cpOrigin: CP,
      userId: m.user_id,
      machineId: m.machine_id,
      resourceId: m.resource,
    }),
  });

  it("is this host's own resource only: its core and its kind", async () => {
    const c = await cfgFor(base);
    expect(await frameOriginFor(c, base)).toBe(`https://a${c.core}.u.lem.test`);
    // Another resource's tab session: a core this host is not.
    expect(await frameOriginFor(c, { ...base, resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A2' })).toBe(null);
    expect(await frameOriginFor(c, { ...base, user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U2' })).toBe(null);
    expect(await frameOriginFor(c, { ...base, kind: 'terminal' })).toBe(null);
    expect(await frameOriginFor(c, { ...base, resource: 'nope' })).toBe(null);
  });

  it('holds a path to the init contract before the interstitial shows it', () => {
    const m = {
      ...base,
      owner_id: base.user_id,
      upstream: { port: 8080, family: 'v4' as const },
      account_name: 'a',
      copy: 'off' as const,
    };
    expect(pathFits(m, '/d/1?x=2')).toBe(true);
    // A fragment after the path, held to app_hash.
    expect(pathFits(m, '/d/1?x=2#panel')).toBe(true);
    for (const bad of [
      '/a/../b',
      '/__lem/x',
      '/__BB',
      '/%2e%2e/x',
      '//evil.test/',
      '/a b',
      '/a#',
      '/a#b c',
      `/a#${'b'.repeat(512)}`,
    ])
      expect(pathFits(m, bad), bad).toBe(false);
    expect(pathFits({ ...m, kind: 'terminal', resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA' }, '/x')).toBe(
      false,
    );
  });

  it("keeps the tab's question exactly as long as the frame takes an answer", () => {
    const term = readFileSync(new URL('../../../../internal/control/web/term.js', import.meta.url), 'utf8');
    expect(/offerFor: (\d+)/.exec(term)?.[1]).toBe(String(TAB_COPY_ASK_MS));
  });
});

describe("Stop sharing in the owner's tab", () => {
  const BOB: TabShare = {
    id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1',
    grantee_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U2',
    grantee_name: 'Bob',
    role: 'terminal.typist',
    state: 'active',
  };
  const CAROL: TabShare = {
    ...BOB,
    id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S2',
    grantee_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U3',
  };
  const CAROL_ITEM = {
    id: CAROL.id,
    machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA',
    resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA',
    role: 'terminal.typist',
  } as ShareItem;

  it("takes shares in the owner's own tab only, never in a guest's, whatever the answer holds", () => {
    expect(sharesFor({}, { shares: [BOB, CAROL] })).toEqual([BOB, CAROL]);
    expect(sharesFor({}, {})).toEqual([]);
    expect(sharesFor({ share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1' }, { shares: [BOB] })).toEqual([]);
  });

  it('tells the frame someone else may have typed: a guest always; the owner once a typist connected', () => {
    const guest = { share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1' };
    expect(othersTypeIn(guest, presenceFact({ typist_connected: false }))).toBe(true);
    // A share that may type nobody has used: nothing marked; used, even after it ended: marked.
    expect(othersTypeIn({}, presenceFact({ shares: [CAROL], typist_connected: false }))).toBe(false);
    expect(othersTypeIn({}, presenceFact({ typist_connected: true }))).toBe(true);
    expect(
      othersTypeIn(
        {},
        presenceFact({ shares: [{ ...BOB, role: 'terminal.viewer' }], typist_connected: false }),
      ),
    ).toBe(false);
    // Not said (an older control plane): as before, a typing share marks; not read: marked.
    expect(othersTypeIn({}, presenceFact({}))).toBe(false);
    expect(othersTypeIn({}, presenceFact({ shares: [{ ...BOB, role: 'terminal.viewer' }] }))).toBe(false);
    expect(othersTypeIn({}, presenceFact({ shares: [{ ...BOB, role: 'terminal.viewer' }, CAROL] }))).toBe(
      true,
    );
    expect(othersTypeIn({}, presenceFact(null))).toBe(true);
  });

  it('follows the dashboard: the same answers give the same marks', () => {
    for (const [connected, live] of [
      [undefined, false],
      [undefined, true],
      [false, true],
      [true, false],
    ] as const) {
      const shares = live ? [CAROL] : [];
      const owned: Loaded<ShareItem[]> = {
        state: 'ok',
        value: [{ ...CAROL_ITEM, typist_connected: connected, state: live ? 'active' : 'revoked' }],
      };
      expect(othersTypeIn({}, presenceFact({ shares, typist_connected: connected }))).toBe(
        othersType(false, owned, CAROL_ITEM.machine_id, CAROL_ITEM.resource),
      );
    }
  });

  it('revokes the one share it is given, signed, and refuses one its presence did not name', async () => {
    const w = world();
    await opened(w);
    const shell = new TabShell({
      cfg,
      landing: { kind: 'front' },
      store: w.store,
      api: w.cp,
      locks: w.locks,
      storage: null,
      go: vi.fn(),
    });
    (shell as unknown as { setShares(l: readonly TabShare[]): void }).setShares([BOB, CAROL]);
    await expect(shell.stopSharing('shr_01JDX5Q0Z8K3M4N5P6R7S8T9S9')).rejects.toThrow();
    expect(
      w.cp.calls.filter((c) => c.route === 'revoke'),
      'a share the tab was not given was revoked',
    ).toEqual([]);
    await shell.stopSharing(CAROL.id);
    expect(w.cp.calls.filter((c) => c.route === 'revoke')).toEqual([
      { route: 'revoke', body: expect.objectContaining({ shareId: CAROL.id }) },
    ]);
  });
});
