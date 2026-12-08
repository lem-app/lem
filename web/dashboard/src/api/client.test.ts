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

import { describe, expect, it } from 'vitest';
import {
  HttpApi,
  ProblemError,
  USER_HEADER,
  normaliseUserCode,
  signInUrl,
  stepUpUrl,
  type Api,
  type Fetch,
} from './client';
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

/** An API bound to the page's user, u_1. */
const bound = (f: Fetch, onForeign: () => void = () => {}) => new HttpApi(f).forUser('u_1', onForeign);

const TRM = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const SHR = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const TOKEN = 'A'.repeat(43);

const EMPTY: WorkspaceState = { v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 };

/** Every request of the API but GET /v1/me, each with a valid body: the
 * type makes the list complete (a new method must be added here). */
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
  createOperation: (a) => a.createOperation('m_1', 'e30'),
  lookupEnrollment: (a) => a.lookupEnrollment('BCDFGHJK'),
  approveEnrollment: (a) =>
    a.approveEnrollment({ user_code: 'BCDFGHJK', enrollment_id: 'enr_1', tenant_id: 't_1', alias: 'box' }),
  revokeMachine: (a) => a.revokeMachine('m_1'),
  renameMachine: (a) => a.renameMachine('m_1', 'workstation'),
  sessions: (a) => a.sessions(),
  logoutAll: (a) => a.logoutAll(),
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
};

const header = (init: RequestInit | undefined): string | undefined =>
  (init?.headers as Record<string, string> | undefined)?.[USER_HEADER];

