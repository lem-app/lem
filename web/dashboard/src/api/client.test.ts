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
import { HttpApi, ProblemError, normaliseUserCode, signInUrl, stepUpUrl, type Fetch } from './client';
import { WireError } from './wire';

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
    const api = new HttpApi(fake(200, `{"machines":[${m}]}`));
    expect((await api.machines()).machines[0]?.alias).toBe('box');
    const bad = new HttpApi(fake(200, `{"machines":[${m.replace('}', ',"owner":"x"}')}]}`));
    await expect(bad.machines()).rejects.toThrow(WireError);
  });

  it('a refusal surfaces as a ProblemError with its code', async () => {
    const api = new HttpApi(fake(401, problem(401, 'reauth_required')));
    const err = await api.lookupEnrollment('BCDFGHJK').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProblemError);
    expect((err as ProblemError).problem.code).toBe('reauth_required');
  });

  it('a problem body whose status disagrees is not trusted', async () => {
    await expect(new HttpApi(fake(500, problem(404, 'not_found'))).machines()).rejects.not.toBeInstanceOf(
      ProblemError,
    );
  });

  it('posts validated JSON, same-origin credentials, and refuses an invalid body before sending', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const api = new HttpApi(fake(204, '', seen));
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
    await new HttpApi(fake(204, '', seen)).revokeMachine('m_1/x');
    expect(seen[0]?.url).toBe('/v1/machines/m_1%2Fx/revoke');
    expect(seen[0]?.init?.method).toBe('POST');
    expect(seen[0]?.init?.body).toBeUndefined();
    const err = await new HttpApi(fake(404, problem(404, 'not_found')))
      .revokeMachine('m_1')
      .catch((e: unknown) => e);
    expect((err as ProblemError).problem.code).toBe('not_found');
  });

  it('a resource list for another machine is refused', async () => {
    const body =
      '{"machine_id":"m_2","state_id":"AAAAAAAAAAAAAAAAAAAAAA","seq":0,"resources":[],"unknown":[]}';
    await expect(new HttpApi(fake(200, body)).resources('m_1')).rejects.toThrow('another machine');
  });

  it('every workspace write goes with keepalive, so one under way outlives the page', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const api = new HttpApi(fake(200, '{"revision":4}', seen));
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
