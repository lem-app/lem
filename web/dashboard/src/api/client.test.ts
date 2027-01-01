// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it, vi } from 'vitest';
import { HttpApi, ProblemError, USER_HEADER, signInUrl, stepUpUrl, type Api, type Fetch } from './client';
import type { WorkspaceState } from './types';
import { reportTokenField, SCHEMA, WireError } from './wire';
import type { WireContract } from '@lem/runtime/lem-wire.js';

function fake(
  status: number,
  body: string,
  seen: { url: string; init: RequestInit | undefined }[] = [],
): Fetch {
  return async (url, init) => {
    seen.push({ url, init });
    return new Response(status === 204 ? null : body, { status });
  };
}

const problem = (status: number, code: string, title = 'Refused') =>
  JSON.stringify({ type: 'about:blank', title, status, code });

const bound = (f: Fetch, onForeign: () => void = () => {}) => new HttpApi(f).forUser('u_1', onForeign);

const TRM = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const SHR = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const TOKEN = 'A'.repeat(43);
const RID = 'A'.repeat(22);

const EMPTY: WorkspaceState = { v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 };

/** The type forces every new API method onto this list. */
const EVERY: Record<Exclude<keyof Api, 'me'>, (a: Api) => Promise<unknown>> = {
  machines: (a) => a.machines(),
  resources: (a) => a.resources('m_1'),
  createConnection: (a) =>
    a.createConnection({
      user_id: 'u_1',
      machine_id: 'm_1',
      resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW',
      fp_b: 'A'.repeat(43),
      transport: 'auto',
    }),
  createOperation: (a) =>
    a.createOperation({
      machine_id: 'm_1',
      key: 'opkey-1',
      request: 'A'.repeat(10960),
    }),
  createSecret: (a) =>
    a.createSecret({
      machine_id: 'm_1',
      key: 'seckey-1',
      epk: 'B' + 'A'.repeat(86),
    }),
  createLock: (a) =>
    a.createLock({
      machine_id: 'm_1',
      key: 'lockkey-1',
      request: 'A'.repeat(92),
    }),
  revokeMachine: (a) => a.revokeMachine('m_1'),
  revokeMachineGrant: (a) => a.revokeMachineGrant('m_1', 'mgr_1'),
  copySeen: (a) => a.copySeen('m_1'),
  renameMachine: (a) => a.renameMachine('m_1', 'workstation'),
  sessions: (a) => a.sessions(),
  logoutAll: (a) => a.logoutAll(),
  logoutOthers: (a) => a.logoutOthers(),
  trustBrowser: (a) => a.trustBrowser(),
  untrustBrowser: (a) => a.untrustBrowser(),
  disconnectIdentity: (a) => a.disconnectIdentity('github'),
  ackNotices: (a) => a.ackNotices(1),
  relayUsage: (a) => a.relayUsage(),
  workspace: (a) => a.workspace(),
  putWorkspace: (a) => a.putWorkspace('u_1', 0, EMPTY),
  shares: (a) => a.shares(),
  createShare: (a) =>
    a.createShare({ machine_id: 'm_1', resource: TRM, role: 'terminal.viewer', email: 'b@example.com' }),
  confirmShare: (a) => a.confirmShare(SHR, { grantee_id: 'u_2', role: 'terminal.viewer', lifetime: 3600 }),
  revokeShare: (a) => a.revokeShare(SHR),
  repinShare: (a) => a.repinShare(SHR),
  dismissShareNotice: (a) => a.dismissShareNotice(SHR),
  leaveShare: (a) => a.leaveShare(SHR),
  lookupInvitation: (a) => a.lookupInvitation({ token: TOKEN }),
  acceptInvitation: (a) => a.acceptInvitation({ share_id: SHR }),
  declineInvitation: (a) => a.declineInvitation({ token: TOKEN }),
  shared: (a) => a.shared(),
  machinePresence: (a) => a.machinePresence('m_1'),
  sharedPresence: (a) => a.sharedPresence(SHR),
  report: (a) => a.report({ share_id: SHR, reason: 'spam' }),
  resolveTab: (a) => a.resolveTab(`t${'a'.repeat(20)}`),
  createTab: (a) =>
    a.createTab({
      user_id: 'u_1',
      machine_id: 'm_1',
      resource: TRM,
      binding: 'A'.repeat(43),
      open_id: 'A'.repeat(22),
    }),
  lowerTabCopy: (a) => a.lowerTabCopy('m_1', 'off'),
  openLink: (a) => a.openLink(RID),
  linkHello: (a) => a.linkHello(RID),
  claimLink: (a) => a.claimLink(RID, 't_1', 'build-box'),
  replyLink: (a) => a.replyLink(RID, TOKEN, 'A'.repeat(52)),
};

