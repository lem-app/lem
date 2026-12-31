// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpApi, type Fetch } from '@/api/client';
import type { HeldSecret } from '@/api/operations';
import type { SecretResult } from '@/api/signaling';
import type { ResourceListResponse } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import type { KeeperDeps } from '@/lock/keeper';
import { setFlag } from '@/lock/store';
import type { HeldAccount } from '@/machine/names';
import { NAMES_DB } from '@/machine/names-store';
import type { SealedDeps } from '@/machine/sealed-account';
import { FakeIdb } from '@/test-idb';
import { machine, terminal } from '@/test-layout';
import { FakeMachine, must } from '@/test-machine';
import { PageSignIn, pageTeardown } from './page';
import { ToldTrust } from './told';
import { LOGOUT_KEY } from './origins';
import { resumeSignOut, signOut, type SignOutDeps } from './signout';

class FakeWS {
  static readonly OPEN = 1;
  static all: FakeWS[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeWS.all.push(this);
  }
  accept(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  drop(code: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.drop(1000);
  }
}

const CFG = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  build: 'b',
} as unknown as DashboardConfig;

const MISMATCH = JSON.stringify({
  type: 'about:blank',
  title: 'Not this user',
  status: 403,
  code: 'user_mismatch',
});

/** Every bound request is refused; the workspace read never answers (it is not under test). */
const foreignCP = (sent: string[]): Fetch => {
  return async (url) => {
    sent.push(url);
    if (url === '/v1/workspace') return new Promise<never>(() => {});
    return new Response(MISMATCH, { status: 403 });
  };
};

describe("PageSignIn: the session became another user's", () => {
  beforeEach(() => {
    FakeWS.all = [];
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWS);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const built = async () => {
    const sent: string[] = [];
    let told = 0;
    const page = new PageSignIn(CFG, new HttpApi(foreignCP(sent)), 'u_1', () => told++, null);
    page.sync.start();
    const ready = page.signaling.ready();
    FakeWS.all[0]?.accept();
    await ready;
    return { page, sent, told: () => told };
  };

  const endedForGood = async (p: Awaited<ReturnType<typeof built>>) => {
    expect(p.told(), 'the page was not told').toBe(1);
    expect(p.page.ended).toBe(true);
    expect(p.page.workspace.signal.aborted, 'the frames were left open').toBe(true);
    const ws = FakeWS.all[0];
    expect(ws?.readyState, 'the signaling socket was left open').toBe(3);
    const before = p.sent.length;
    await expect(p.page.api.machines()).rejects.toThrow();
    await expect(p.page.signaling.ready(), 'signaling opened again').rejects.toThrow();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ws?.sent, 'the heartbeat outlived the sign-in').toEqual([]);
    expect(FakeWS.all).toHaveLength(1);
    expect(p.sent).toHaveLength(before);
    p.page.end(() => {
      throw new Error('ended twice');
    });
    expect(p.told()).toBe(1);
  };

  it('a user_mismatch from any request (the inventory re-read) ends the sign-in', async () => {
    const p = await built();
    expect(FakeWS.all[0]?.url).toBe('wss://app.lem.test/v1/signaling?user=u_1');
    await expect(p.page.api.resources('m_1')).rejects.toThrow('Not this user');
    await endedForGood(p);
  });

  it('the signaling socket closed with 4003 ends the sign-in', async () => {
    const p = await built();
    FakeWS.all[0]?.drop(4003);
    await endedForGood(p);
  });

  it('ended here (unmounted, signed out): nothing is told', async () => {
    const p = await built();
    p.page.end();
    expect(p.told()).toBe(0);
    expect(FakeWS.all[0]?.readyState).toBe(3);
    expect(p.page.workspace.signal.aborted).toBe(true);
  });

  const signOutDeps = (page: PageSignIn, closed: string[]): SignOutDeps => ({
    storage: localStorage,
    logout: async () => 204,
    session: async () => ({ kind: 'session', id: 's1' }),
    broadcast: () => {},
    teardownLocal: pageTeardown(
      () => page,
      () => closed.push('workspace'),
    ),
    waitForTabs: async () => {},
    whenNoFrames: async (run) => {
      await run();
      return true;
    },
    clearOrigin: async () => true,
  });

  const signedOutHere = async (p: Awaited<ReturnType<typeof built>>, closed: string[]) => {
    expect(closed).toEqual(['workspace']);
    expect(p.page.ended).toBe(true);
    const ws = FakeWS.all[0];
    expect(ws?.readyState, 'the signaling socket outlived the sign-out').toBe(3);
    const before = p.sent.length;
    await expect(p.page.api.machines()).rejects.toThrow();
    expect(p.sent, 'the API sent a request after the sign-out').toHaveLength(before);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ws?.sent, 'the heartbeat outlived the sign-out').toEqual([]);
    expect(p.told()).toBe(0);
  };

  it("this tab's own sign-out ends the sign-in: signaling closed, the API sends nothing", async () => {
    localStorage.clear();
    const p = await built();
    const closed: string[] = [];
    expect(await signOut(signOutDeps(p.page, closed), 's1')).toEqual({ kind: 'done' });
    await signedOutHere(p, closed);
    localStorage.clear();
  });

  it('a resumed sign-out (the marker found on return) ends the sign-in the same way', async () => {
    localStorage.clear();
    const p = await built();
    localStorage.setItem(LOGOUT_KEY, JSON.stringify({ at: Date.now(), session: 's1', attempts: 0 }));
    const closed: string[] = [];
    expect((await resumeSignOut(signOutDeps(p.page, closed))).signedOut).toBe(true);
    await signedOutHere(p, closed);
    localStorage.clear();
  });
});

