// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the fake machines have of each other's services (fakecp/between.mjs).

import { expect, type Page } from '@playwright/test';
import { D, RES, cpState } from './rt.ts';

export const ALPHA = RES.termA.machine;
export const BETA = RES.termB.machine;
export const POSTGRES = 'svc_01JDX5Q0Z8K3M4N5P6R7S8T9V1';
export const SSH = 'svc_01JDX5Q0Z8K3M4N5P6R7S8T9V2';
export const GRANT = 'mgr_01JDX5Q0Z8K3M4N5P6R7S8T9W1';
export const DAY = 86_400_000;

export interface Side {
  services?: { id: string; label: string; port: number }[];
  grants?: { id: string; resource: string; grantee: object; not_after: number; ending?: true }[];
  links?: { id: string; host: object; resource: string; not_after: number; label: string; listen?: { port: number; kind: string }; state?: string }[];
  attached?: { resource: string; machine: string }[];
  held?: true;
  key?: object;
}
type Sides = Record<string, Side>;

export async function between(page: Page, said: Sides | null = null): Promise<Sides> {
  const r = await page.request.post(`${D}/__rt/between`, { data: JSON.stringify(said) });
  expect(r.status()).toBe(200);
  return (await r.json()) as Sides;
}

/** The key the fake control plane lists for a machine. */
export const keyOf = async (page: Page, machine: string): Promise<object> => ({ machine, key_version: 1, ...(await between(page))[machine]?.key });

/** alpha has a postgres and an ssh; with `given`, beta has the postgres and knows it. */
export async function twoMachines(page: Page, { given = false, alpha = {}, beta = {} }: { given?: boolean; alpha?: Side; beta?: Side } = {}): Promise<void> {
  const services = [
    { id: POSTGRES, label: 'postgres', port: 5432 },
    { id: SSH, label: 'ssh', port: 22 },
  ];
  await between(page, { [ALPHA]: { services }, [BETA]: {} });
  const not_after = Date.now() + 89 * DAY;
  const toBeta = { kind: 'machine', ...(await keyOf(page, BETA)) };
  const grants = given ? [{ id: GRANT, resource: POSTGRES, grantee: toBeta, not_after }] : [];
  const links = given ? [{ id: GRANT, host: await keyOf(page, ALPHA), resource: POSTGRES, not_after, label: 'alpha/postgres' }] : [];
  await between(page, { [ALPHA]: { services, grants, ...alpha }, [BETA]: { links, ...beta } });
}

/** The operations of this that the machines opened since. */
export async function asked(since: number): Promise<{ machine: string; kind: string; args: Record<string, unknown> }[]> {
  const { operations } = await cpState();
  return operations
    .filter((o) => o.at >= since && /^(service|link)\./.test(o.doc.kind))
    .map(({ machine, doc }) => ({ machine, kind: doc.kind, args: doc.args }));
}