describe('HttpApi: the user the page was built for', () => {
  it("[secure] every request but GET /v1/me names the page's user (Lem-User)", async () => {
    for (const [name, send] of Object.entries(EVERY)) {
      const seen: { url: string; init: RequestInit | undefined }[] = [];
      await send(bound(fake(500, 'down', seen))).catch(() => {});
      expect(seen, `${name} was not sent`).toHaveLength(1);
      expect(header(seen[0]?.init), `[secure] ${name} did not name the page's user`).toBe('u_1');
    }
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    await bound(fake(401, problem(401, 'unauthenticated'), seen)).me();
    expect(seen[0]?.url).toBe('/v1/me');
    expect(header(seen[0]?.init), 'GET /v1/me is how the page learns its user').toBeUndefined();
  });

  it('[secure] unbound, it reads GET /v1/me only: nothing else is sent', async () => {
    for (const [name, send] of Object.entries(EVERY)) {
      const seen: { url: string; init: RequestInit | undefined }[] = [];
      await expect(send(new HttpApi(fake(200, '{}', seen))), name).rejects.toThrow();
      expect(seen, `[secure] ${name} was sent naming no user`).toHaveLength(0);
    }
  });

  it('is bound once, to one user', () => {
    const api = bound(fake(200, ''));
    expect(() => api.forUser('u_2', () => {})).toThrow();
    expect(() => new HttpApi(fake(200, '')).forUser('', () => {})).toThrow();
  });

  it('[secure] a user_mismatch from any request (the inventory re-read) ends the page, once; nothing is sent after', async () => {
    for (const [name, send] of Object.entries(EVERY)) {
      let ended = 0;
      const seen: { url: string; init: RequestInit | undefined }[] = [];
      const api = bound(fake(403, problem(403, 'user_mismatch', 'Not this user'), seen), () => ended++);
      const err = await send(api).catch((e: unknown) => e);
      expect((err as ProblemError).problem.code, name).toBe('user_mismatch');
      expect(ended, `[secure] ${name}: a user_mismatch did not end the page`).toBe(1);
      for (const again of Object.values(EVERY)) await expect(again(api)).rejects.toThrow();
      expect(seen, `[secure] ${name}: a request was sent after the page ended`).toHaveLength(1);
      expect(ended, 'the page is ended once').toBe(1);
    }
  });

  it("[secure] GET /v1/me answering for another user (the notices' re-read) ends the page; the unbound one reads it", async () => {
    const other =
      '{"user":{"id":"u_2","issuer":"https://id.example","name":"Bob"},"tenant":{"id":"t_2","name":"Bob"},"step_up_fresh":true,"cp_origin":"https://app.lem.test"}';
    let ended = 0;
    const api = bound(fake(200, other), () => ended++);
    await expect(api.me()).rejects.toThrow('someone else');
    expect(ended, "[secure] another user's notices would be shown as the page user's").toBe(1);
    expect((await new HttpApi(fake(200, other)).me())?.user.id).toBe('u_2');
    const mine = other.replace('"u_2"', '"u_1"');
    expect((await bound(fake(200, mine), () => ended++).me())?.user.id).toBe('u_1');
    expect(ended).toBe(1);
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

  it('a refusal surfaces as a ProblemError with its code', async () => {
    const api = bound(fake(401, problem(401, 'reauth_required')));
    const err = await api.lookupEnrollment('BCDFGHJK').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProblemError);
    expect((err as ProblemError).problem.code).toBe('reauth_required');
  });

  it('a problem body whose status disagrees is not trusted', async () => {
    await expect(bound(fake(500, problem(404, 'not_found'))).machines()).rejects.not.toBeInstanceOf(
      ProblemError,
    );
  });

  it('posts validated JSON, same-origin credentials, and refuses an invalid body before sending', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const api = bound(fake(204, '', seen));
    await api.approveEnrollment({
      user_code: 'BCDFGHJK',
      enrollment_id: 'enr_1',
      tenant_id: 't_1',
      alias: 'box',
    });
    expect(seen[0]?.url).toBe('/v1/enrollments/approve');
    expect(seen[0]?.init?.credentials).toBe('same-origin');
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({
      user_code: 'BCDFGHJK',
      enrollment_id: 'enr_1',
      tenant_id: 't_1',
      alias: 'box',
    });
    await expect(
      api.approveEnrollment({ user_code: 'AAAA1111', enrollment_id: 'e', tenant_id: 't', alias: 'x' }),
    ).rejects.toThrow(WireError);
    expect(seen.length).toBe(1);
  });

  it('removing a machine posts an empty body to its path, and a refusal is a ProblemError', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    await bound(fake(204, '', seen)).revokeMachine('m_1/x');
    expect(seen[0]?.url).toBe('/v1/machines/m_1%2Fx/revoke');
    expect(seen[0]?.init?.method).toBe('POST');
    expect(seen[0]?.init?.body).toBeUndefined();
    const err = await bound(fake(404, problem(404, 'not_found')))
      .revokeMachine('m_1')
      .catch((e: unknown) => e);
    expect((err as ProblemError).problem.code).toBe('not_found');
  });

  it('renaming a machine posts machine.rename.request to its path; a taken name is alias_taken', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    await bound(fake(204, '', seen)).renameMachine('m_1/x', 'Ada’s laptop');
    expect(seen[0]?.url).toBe('/v1/machines/m_1%2Fx/rename');
    expect(seen[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ alias: 'Ada’s laptop' });
    const err = await bound(fake(409, problem(409, 'alias_taken')))
      .renameMachine('m_1', 'box')
      .catch((e: unknown) => e);
    expect((err as ProblemError).problem.code).toBe('alias_taken');
  });

  it('a resource list for another machine is refused', async () => {
    const body =
      '{"machine_id":"m_2","state_id":"AAAAAAAAAAAAAAAAAAAAAA","seq":0,"resources":[],"unknown":[]}';
    await expect(bound(fake(200, body)).resources('m_1')).rejects.toThrow('another machine');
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

describe('a report from an invitation link (P3)', () => {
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
  it('user codes are normalised and checked', () => {
    expect(normaliseUserCode('bcdf-ghjk')).toBe('BCDFGHJK');
    expect(normaliseUserCode(' BCDF GHJK ')).toBe('BCDFGHJK');
    expect(normaliseUserCode('ABCD-EFGH')).toBeNull();
  });

  it('sign-in links carry only a local path', () => {
    expect(stepUpUrl('/enroll')).toBe('/auth/step-up?return_to=%2Fenroll');
    expect(signInUrl('/machines/m_1')).toBe('/auth/login?return_to=%2Fmachines%2Fm_1');
    expect(signInUrl('//evil.test')).toBe('/auth/login?return_to=%2F');
    expect(signInUrl('/\\evil')).toBe('/auth/login?return_to=%2F');
  });
});

describe('HttpApi: Continue sharing (repin)', () => {
  const HELD =
    '{"share":{"id":"shr_01JDX5Q0Z8K3M4N5P6R7S8T9AP","machine_id":"m_1","resource":"app_01JDX5Q0Z8K3M4N5P6R7S8T9VX","resource_label":"grafana","upstream":{"port":3000,"family":"v4"},"role":"app.user","state":"active","lifetime":604800,"created_at":1795800010000,"invite_expires_at":1796404810000,"owner_id":"u_1","owner_name":"Ada","owner_provider":"Google","grantee_id":"u_2","grantee_name":"Bob","not_after":1796404810000}}';

  it("POSTs an empty body to the share's repin route and reads the share back", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const s = await bound(fake(200, HELD, seen)).repinShare('shr_01JDX5Q0Z8K3M4N5P6R7S8T9AP');
    expect(seen[0]?.url).toBe('/v1/shares/shr_01JDX5Q0Z8K3M4N5P6R7S8T9AP/repin');
    expect(seen[0]?.init?.method).toBe('POST');
    expect(seen[0]?.init?.body ?? '').toBe('');
    expect(s.held).toBeUndefined();
    expect(s.upstream).toEqual({ port: 3000, family: 'v4' });
  });

  it('a refusal is the problem the control plane named', async () => {
    for (const [status, code] of [
      [401, 'reauth_required'],
      [409, 'conflict'],
      [409, 'engine_outdated'],
      [503, 'unavailable'],
    ] as const) {
      const err = await bound(fake(status, problem(status, code)))
        .repinShare(SHR)
        .catch((e: unknown) => e);
      expect((err as ProblemError).problem.code).toBe(code);
    }
  });
});

describe('HttpApi: own tabs (ADR-0014)', () => {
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

  it('mints with tab.create.request and gives the URL back', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const url = `https://${LABEL}.u.lem.test/__lem/tab/land#i=${I}&c=${B}`;
    expect(await bound(fake(201, JSON.stringify({ url }), seen)).createTab({ ...REQ, copy: 'ask' })).toBe(
      url,
    );
    expect(seen[0]?.url).toBe('/v1/tabs');
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ ...REQ, copy: 'ask' });
  });

  it('[secure] refuses, before sending, a mint naming a URL or with a binding or open ID of another shape', async () => {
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

  it('[secure] the downgrade call never raises: allow is refused before it is sent', async () => {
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