describe('PageSignIn: the Workspaces view is the tiling, whatever the deployment set (LEM_PANES retired)', () => {
  beforeEach(() => {
    FakeWS.all = [];
    vi.stubGlobal('WebSocket', FakeWS);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a stored version 1 (a user who never had panes on) is moved to version 2 and written; the view is tiled', async () => {
    const v1 = {
      v: 1,
      tabs: [{ id: 'tab_aaaaaaaa', machine_id: machine(1), kind: 'terminal', ref: terminal(1) }],
      layout: 'single',
      panes: ['tab_aaaaaaaa', ''],
      focus: 0,
    };
    const puts: { revision: number; state: { v: number; panes: { id: string; ref: string }[] } }[] = [];
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const cp: Fetch = async (url, init) => {
      if (url === '/v1/workspace' && init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)) as (typeof puts)[number]);
        return json({ revision: 4 });
      }
      if (url === '/v1/workspace') return json({ user_id: 'u_1', revision: 3, state: v1 });
      return new Response(MISMATCH, { status: 403 });
    };
    const page = new PageSignIn(CFG, new HttpApi(cp), 'u_1', () => {}, null);
    expect(page.workspace.snapshot.tiles).not.toBeNull();
    page.sync.start();
    await vi.waitFor(() => expect(puts).toHaveLength(1), { timeout: 5000 });
    expect(puts[0]?.revision).toBe(3);
    expect(puts[0]?.state.v).toBe(2);
    expect(puts[0]?.state.panes.map((p) => [p.id, p.ref])).toEqual([['tab_aaaaaaaa', terminal(1)]]);
    expect(page.workspace.snapshot.tiles?.workspaces).toHaveLength(1);
    expect(page.workspace.snapshot.tabs.map((t) => t.id)).toEqual(['tab_aaaaaaaa']);
    page.end();
  });
});