describe('HttpApi: the link ceremony', () => {
  it('nothing yet is null; a hello is read through the schema; open and reply send rid, mac and sealed only', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    expect(await bound(fake(204, '', seen)).linkHello(RID)).toBeNull();
    expect(seen[0]?.url).toBe(`/v1/links/${RID}`);
    const hello = { kind: 'machine', keys: 'A'.repeat(52), mac: TOKEN, sealed: 'A'.repeat(52) };
    expect(await bound(fake(200, JSON.stringify(hello))).linkHello(RID)).toEqual(hello);
    await expect(
      bound(fake(200, JSON.stringify({ ...hello, host_key: TOKEN }))).linkHello(RID),
    ).rejects.toThrow();
    const sent: { url: string; init: RequestInit | undefined }[] = [];
    await bound(fake(204, '', sent)).openLink(RID);
    await bound(fake(204, '', sent)).replyLink(RID, TOKEN, 'A'.repeat(52));
    expect(sent.map((x) => [x.url, x.init?.method, x.init?.body])).toEqual([
      ['/v1/links', 'POST', JSON.stringify({ rid: RID })],
      [`/v1/links/${RID}/reply`, 'POST', JSON.stringify({ mac: TOKEN, sealed: 'A'.repeat(52) })],
    ]);
    const claimed = { machine_id: 'm_1', key_version: 1, alias: 'build-box 2' };
    const asked: { url: string; init: RequestInit | undefined }[] = [];
    expect(await bound(fake(200, JSON.stringify(claimed), asked)).claimLink(RID, 't_1', 'build-box')).toEqual(
      claimed,
    );
    expect(asked.map((x) => [x.url, x.init?.method, x.init?.body])).toEqual([
      [`/v1/links/${RID}/claim`, 'POST', JSON.stringify({ tenant_id: 't_1', alias: 'build-box' })],
    ]);
  });
});

const header = (init: RequestInit | undefined): string | undefined =>
  (init?.headers as Record<string, string> | undefined)?.[USER_HEADER];

describe('HttpApi: the user the page was built for', () => {
  it("every request but GET /v1/me names the page's user (Lem-User)", async () => {
    for (const [name, send] of Object.entries(EVERY)) {
      const seen: { url: string; init: RequestInit | undefined }[] = [];
      await send(bound(fake(500, 'down', seen))).catch(() => {});
      expect(seen, `${name} was not sent`).toHaveLength(1);
      expect(header(seen[0]?.init), `${name} did not name the page's user`).toBe('u_1');
    }
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    await bound(fake(401, problem(401, 'unauthenticated'), seen)).me();
    expect(seen[0]?.url).toBe('/v1/me');
    expect(header(seen[0]?.init), 'GET /v1/me is how the page learns its user').toBeUndefined();
  });

  it('unbound, it reads GET /v1/me only: nothing else is sent', async () => {
    for (const [name, send] of Object.entries(EVERY)) {
      const seen: { url: string; init: RequestInit | undefined }[] = [];
      await expect(send(new HttpApi(fake(200, '{}', seen))), name).rejects.toThrow();
      expect(seen, `${name} was sent naming no user`).toHaveLength(0);
    }
  });

  it('is bound once, to one user', () => {
    const api = bound(fake(200, ''));
    expect(() => api.forUser('u_2', () => {})).toThrow();
    expect(() => new HttpApi(fake(200, '')).forUser('', () => {})).toThrow();
  });

  it('a user_mismatch from any request (the inventory re-read) ends the page, once; nothing is sent after', async () => {
    for (const [name, send] of Object.entries(EVERY)) {
      let ended = 0;
      const seen: { url: string; init: RequestInit | undefined }[] = [];
      const api = bound(fake(403, problem(403, 'user_mismatch', 'Not this user'), seen), () => ended++);
      const err = await send(api).catch((e: unknown) => e);
      expect((err as ProblemError).problem.code, name).toBe('user_mismatch');
      expect(ended, `${name}: a user_mismatch did not end the page`).toBe(1);
      for (const again of Object.values(EVERY)) await expect(again(api)).rejects.toThrow();
      expect(seen, `${name}: a request was sent after the page ended`).toHaveLength(1);
      expect(ended, 'the page is ended once').toBe(1);
    }
  });

  it("GET /v1/me answering for another user (the notices' re-read) ends the page; the unbound one reads it", async () => {
    const other =
      '{"user":{"id":"u_2","issuer":"https://id.example","name":"Bob"},"tenant":{"id":"t_2","name":"Bob"},"step_up_fresh":true,"cp_origin":"https://app.lem.test"}';
    let ended = 0;
    const api = bound(fake(200, other), () => ended++);
    await expect(api.me()).rejects.toThrow('someone else');
    expect(ended, "another user's notices would be shown as the page user's").toBe(1);
    expect((await new HttpApi(fake(200, other)).me())?.user.id).toBe('u_2');
    const mine = other.replace('"u_2"', '"u_1"');
    expect((await bound(fake(200, mine), () => ended++).me())?.user.id).toBe('u_1');
    expect(ended).toBe(1);
  });

  it('asks nothing of a page that has ended, who is signed in included', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const api = bound(fake(200, '{}', seen));
    api.close();
    await expect(api.me()).rejects.toThrow('This sign-in has ended.');
    expect(seen).toEqual([]);
  });

  it('any other refusal leaves the page as it is', async () => {
    let ended = 0;
    const api = bound(fake(403, problem(403, 'forbidden_origin')), () => ended++);
    await expect(api.machines()).rejects.toBeInstanceOf(ProblemError);
    await expect(api.putWorkspace('u_1', 0, EMPTY)).rejects.toBeInstanceOf(ProblemError);
    expect(ended).toBe(0);
  });
});

