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

import { describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { AppItem, ResourceListResponse, TerminalItem } from '@/api/types';
import { list, machine } from '@/test-utils';
import { InventoryStore } from './inventory';

const term = (id: string, label: string): TerminalItem => ({
  ref: { kind: 'terminal', id },
  label,
  created_at: 0,
  updated_at: 0,
  state: 'running',
  attached: 0,
});
const app = (id: string, label: string): AppItem => ({
  ref: { kind: 'app', id },
  label,
  created_at: 0,
  updated_at: 0,
  upstream: { kind: 'loopback', port: 8080, family: 'v4' },
  published: true,
  reachability: 'reachable',
});

const A = machine('m_a', 'alpha');
const B = machine('m_b', 'beta', { online: false });
const C = machine('m_c', 'gamma');
const GONE = machine('m_x', 'old', { status: 'revoked', online: false });

describe('InventoryStore', () => {
  it('a machine whose list cannot be read hides none of the others', async () => {
    const resources = vi.fn(async (id: string): Promise<ResourceListResponse> => {
      if (id === 'm_c') throw new Error('unexpected 500 from /v1/machines/m_c/resources');
      return id === 'm_a'
        ? list(id, [term('t_1', 'shell'), app('a_1', 'web')])
        : list(id, [term('t_2', 'logs')]);
    });
    const store = new InventoryStore({ machines: async () => ({ machines: [A, B, C, GONE] }), resources });
    await store.reload();
    const s = store.getSnapshot();
    expect(s.loading).toBe(false);
    expect(s.machines.state === 'ok' && s.machines.value).toHaveLength(4);
    expect(s.active.map((m) => m.alias)).toEqual(['alpha', 'beta', 'gamma']);
    expect(s.terminals.map((e) => [e.machine.alias, e.item.label])).toEqual([
      ['alpha', 'shell'],
      ['beta', 'logs'],
    ]);
    expect(s.apps.map((e) => [e.machine.alias, e.item.label])).toEqual([['alpha', 'web']]);
    expect(s.unreadable).toEqual([{ machine: C, message: 'unexpected 500 from /v1/machines/m_c/resources' }]);
    expect(s.resources.m_c?.state).toBe('error');
    // A removed machine is not read.
    expect(resources.mock.calls.map((c) => c[0]).sort()).toEqual(['m_a', 'm_b', 'm_c']);
    expect(s.resources.m_x).toBeUndefined();
  });

  it('says when a machine has not reported yet', async () => {
    const notReported = new ProblemError({
      type: 'about:blank',
      title: 'Not reported yet',
      status: 409,
      code: 'not_reported',
    });
    const store = new InventoryStore({
      machines: async () => ({ machines: [A] }),
      resources: async () => {
        throw notReported;
      },
    });
    await store.reload();
    expect(store.getSnapshot().unreadable[0]?.message).toBe(
      'It has not reported its terminals and apps yet.',
    );
  });

  it('the machines failing is an error of its own', async () => {
    const store = new InventoryStore({
      machines: async () => {
        throw new Error('offline');
      },
      resources: async (id) => list(id, []),
    });
    await store.reload();
    expect(store.getSnapshot().machines).toEqual({ state: 'error', message: 'offline' });
    expect(store.getSnapshot().loading).toBe(false);
  });

  it("an offline machine's terminals and apps come after the online machines', in order otherwise", async () => {
    const resources = async (id: string) =>
      list(id, [term(`t_${id}_1`, `${id} one`), app(`a_${id}`, `${id} app`), term(`t_${id}_2`, `${id} two`)]);
    const store = new InventoryStore({ machines: async () => ({ machines: [B, A, C] }), resources });
    await store.reload();
    const s = store.getSnapshot();
    expect(s.active.map((m) => m.alias)).toEqual(['beta', 'alpha', 'gamma']);
    expect(s.terminals.map((e) => e.item.label)).toEqual([
      'm_a one',
      'm_a two',
      'm_c one',
      'm_c two',
      'm_b one',
      'm_b two',
    ]);
    expect(s.apps.map((e) => e.item.label)).toEqual(['m_a app', 'm_c app', 'm_b app']);
  });

  it('reads one machine again, keeping the others, and notifies', async () => {
    let items = [term('t_1', 'shell')];
    const resources = vi.fn(async (id: string) => (id === 'm_a' ? list(id, items) : list(id, [])));
    const store = new InventoryStore({ machines: async () => ({ machines: [A, C] }), resources });
    await store.reload();
    const seen = vi.fn();
    store.subscribe(seen);
    items = [term('t_1', 'shell'), term('t_3', 'new')];
    const got = await store.reloadMachine('m_a');
    expect(got?.resources.map((r) => r.ref.id)).toEqual(['t_1', 't_3']);
    expect(store.getSnapshot().terminals.map((e) => e.item.label)).toEqual(['shell', 'new']);
    expect(resources.mock.calls.filter((c) => c[0] === 'm_c')).toHaveLength(1);
    expect(seen).toHaveBeenCalled();
  });

  it('a machine not known yet reloads everything', async () => {
    let machines = [A];
    const store = new InventoryStore({
      machines: async () => ({ machines }),
      resources: async (id) => list(id, [term(`t_${id}`, id)]),
    });
    await store.reload();
    machines = [A, C];
    const got = await store.reloadMachine('m_c');
    expect(got?.resources[0]?.label).toBe('m_c');
    expect(store.getSnapshot().active).toHaveLength(2);
  });

  it('an older answer never replaces a newer one', async () => {
    const answers: ((r: ResourceListResponse) => void)[] = [];
    const store = new InventoryStore({
      machines: async () => ({ machines: [A] }),
      resources: (id) => new Promise((res) => answers.push((r) => res({ ...r, machine_id: id }))),
    });
    const first = store.reload();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const second = store.reloadMachine('m_a');
    expect(answers).toHaveLength(2);
    answers[1]?.(list('m_a', [term('t_new', 'new')]));
    await second;
    answers[0]?.(list('m_a', [term('t_old', 'old')]));
    await first;
    expect(store.getSnapshot().terminals.map((e) => e.item.label)).toEqual(['new']);
  });

  it('reads at most CONCURRENCY lists at once', async () => {
    let now = 0;
    let most = 0;
    const many = Array.from({ length: 10 }, (_, i) => machine(`m_${i}`, `m${i}`));
    const store = new InventoryStore(
      {
        machines: async () => ({ machines: many }),
        resources: async (id) => {
          now++;
          most = Math.max(most, now);
          await new Promise((r) => setTimeout(r, 1));
          now--;
          return list(id, []);
        },
      },
      3,
    );
    await store.reload();
    expect(most).toBe(3);
    expect(Object.keys(store.getSnapshot().resources)).toHaveLength(10);
  });
});