describe('PageSignIn: the machines’ secrets', () => {
  it("calls the passkeys of a lock that is over old, under the account's own name", () => {
    const signalCurrentUserDetails = vi.fn(async () => {});
    vi.stubGlobal('PublicKeyCredential', { signalCurrentUserDetails });
    const user = { id: 'u_1', issuer: 'i', name: 'Ada', email: 'ada@example.com' };
    const page = new PageSignIn(CFG, new HttpApi(foreignCP([])), 'u_1', () => {}, null, true, user);
    (page.lock as unknown as { d: KeeperDeps }).d.old?.(Uint8Array.of(1, 2, 3), null);
    const name = 'Old: Lock turned off, ada@example.com';
    const rpId = new URL(CFG.cpOrigin).hostname;
    expect(signalCurrentUserDetails.mock.calls).toEqual([
      [{ rpId, userId: 'AQID', name, displayName: name }],
    ]);
    page.end();
  });

  it.each([
    ['one that a machine replaced', 'renewed'],
    ['one from before the person stopped trusting this browser', 'untrusted'],
  ] as const)('%s is dropped, and no other', (_, why) => {
    const page = new PageSignIn(CFG, new HttpApi(foreignCP([])), 'u_1', () => {}, null);
    const held = { epoch: 1, keyVersion: 1, pub: new Uint8Array(32), key: {} } as unknown as HeldSecret;
    const { secrets } = page.workspace;
    secrets.keep('m_1', held);
    secrets.keep('m_2', held);
    const drop = vi.spyOn(page.names, 'drop');
    (page.lock as unknown as { d: KeeperDeps }).d[why]?.('m_1');
    expect(drop.mock.calls).toEqual([['m_1']]);
    expect(secrets.get('m_1')).toBeNull();
    expect(secrets.get('m_2')).toBe(held);
    page.end();
  });
});

describe('PageSignIn: once the person stopped trusting this browser', () => {
  afterEach(() => vi.unstubAllGlobals());

  const opened = async () => {
    vi.stubGlobal('indexedDB', new FakeIdb().asFactory());
    const page = new PageSignIn(CFG, new HttpApi(foreignCP([])), 'u_1', () => {}, null);
    const { untrusted, secret } = (page.lock as unknown as { d: KeeperDeps }).d;
    const m = await FakeMachine.make('m_1', CFG.cpOrigin);
    return { page, m, untrusted: must(untrusted), secret };
  };
  const list = {
    machine_id: 'm_1',
    state_id: 'AAAAAAAAAAAAAAAAAAAAAA',
    seq: 1,
    resources: [
      { ref: { kind: 'terminal', id: terminal(1) }, label: '', name: 'AAAA' },
    ] as unknown as ResourceListResponse['resources'],
    unknown: [],
  };

  it('a list read again saves no key to the names, which was gone from the disk when it was said to be', async () => {
    const { page, m, untrusted } = await opened();
    page.workspace.secrets.keep('m_1', await m.held());
    await page.names.open(list);
    expect(await page.accounts.nameKey('m_1')).not.toBeNull();
    expect(await untrusted('m_1')).toBe(true);
    expect(await page.accounts.nameKey('m_1')).toBeNull();
    await page.names.open(list);
    expect(await page.accounts.nameKey('m_1')).toBeNull();
    page.end();
  });

  it('nothing it kept of the account is left, nor said to be gone where it is', async () => {
    const { page, untrusted } = await opened();
    const drop = vi.spyOn(page.accounts, 'dropAccount');
    expect(await untrusted('m_1')).toBe(true);
    expect(drop).toHaveBeenCalledTimes(1);
    drop.mockResolvedValue(false);
    expect(await untrusted('m_1')).toBe(false);
    page.end();
  });

  it('its names are hidden as its secret goes, and read again once the page may ask it', async () => {
    const { page, untrusted } = await opened();
    const [hidden, told] = [vi.fn(), vi.fn()];
    page.names.watchHidden(hidden);
    page.names.subscribe(told);
    const gone = untrusted('m_1');
    expect(hidden.mock.calls).toEqual([['m_1']]);
    expect(told).not.toHaveBeenCalled();
    await gone;
    page.names.retry();
    expect(told.mock.calls).toEqual([['m_1']]);
    page.end();
  });

  it('a page that has not heard of it saves no key after another page deleted it', async () => {
    const { page, m } = await opened();
    page.workspace.secrets.keep('m_1', await m.held());
    const holds = vi.spyOn(page.lock, 'holdsUntrusted', 'get').mockReturnValue(true);
    await page.names.open(list);
    expect(await page.accounts.nameKey('m_1')).toBeNull();
    holds.mockReturnValue(false);
    page.names.drop('m_1');
    await page.names.open(list);
    expect(await page.accounts.nameKey('m_1')).not.toBeNull();
    page.end();
  });

  it('it is not said to be gone where it could not be deleted, or by a sign-in that is over', async () => {
    const { page, untrusted } = await opened();
    page.accounts.end();
    expect(await untrusted('m_1')).toBe(false);
    expect(await page.accounts.dropNameKey('m_1')).toBe(false);
    expect(await page.accounts.dropAccount()).toBe(false);
    page.end();
  });

  it('nor in a browser whose store does not open', async () => {
    const { page, untrusted } = await opened();
    vi.stubGlobal('indexedDB', undefined);
    expect(await untrusted('m_1')).toBe(false);
    page.end();
  });

  it('a secret that Lock asked for before is not kept', async () => {
    const { page, m, untrusted, secret } = await opened();
    let answer: (r: SecretResult) => void = () => {};
    vi.spyOn(page.signaling, 'ready').mockResolvedValue();
    vi.spyOn(page.signaling, 'onSecret').mockImplementation((_, fn) => {
      answer = fn;
      return () => {};
    });
    const create = vi
      .spyOn(page.api, 'createSecret')
      .mockImplementation(async ({ key }) => ({ key, host_key: m.hostKey }));
    const asking = secret('m_1');
    await vi.waitFor(() => expect(create).toHaveBeenCalled());
    await untrusted('m_1');
    const req = must(create.mock.calls[0])[0];
    answer({ machine_id: 'm_1', key: req.key, ...(await m.answerSecret(req)) } as SecretResult);
    expect((await asking).epoch).toBe(m.b.epoch);
    expect(page.workspace.secrets.get('m_1')).toBeNull();
    page.end();
  });
});