describe('HttpApi', () => {
  it('signed out is a null session', async () => {
    const api = new HttpApi(fake(401, problem(401, 'unauthenticated')));
    expect(await api.me()).toBeNull();
  });

  it('a session body with an unknown member is refused', async () => {
    const body =
      '{"user":{"id":"u_1","issuer":"https://id.example","name":"Ada"},"tenant":{"id":"t_1","name":"Ada"},"step_up_fresh":true,"cp_origin":"https://app.lem.test","is_admin":true}';
    await expect(new HttpApi(fake(200, body)).me()).rejects.toThrow(WireError);
  });

  it('machine list: accepted, and refused with an extra member', async () => {
    const m = '{"machine_id":"m_1","alias":"box","status":"active","online":true,"key_version":1}';
    const api = bound(fake(200, `{"machines":[${m}]}`));
    expect((await api.machines()).machines[0]?.alias).toBe('box');
    const bad = bound(fake(200, `{"machines":[${m.replace('}', ',"owner":"x"}')}]}`));
    await expect(bad.machines()).rejects.toThrow(WireError);
  });

  it('a problem body whose status disagrees is not trusted', async () => {
    await expect(bound(fake(500, problem(404, 'not_found'))).machines()).rejects.not.toBeInstanceOf(
      ProblemError,
    );
  });

  it('posts validated JSON, same-origin credentials, and refuses an invalid body before sending', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const api = bound(fake(204, '', seen));
    await api.openLink(RID);
    expect(seen[0]?.url).toBe('/v1/links');
    expect(seen[0]?.init?.credentials).toBe('same-origin');
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ rid: RID });
    // A label takes no '#': refused before anything is sent.
    await expect(api.claimLink(RID, 't_1', 'build#box')).rejects.toThrow(WireError);
    expect(seen.length).toBe(1);
  });

  it('removing a machine posts an empty body to its path, and a refusal is a ProblemError', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    await bound(fake(204, '', seen)).revokeMachine('m_1/x');
    expect(seen[0]?.url).toBe('/v1/machines/m_1%2Fx/revoke');
    expect(seen[0]?.init?.method).toBe('POST');
    expect(seen[0]?.init?.body).toBeUndefined();
    await bound(fake(204, '', seen)).revokeMachine('m_1', 1700000000000);
    expect(seen[1]?.url).toBe('/v1/machines/m_1/revoke?last_seen=1700000000000');
    const err = await bound(fake(404, problem(404, 'not_found')))
      .revokeMachine('m_1')
      .catch((e: unknown) => e);
    expect((err as ProblemError).problem.code).toBe('not_found');
  });

  it('a resource list for another machine is refused', async () => {
    const body =
      '{"machine_id":"m_2","state_id":"AAAAAAAAAAAAAAAAAAAAAA","seq":0,"resources":[],"unknown":[]}';
    await expect(bound(fake(200, body)).resources('m_1')).rejects.toThrow('another machine');
  });

  it('a service is no screen to open, and is left out of the list of them', async () => {
    const [trm, svc] = ['trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW', 'svc_01JDX5Q0Z8K3M4N5P6R7S8T9SV'];
    const at = { created_at: 1, updated_at: 1 };
    const upstream = { kind: 'loopback', port: 5432, family: 'v4' };
    const list = {
      machine_id: 'm_1',
      state_id: 'AAAAAAAAAAAAAAAAAAAAAA',
      seq: 0,
      resources: [
        { ref: { kind: 'terminal', id: trm }, label: 'build', ...at, state: 'running', attached: 0 },
        { ref: { kind: 'service', id: svc }, label: 'Service', name: 'A'.repeat(123), ...at, upstream },
      ],
      unknown: [{ kind: 'service', id: svc }],
    };
    const got = await bound(fake(200, JSON.stringify(list))).resources('m_1');
    expect(got.resources.map((r) => r.ref.id)).toEqual([trm]);
    expect(got.unknown).toEqual([]);
  });

  it('every workspace write goes with keepalive, so one under way outlives the page', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const api = bound(fake(200, '{"revision":4}', seen));
    expect(
      await api.putWorkspace('u_1', 3, { v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 }),
    ).toEqual({
      kind: 'stored',
      revision: 4,
    });
    expect(seen[0]?.url).toBe('/v1/workspace');
    expect(seen[0]?.init?.method).toBe('PUT');
    expect(seen[0]?.init?.keepalive).toBe(true);
    expect(JSON.parse(String(seen[0]?.init?.body))).toMatchObject({ user_id: 'u_1', revision: 3 });
  });
});

