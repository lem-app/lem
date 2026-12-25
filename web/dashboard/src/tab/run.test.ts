// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

// The browser closing takes the cookie and leaves the store, key included.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { binding, newKey, publicJwk, thumbprint } from './keys';
import { FakeLocks, FakeTabCp } from './fake-cp';
import { land, startOpen } from './open';
import { TabSession, type Locks } from './session';
import { MemoryTabStore } from './store';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';

const ORIGIN = 'https://tabcdefghijklmnopqrst.u.lem.test';
const FP = 'A'.repeat(43);
const SHARE = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1';

const browser = () => vi.stubGlobal('document', { cookie: '' });
beforeEach(browser);

function world(short: boolean, locks = new FakeLocks()) {
  const cp = new FakeTabCp(ORIGIN);
  cp.short = short;
  const deps = {
    origin: ORIGIN,
    api: cp,
    store: new MemoryTabStore(),
    locks: locks as unknown as Locks,
  };
  return { ...deps, cp, session: new TabSession(deps) };
}
type World = ReturnType<typeof world>;

const loadedAgain = (w: World) => new TabSession(w);

async function opened(short: boolean, locks?: FakeLocks): Promise<World> {
  const w = world(short, locks);
  const url = await startOpen(w.store, {
    cpOrigin: 'https://app.lem.test',
    label: 'tabcdefghijklmnopqrst',
    path: null,
    w: null,
    now: Date.now(),
  });
  const f = new URLSearchParams(new URL(url).hash.slice(1));
  const code = w.cp.mint(f.get('b') ?? '');
  const r = await land({ ...w, core: 'abcdefghijklmnopqrst', now: Date.now() }, f.get('i'), code);
  expect(r.state).toBe('live');
  return w;
}

const connect = (s: TabSession) =>
  s.createConnection({ fp_b: FP, transport: 'auto' } as Parameters<TabSession['createConnection']>[0]);
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { problem?: { code: string } }) => e.problem?.code ?? String(e),
  );

describe('the run of the browser', () => {
  it.each([true, false])('goes with every request that needs the key, short: %s', async (short) => {
    const w = await opened(short);
    const run = /^__Host-lem-run=([\w-]{22}); Path=\/; Secure; SameSite=Strict$/.exec(document.cookie)?.[1];
    expect(run).toBeDefined();
    const s = loadedAgain(w);
    expect(await s.refresh()).toEqual({ state: 'live' });
    expect(await code(connect(s))).toBe('unavailable');
    await s.revoke(SHARE);
    expect(await s.socketAuth('n')).toMatchObject({ run });
    const sent = w.cp.calls.filter((c) => ['session', 'token', 'connect', 'revoke'].includes(c.route));
    expect(sent.map((c) => [c.route, (c.body as { run?: string }).run])).toEqual([
      ['session', run],
      ['token', run],
      ['connect', run],
      ['revoke', run],
    ]);
  });

  it('is one for every open while the browser runs, and another in the next', async () => {
    const runOf = (w: World) => w.cp.row?.run;
    const first = runOf(await opened(true));
    expect(runOf(await opened(true))).toBe(first);
    browser();
    expect(runOf(await opened(true))).not.toBe(first);
  });

  it('is held by the page that is open when its cookie is cleared, and gone at its next load', async () => {
    const w = await opened(true);
    browser();
    expect(await w.session.refresh()).toEqual({ state: 'live' });
    expect(await code(connect(w.session))).toBe('unavailable');
    expect(await loadedAgain(w).refresh()).toEqual({ state: 'signed_out' });
  });

  it('works for the page that opened it where cookies are blocked', async () => {
    vi.stubGlobal('document', {
      get cookie() {
        return '';
      },
      set cookie(_: string) {},
    });
    const w = await opened(true);
    expect(await w.session.refresh()).toEqual({ state: 'live' });
  });

  it('follows the cookie where another window noted a new one', async () => {
    const w = await opened(true);
    browser();
    const other = loadedAgain(w);
    const run = other.run.note();
    if (w.cp.row !== null) w.cp.row.run = run;
    expect(await w.session.refresh()).toEqual({ state: 'live' });
  });

  it('is noted by one window at a time', async () => {
    const locks = new FakeLocks();
    const during: string[][] = [];
    vi.stubGlobal('document', {
      get cookie() {
        return '';
      },
      set cookie(_: string) {
        during.push([...locks.held]);
      },
    });
    await opened(true, locks);
    expect(during).toEqual([['exclusive']]);
  });

  it('is noted before the exchange', async () => {
    const w = world(true);
    const pair = await newKey();
    const jwk = await publicJwk(pair.publicKey);
    const jkt = encodeBase64Url(await thumbprint(jwk));
    const o = FP;
    await w.store.putPending({ i: 'i', key: pair.privateKey, jwk, jkt, o, path: null, time: 1 }, 1);
    vi.spyOn(w.cp, 'session').mockImplementationOnce(async (q) => {
      expect(document.cookie).toContain((q as { run?: string }).run ?? 'none');
      throw new Error('offline');
    });
    const at = { ...w, core: 'abcdefghijklmnopqrst', now: 1 };
    await expect(land(at, 'i', w.cp.mint(await binding(o, jkt)))).rejects.toThrow('offline');
  });
});

describe('the tab after the browser closed', () => {
  it('opens nothing where the person does not trust the browser', async () => {
    const w = await opened(true);
    expect(await loadedAgain(w).refresh()).toEqual({ state: 'live' });
    browser();
    expect(await loadedAgain(w).refresh()).toEqual({ state: 'signed_out' });
    expect(await code(connect(loadedAgain(w)))).toBe('not_found');
    expect(await code(loadedAgain(w).revoke(SHARE))).toBe('not_found');
  });

  it('opens as before where they do', async () => {
    const w = await opened(false);
    browser();
    expect(await loadedAgain(w).refresh()).toEqual({ state: 'live' });
  });
});