describe('PageSignIn: the account keys', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('are for a lock while this browser reads whether it knows one, and where it cannot', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const known = (page: PageSignIn) => {
      const { d } = page.sealed as unknown as { d: SealedDeps };
      return [page.lock.view.kept, page.lock.view.state, d.lockKnown()];
    };
    const without = new PageSignIn(CFG, new HttpApi(foreignCP([])), 'u_1', () => {}, null);
    expect(known(without)).toEqual(['none', 'off', false]);
    without.end();
    setFlag('u_1', 'on');
    const page = new PageSignIn(CFG, new HttpApi(foreignCP([])), 'u_1', () => {}, null);
    expect(known(page)).toEqual(['loading', 'off', true]);
    await vi.waitFor(() => expect(known(page)).toEqual(['unreadable', 'off', true]));
    page.end();
    localStorage.clear();
  });

  it('are kept by a page signed in, and by none whose sign-in ended', async () => {
    const idb = new FakeIdb();
    vi.stubGlobal('indexedDB', idb.asFactory());
    const page = new PageSignIn(CFG, new HttpApi(foreignCP([])), 'u_1', () => {}, null);
    const held = { account: { cpOrigin: CFG.cpOrigin, id: 'u_1' }, generation: 1 } as HeldAccount;
    const kept = () => idb.value(NAMES_DB, 'accounts', 'u_1');
    await page.accounts.keep(held);
    expect(kept()).toBe(held);
    idb.dbs.clear();
    page.end();
    await page.accounts.keep(held);
    expect(kept()).toBeUndefined();
  });
});

describe('PageSignIn: a request refused with 401', () => {
  const sentTo = async (page: PageSignIn, sent: string[]) => {
    const before = sent.length;
    await expect(page.api.machines()).rejects.toThrow('Signed out');
    return sent.length - before;
  };

  it('is sent once more only while another tab may trust the browser', async () => {
    const sent: string[] = [];
    const cp: Fetch = async (url) => {
      sent.push(url);
      const problem = { type: 'about:blank', title: 'Signed out', status: 401, code: 'unauthenticated' };
      return new Response(JSON.stringify(problem), { status: 401 });
    };
    const page = new PageSignIn(
      CFG,
      new HttpApi(cp),
      'u_1',
      () => {},
      null,
      false,
      undefined,
      new ToldTrust({}, 1),
    );
    expect(await sentTo(page, sent)).toBe(1);
    page.told.tell({ short_session: { ends_at: Date.now() + 60_000 } }, 2);
    expect(await sentTo(page, sent)).toBe(2);
    page.told.tell({}, 3);
    expect(await sentTo(page, sent)).toBe(1);
    page.end();
  });
});