describe('a report from an invitation link', () => {
  it('sends the link only once the contract names a field for it; until then, the report as before', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const api = bound(fake(201, '{"id":"rpt01JDX5Q0Z8K3M4N5P6R7S8T9VW"}', seen));
    await api.report({ share_id: SHR, reason: 'spam' }, { invitationToken: TOKEN });
    const body = JSON.parse(String(seen[0]?.init?.body)) as Record<string, unknown>;
    const field = reportTokenField(SCHEMA);
    if (field === null) expect(body).toEqual({ share_id: SHR, reason: 'spam' });
    else expect(body).toEqual({ share_id: SHR, reason: 'spam', [field]: TOKEN });
  });

  it('the field is found by its name in the contract', () => {
    const contract = (fields: string[]) =>
      ({
        channels: {
          http: { 'report.create.request': { fields: Object.fromEntries(fields.map((f) => [f, 'x'])) } },
        },
      }) as unknown as WireContract;
    expect(reportTokenField(contract(['share_id', 'reason', 'text']))).toBeNull();
    expect(reportTokenField(contract(['share_id', 'reason', 'text', 'token']))).toBe('token');
    expect(reportTokenField(contract(['share_id', 'reason', 'invitation_token']))).toBe('invitation_token');
  });
});

describe('helpers', () => {
  it('sign-in links carry only a local path', () => {
    expect(stepUpUrl('/add')).toBe('/auth/step-up?return_to=%2Fadd');
    expect(signInUrl('/machines/m_1')).toBe('/auth/login?return_to=%2Fmachines%2Fm_1');
    expect(signInUrl('//evil.test')).toBe('/auth/login?return_to=%2F');
    expect(signInUrl('/\\evil')).toBe('/auth/login?return_to=%2F');
  });
});

describe('HttpApi: own tabs', () => {
  const LABEL = `t${'a'.repeat(20)}`;
  const B = 'B'.repeat(42) + 'A';
  const I = 'C'.repeat(21) + 'A';
  const REQ = { user_id: 'u_1', machine_id: 'm_1', resource: TRM, binding: B, open_id: I };

  it('resolves a t label at its path; not_found is null', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const body = `{"machine_id":"m_1","resource":"${TRM}","share_id":"${SHR}"}`;
    const r = await bound(fake(200, body, seen)).resolveTab(LABEL);
    expect(seen[0]?.url).toBe(`/v1/tabs/resolve/${LABEL}`);
    expect(r).toEqual({ machine_id: 'm_1', resource: TRM, share_id: SHR });
    expect(await bound(fake(404, problem(404, 'not_found'))).resolveTab(LABEL)).toBeNull();
    const extra = `{"machine_id":"m_1","resource":"${TRM}","url":"x"}`;
    await expect(bound(fake(200, extra)).resolveTab(LABEL)).rejects.toThrow();
  });

  it('refuses, before sending, a mint naming a URL or with a binding or open ID of another shape', async () => {
    for (const bad of [
      { ...REQ, url: 'https://evil.test' },
      { ...REQ, binding: '<img src=x>' },
      { ...REQ, open_id: B },
      { ...REQ, binding: undefined },
    ]) {
      const seen: { url: string; init: RequestInit | undefined }[] = [];
      await expect(bound(fake(201, '{}', seen)).createTab(bad as unknown as typeof REQ)).rejects.toThrow(
        WireError,
      );
      expect(seen).toHaveLength(0);
    }
  });

  it('the downgrade call never raises: allow is refused before it is sent', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    await bound(fake(204, '', seen)).lowerTabCopy('m_1', 'ask');
    expect(seen[0]?.url).toBe('/v1/tabs/copy');
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ machine_id: 'm_1', copy: 'ask' });
    const none: { url: string; init: RequestInit | undefined }[] = [];
    const raise = bound(fake(204, '', none)).lowerTabCopy('m_1', 'allow' as unknown as 'ask');
    await expect(raise).rejects.toThrow(WireError);
    expect(none).toHaveLength(0);
  });
});

