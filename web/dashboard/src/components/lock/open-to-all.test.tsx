// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeldGrant, HeldLink, ResourceListResponse } from '@/api/types';
import { MachineView } from '@/components/MachineView';
import { noteRemoved } from '@/lib/removed';
import { LockStop, type MachineView as LockedMachine } from '@/lock/keeper';
import { fakeLock, memoryStorage, type FakeLock } from '@/test-lock';
import { armedPage, at, button, flush, known, network, press, wait } from '@/test-lock-screens';
import { list, machine, renderSignedIn } from '@/test-utils';
import { useJoinNetwork } from './JoinNetwork';
import { LockSection } from './LockSection';

const FAR = Date.now() + 89 * 86_400_000;
const MACHINES = [machine('m_a', 'laptop'), machine('m_b', 'devbox'), machine('m_c', 'new')];
const pinned = { keyVersion: 1, keyId: 'k' };
const toAll = (over: Partial<HeldGrant> = {}): HeldGrant => ({
  id: 'mgr_1',
  resource: 'svc_1',
  grantee: { kind: 'network' },
  not_after: FAR,
  ...over,
});
const link: HeldLink = { id: 'mgr_1', host: { machine: 'm_b' }, resource: 'svc_1', not_after: FAR };

beforeEach(() => {
  armedPage();
  vi.stubGlobal('localStorage', memoryStorage());
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function locked(more: Record<string, Partial<LockedMachine>> = {}, members = ['m_a', 'm_b']): FakeLock {
  const one = (id: string) => at('locked', { pinned, inStep: true, grants: [], links: [], ...more[id] });
  return fakeLock({
    kept: 'known',
    state: 'open',
    checked: true,
    ...known({ m_a: one('m_a'), m_b: one('m_b'), m_c: one('m_c') }),
    network: network({ members, may: ['m_a', 'm_b', 'm_c'] }),
  });
}

async function draw(
  ui: React.ReactNode,
  lock: FakeLock,
  b: Partial<ResourceListResponse> = {},
  machines = MACHINES,
) {
  const services = ['postgres', 'ssh'].map((label, i) => ({
    ref: { kind: 'service', id: `svc_${i + 1}` },
    label,
    upstream: { kind: 'loopback', port: 5432, family: 'v4' },
  }));
  renderSignedIn(ui, {
    api: {
      machines: async () => ({ machines }),
      resources: async (id: string) =>
        ({
          ...list(id, []),
          access_rev: `r_${id}`,
          ...(id === 'm_b' && { services, machine_grants: [toAll()], ...b }),
        }) as never,
    },
    lem: { lock, names: { link: async () => null } as never },
  });
  await flush();
  await flush();
}
function Join() {
  const { text, buttons } = useJoinNetwork('m_c');
  return (
    <div>
      {text}
      {buttons}
    </div>
  );
}
const opens = () =>
  within(screen.getByRole('list', { name: 'Open to all machines' }))
    .getAllByRole('listitem')
    .map((l) => l.textContent);
const signed = (lock: FakeLock) => lock.calls.filter((c) => c.what === 'signNetwork').map((c) => c.args[1]);

describe('before the touch that adds a machine to the network', () => {
  it('what is open to all machines is shown', async () => {
    const lock = locked({ m_b: { grants: [toAll()] } });
    await draw(<Join />, lock);
    expect(opens()).toEqual(['postgres on devbox']);
    await press('Use passkey');
    expect(signed(lock)).toEqual([['m_a', 'm_b', 'm_c']]);
  });

  it('nothing is where nothing is open to them', async () => {
    const grantee = { kind: 'machine' as const, machine: 'm_a', key_version: 1, alg: 'Ed25519', key_id: 'k' };
    const one = toAll({ grantee });
    await draw(
      <Join />,
      locked({ m_b: { grants: [one, toAll({ ended: true }), toAll({ not_after: Date.now() })] } }),
    );
    expect(screen.getByText('Add it to your network?')).toBeTruthy();
    expect(screen.queryByText('Open to all machines')).toBeNull();
  });

  it('it is what the machine signed, whatever the control plane says is ending or leaves out', async () => {
    const lock = locked({ m_b: { grants: [toAll(), toAll({ id: 'mgr_2', resource: 'svc_2' })] } });
    await draw(<Join />, lock, { machine_grants: [{ ...toAll(), ending: true }] });
    expect(opens()).toEqual(['postgres on devbox', 'ssh on devbox']);
  });

  it('a machine that does not say is named', async () => {
    const lock = locked();
    lock.answer('taken', async (id) => {
      if (id === 'm_b') throw new LockStop('silent');
    });
    await draw(<Join />, lock);
    expect(opens()).toEqual(['devboxCould not be checked']);
  });

  describe('one in the list that the control plane leaves out', () => {
    const others = MACHINES.filter((m) => m.machine_id !== 'm_b');

    it('is named where it does not say, and the press counts once that has been seen', async () => {
      const lock = locked({ m_b: { grants: [toAll()] } });
      lock.answer('taken', async (id) => {
        if (id === 'm_b') throw new LockStop('silent');
      });
      await draw(<Join />, lock, {}, others);
      expect(opens()).toContainEqual(expect.stringMatching(/Could not be checked$/));
      await act(async () => button('Use passkey').click());
      expect(signed(lock)).toEqual([]);
      await press('Use passkey');
      expect(signed(lock)).toEqual([['m_a', 'm_b', 'm_c']]);
    });

    it('has what it signed shown', async () => {
      await draw(<Join />, locked({ m_b: { grants: [toAll()] } }), {}, others);
      expect(opens()).toHaveLength(1);
    });
  });

  it('it is asked for then, and no press counts before it is there and has been seen', async () => {
    const lock = locked();
    let answer = () => {};
    lock.answer('taken', (id) =>
      id !== 'm_b'
        ? Promise.resolve()
        : new Promise((done) => {
            answer = () => {
              lock.show(
                known({
                  m_a: at('locked', { pinned, grants: [] }),
                  m_b: at('locked', { pinned, grants: [toAll()] }),
                  m_c: at('locked', { pinned, grants: [] }),
                }),
              );
              done();
            };
          }),
    );
    await draw(<Join />, lock);
    await press('Use passkey');
    expect(signed(lock)).toEqual([]);
    await wait();
    await act(async () => answer());
    await flush();
    expect(opens()).toEqual(['postgres on devbox']);
    await act(async () => button('Use passkey').click());
    expect(signed(lock)).toEqual([]);
    await press('Use passkey');
    expect(signed(lock)).toEqual([['m_a', 'm_b', 'm_c']]);
  });

  it('and so it is where it is switched on in Settings, what it opens itself too', async () => {
    const lock = locked({ m_b: { grants: [toAll()] } }, ['m_a']);
    await draw(<LockSection />, lock);
    expect(screen.queryByText('Open to all machines')).toBeNull();
    await act(async () => screen.getByRole('switch', { name: 'devbox' }).click());
    await flush();
    expect(opens()).toEqual(['postgres on devbox']);
    await act(async () => button('Cancel').click());
    expect(screen.queryByText('Open to all machines')).toBeNull();
  });
});

describe('who can use a service that is open to all machines', () => {
  const rows = () =>
    within(screen.getByRole('dialog'))
      .getAllByRole('listitem')
      .map((l) => l.textContent);
  const show = async (lock: FakeLock) => {
    history.replaceState(null, '', '/machines/m_b');
    await draw(<MachineView machineId="m_b" />, lock);
    await act(async () => button('Access: postgres').click());
  };

  it('names each that has yet to be told of it, and each that is not in the network', async () => {
    await show(locked({ m_b: { grants: [toAll()] } }));
    expect(rows()).toEqual(['All machines', 'laptopWaiting for a change', 'newNot in your network']);
  });
  it('and none that has it', async () => {
    await show(locked({ m_a: { links: [link] }, m_b: { grants: [toAll()] } }));
    expect(rows()).toEqual(['All machines', 'laptop', 'newNot in your network']);
  });
  it('and none that has it, while one that was removed is still in the list', async () => {
    noteRemoved('u_1', 'm_c');
    await show(locked({ m_a: { links: [link] }, m_b: { grants: [toAll()] } }, ['m_a', 'm_b', 'm_c']));
    expect(rows()).toEqual(['All machines', 'laptop']);
  });
  it('by the word of a machine that signs, and not by what the control plane says it has', async () => {
    await show(locked({ m_a: { links: [{ ...link, ended: true }] }, m_b: { grants: [toAll()] } }));
    expect(rows()[1]).toBe('laptopWaiting for a change');
  });
});