describe('HttpApi: Retry-After', () => {
  const limited: Fetch = async () =>
    new Response(problem(429, 'rate_limited', 'Too many requests'), {
      status: 429,
      headers: { 'Retry-After': '240' },
    });
  const caught = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e;
    }
    throw new Error('not refused');
  };

  it('is read from the connection create only: no other answer may make a pane wait', async () => {
    for (const [name, call] of Object.entries(EVERY)) {
      const e = await caught(call(bound(limited)));
      expect(e, name).toBeInstanceOf(ProblemError);
      expect((e as ProblemError).retryAfter, name).toBe(name === 'createConnection' ? 240 : null);
    }
  });
});

describe('HttpApi: the cookie changed as another tab trusted this browser', () => {
  const answers = (...list: [number, string][]) => {
    const seen: string[] = [];
    const f: Fetch = async (url) => {
      const [status, body] = list[Math.min(seen.length, list.length - 1)] ?? [500, ''];
      seen.push(url);
      return new Response(status === 204 ? null : body, { status });
    };
    return { f, seen };
  };
  const short = (f: Fetch) =>
    new HttpApi(f).forUser(
      'u_1',
      () => {},
      () => true,
    );
  const out: [number, string] = [401, problem(401, 'unauthenticated')];

  it('what was refused with the old one is sent once more', async () => {
    const list = answers(out, [200, JSON.stringify({ machines: [] })]);
    expect(await short(list.f).machines()).toEqual({ machines: [] });
    const put = answers(out, [200, JSON.stringify({ revision: 1 })]);
    expect(await short(put.f).putWorkspace('u_1', 0, EMPTY)).toEqual({ kind: 'stored', revision: 1 });
  });

  it('and no more than once: then it is signed out', async () => {
    const { f, seen } = answers(out);
    await expect(short(f).machines()).rejects.toMatchObject({ problem: { code: 'unauthenticated' } });
    expect(seen).toHaveLength(2);
  });

  it('in a trusted browser no tab can change it so: a 401 is the end at once', async () => {
    const { f, seen } = answers(out);
    await expect(bound(f).machines()).rejects.toMatchObject({ problem: { code: 'unauthenticated' } });
    expect(seen).toHaveLength(1);
  });

  it('a refusal for want of a recent sign-in is not sent again', async () => {
    const { f, seen } = answers([401, problem(401, 'reauth_required')]);
    await expect(short(f).trustBrowser()).rejects.toMatchObject({ problem: { code: 'reauth_required' } });
    expect(seen).toHaveLength(1);
  });
});

describe('HttpApi: Not now', () => {
  const refusing = () => {
    const seen: string[] = [];
    const f: Fetch = async (url) => {
      seen.push(url);
      return new Response(problem(401, 'unauthenticated'), { status: 401 });
    };
    return { f, seen };
  };

  it('is not sent again by itself: the session may have changed in between', async () => {
    const { f, seen } = refusing();
    await expect(
      new HttpApi(f)
        .forUser(
          'u_1',
          () => {},
          () => true,
        )
        .untrustBrowser(),
    ).rejects.toMatchObject({ problem: { code: 'unauthenticated' } });
    expect(seen).toHaveLength(1);
  });

  it('outlives the page that sends it', async () => {
    const f = vi.fn<Fetch>(async () => new Response(null, { status: 204 }));
    await bound(f).untrustBrowser();
    expect(f.mock.calls.map(([url, init]) => [url, init?.keepalive])).toEqual([
      ['/v1/session/untrust', true],
    ]);
  });
});
