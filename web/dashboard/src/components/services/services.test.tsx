// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import { OperationUnsettled, runOperation } from '@/api/operations';
import type {
  HeldLink,
  LinkItem,
  MachineSummary,
  OperationDoc,
  ResourceListResponse,
  ServiceItem,
} from '@/api/types';
import { MachineView } from '@/components/MachineView';
import { CopiedMachines } from '@/components/MachineNotices';
import { noteRemoved } from '@/lib/removed';
import { leavePage, tabStorage } from '@/lib/sharing';
import type { LockView } from '@/lock/keeper';
import { waitingTrip } from '@/session/step-up';
import { fakeLock, memoryStorage, type FakeLock } from '@/test-lock';
import { armedPage, at, button, flush, known, network, press, wait } from '@/test-lock-screens';
import { backFrom, list, machine, renderSignedIn } from '@/test-utils';

vi.mock('@/api/operations', async (real) => ({
  ...(await real<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
}));
const sent = vi.mocked(runOperation);
type ListedGrant = NonNullable<ResourceListResponse['machine_grants']>[number];
const docs = () => sent.mock.calls.map(([, , , id, doc]) => ({ at: id, ...doc }));

const FAR = Date.now() + 89 * 86_400_000;
const K = { alg: 'Ed25519', key_id: 'k' };
const key = (id: string) => ({ machine: id, key_version: 1, ...K });
const DEVBOX = machine('m_b', 'devbox', { key: K });
const LAPTOP = machine('m_a', 'laptop', { key: K });
const OLD = machine('m_c', 'old', { key: K });

const service = (id: string, label: string, port = 5432): ServiceItem => ({
  ref: { kind: 'service', id },
  label,
  created_at: 0,
  updated_at: 0,
  upstream: { kind: 'loopback', port, family: 'v4' },
});
const grant = (over: Partial<ListedGrant> = {}): ListedGrant => ({
  id: 'mgr_1',
  resource: 'svc_1',
  grantee: { kind: 'machine', ...key('m_a') },
  not_after: FAR,
  ...over,
});
const link = (over: Partial<LinkItem> = {}): LinkItem => ({
  id: 'mgr_1',
  host: key('m_b'),
  resource: 'svc_1',
  not_after: FAR,
  label: 'devbox/postgres',
  ...over,
});

type Lists = Record<string, Partial<ResourceListResponse>>;
let lists: Lists;

/** A machine that does as it is told. */
function obey(id: string, doc: OperationDoc): void {
  const l = (lists[id] ??= {});
  const grants = l.machine_grants ?? [];
  if (doc.kind === 'link.grant') {
    const { grant_id, grantee, not_after } = doc.args;
    l.machine_grants = [...grants, { id: grant_id, resource: doc.target.id, grantee, not_after }];
  }
  if (doc.kind === 'link.revoke') l.machine_grants = grants.filter((g) => g.id !== doc.args.grant_id);
  if (doc.kind === 'link.set')
    l.links = (l.links ?? []).map((x) => {
      const { listen, not_after } = doc.args;
      return x.id !== doc.args.link_id ? x : { ...x, not_after, listen };
    });
  if (doc.kind === 'service.create')
    l.services = [...(l.services ?? []), service('svc_new', doc.args.label, doc.args.port)];
}

beforeEach(() => {
  armedPage();
  vi.stubGlobal('localStorage', memoryStorage());
  history.replaceState(null, '', '/machines/m_b');
  lists = {
    m_b: { access_rev: 'rb', services: [service('svc_1', 'postgres'), service('svc_2', 'ssh', 22)] },
    m_a: { access_rev: 'ra' },
  };
  sent.mockReset();
  sent.mockImplementation(async (_a, _s, _w, id, doc) => {
    obey(id, doc);
    return {
      ok: true,
      ...(doc.kind === 'service.create' && { ref: { kind: 'service', id: 'svc_new' } }),
    } as never;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function page(
  id: string,
  {
    machines = [LAPTOP, DEVBOX],
    lock,
    api = {},
    sealed = {},
  }: { machines?: MachineSummary[]; lock?: FakeLock; api?: object; sealed?: Record<string, string> } = {},
) {
  const r = renderSignedIn(<MachineView machineId={id} />, {
    api: {
      machines: async () => ({ machines }),
      resources: async (m: string) => ({ ...list(m, []), ...lists[m] }),
      ...api,
    },
    lem: {
      ...(lock && { lock }),
      names: { link: async (_: string, l: HeldLink) => sealed[l.name ?? ''] ?? null } as never,
    },
  });
  await flush();
  await flush();
  return r;
}
const click = (name: string | RegExp) => act(async () => screen.getByRole('button', { name }).click());
const flip = (name: string) => act(async () => screen.getByRole('switch', { name }).click());
const rows = (name: string) =>
  within(screen.getByRole('list', { name }))
    .getAllByRole('listitem')
    .map((x) => x.textContent);
const type = (label: string, value: string) =>
  act(async () => void fireEvent.change(screen.getByLabelText(label), { target: { value } }));

describe('Services', () => {
  it('each with its address and who has access', async () => {
    lists.m_b = {
      ...lists.m_b,
      services: [service('svc_1', 'postgres'), service('svc_2', 'ssh', 22), service('svc_3', 'web', 80)],
      machine_grants: [
        grant(),
        grant({ id: 'mgr_2', grantee: { kind: 'machine', ...key('m_c') } }),
        grant({ id: 'mgr_3', resource: 'svc_2', grantee: { kind: 'network' } }),
      ],
    };
    await page('m_b', { machines: [LAPTOP, DEVBOX, OLD] });
    expect(rows('Services')).toEqual([
      'postgres127.0.0.1:5432·2 machinesAccess',
      'ssh127.0.0.1:22·All machinesAccess',
      'web127.0.0.1:80·No machineAccess',
    ]);
  });

  it('says when access ends where nothing renews it', async () => {
    lists.m_b = { ...lists.m_b, machine_grants: [grant({ not_after: Date.now() + 9.5 * 86_400_000 })] };
    await page('m_b');
    expect(rows('Services')[0]).toContain('1 machineEnds in 9 days');
  });

  it('is added by a port and a name that can be typed', async () => {
    await page('m_b');
    await click('Add service');
    await type('Port', '6379');
    await type('Name', 'Redis Cache');
    expect(screen.getByText('Lower-case letters, digits and hyphens, 31 at most.')).toBeTruthy();
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Add service' })).toHaveProperty(
      'disabled',
      true,
    );
    await type('Name', 'postgres');
    expect(
      screen.getByText('This machine already has a service named postgres. Try postgres-2.'),
    ).toBeTruthy();
    await type('Name', 'redis');
    await act(async () =>
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Add service' }).click(),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(docs()).toMatchObject([
      { at: 'm_b', kind: 'service.create', args: { label: 'redis', port: 6379 } },
    ]);
    expect(rows('Services')).toHaveLength(3);
  });

  it("another user's program is told of, and is taken only by a press on that", async () => {
    const listener = { uid: 999, user: 'ollama' };
    sent.mockResolvedValueOnce({
      ok: false,
      error: { code: 'foreign_listener', message: 'x', listener },
    } as never);
    await page('m_b');
    await click('Add service');
    await type('Port', '9999');
    await type('Name', 'x');
    const inside = within(screen.getByRole('dialog'));
    await act(async () => inside.getByRole('button', { name: 'Add service' }).click());
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('another user, UID 999 (ollama)');
    await act(async () => void fireEvent.click(button('Add anyway'), { detail: 2 }));
    expect(docs()).toHaveLength(1);
    await press('Add anyway');
    await waitFor(() => expect(docs()).toHaveLength(2));
    expect(docs()[1]?.args).toMatchObject({ port: 9999, listener_uid: 999 });
  });

  it('nothing is added at a machine that is offline', async () => {
    await page('m_b', { machines: [LAPTOP, { ...DEVBOX, online: false }] });
    expect(button('Add service').disabled).toBe(true);
  });
});

describe('Access', () => {
  it('goes to the machines that were switched on, by one press', async () => {
    await page('m_b', { machines: [LAPTOP, DEVBOX, OLD] });
    await click('Access: postgres');
    await flip('laptop');
    expect(sent).not.toHaveBeenCalled();
    await press('Give access');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Give access' })).toBeNull());
    expect(docs()).toMatchObject([
      {
        at: 'm_b',
        kind: 'link.grant',
        target: { kind: 'service', id: 'svc_1' },
        args: { rev: 'rb', grantee: { kind: 'machine', ...key('m_a') }, display: 'laptop' },
      },
    ]);
    expect(rows('Services')[0]).toContain('1 machine');
  });

  it('takes no press that began before its words', async () => {
    await page('m_b');
    await click('Access: postgres');
    await flip('laptop');
    await act(async () => void fireEvent.click(button('Give access'), { detail: 1 }));
    expect(sent).not.toHaveBeenCalled();
  });

  it('to all machines is one switch, and the others are then its', async () => {
    await page('m_b');
    await click('Access: postgres');
    await flip('All machines');
    const laptop = screen.getByRole('switch', { name: 'laptop' }) as HTMLButtonElement;
    expect([laptop.getAttribute('aria-checked'), laptop.disabled]).toEqual(['true', true]);
    await press('Give access');
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()[0]?.args).toMatchObject({ grantee: { kind: 'network' } });
  });

  it('is taken by the machine at once', async () => {
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_b');
    await click('Access: postgres');
    await flip('laptop');
    await press('Save');
    await waitFor(() =>
      expect(docs()).toMatchObject([{ at: 'm_b', kind: 'link.revoke', args: { grant_id: 'mgr_1' } }]),
    );
  });

  it('that the machine did not take is kept for it, and reads as ending until it has', async () => {
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    sent.mockRejectedValue(new Error('dropped'));
    const revokeMachineGrant = vi.fn(async () => {
      lists.m_b = { ...lists.m_b, machine_grants: [grant({ ending: true })] };
    });
    await page('m_b', { api: { revokeMachineGrant } });
    await click('Access: postgres');
    await flip('laptop');
    await press('Save');
    await waitFor(() => expect(screen.getByText('Ending')).toBeTruthy());
    expect(revokeMachineGrant).toHaveBeenCalledWith('m_b', 'mgr_1');
    expect(rows('Services')[0]).toContain('No machine');
  });

  it('asks for a new sign-in, and then for the press again', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    sent.mockRejectedValueOnce(new OperationUnsettled('', true, 'reauth_required'));
    const { unmount } = await page('m_b');
    await click('Access: postgres');
    await flip('laptop');
    await press('Give access');
    await waitFor(() => expect(to).toHaveBeenCalledTimes(1));
    unmount();
    expect(backFrom(to.mock.calls[0]?.[0] ?? '')).toBe('/machines/m_b?service=svc_1&to=m_a');
    sent.mockClear();
    await page('m_b');
    expect(screen.getByRole('switch', { name: 'laptop' }).getAttribute('aria-checked')).toBe('true');
    expect(location.search).toBe('');
    expect(sent).not.toHaveBeenCalled();
    await press('Give access');
    await waitFor(() => expect(docs().map((d) => d.kind)).toEqual(['link.grant']));
  });

  it('that changed meanwhile is not given again without a press', async () => {
    let n = 0;
    sent.mockImplementation(async (_a, _s, _w, id, doc) => {
      if (doc.kind === 'link.grant' && n++ === 0)
        return { ok: false, error: { code: 'changed', message: 'x' } } as never;
      obey(id, doc);
      return { ok: true } as never;
    });
    await page('m_b');
    await click('Access: postgres');
    await flip('laptop');
    lists.m_b = { ...lists.m_b, access_rev: 'r2' };
    await press('Give access');
    await waitFor(() => expect(screen.getByText('Access changed. Check it and try again.')).toBeTruthy());
    expect(docs().map((d) => d.kind)).toEqual(['link.grant']);
    await press('Give access');
    await waitFor(() => expect(docs()).toHaveLength(2));
    expect(docs()[1]?.args).toMatchObject({ rev: 'r2' });
  });

  it('that was switched off is taken away, though a new sign-in is asked for the rest', async () => {
    vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    sent.mockImplementation(async (_a, _s, _w, id, doc) => {
      if (doc.kind === 'link.grant') throw new OperationUnsettled('', true, 'reauth_required');
      obey(id, doc);
      return { ok: true } as never;
    });
    await page('m_b', { machines: [LAPTOP, DEVBOX, OLD] });
    await click('Access: postgres');
    await flip('laptop');
    await flip('old');
    await press('Save');
    await waitFor(() => expect(leavePage.to).toHaveBeenCalled());
    expect(docs().map((d) => d.kind)).toEqual(['link.revoke', 'link.grant']);
  });

  it('waits again when what the press covers changes', async () => {
    await page('m_b', { machines: [LAPTOP, DEVBOX, OLD] });
    await click('Access: postgres');
    await flip('laptop');
    await wait();
    await flip('old');
    await act(async () => {
      fireEvent.pointerDown(button('Give access'));
      fireEvent.click(button('Give access'), { detail: 1 });
    });
    expect(sent).not.toHaveBeenCalled();
  });

  it('that is over is given again', async () => {
    lists.m_b = { ...lists.m_b, machine_grants: [grant({ not_after: 1 })] };
    await page('m_b');
    await click('Access: postgres');
    expect(screen.getByText('Ended')).toBeTruthy();
    await flip('laptop');
    await press('Give access');
    await waitFor(() => expect(docs().map((d) => d.kind)).toEqual(['link.grant']));
  });

  it('that a machine had under another key is said to be so, and is given to the new one in its place', async () => {
    const old = { kind: 'machine' as const, ...key('m_a'), key_id: 'old' };
    lists.m_b = { ...lists.m_b, machine_grants: [grant({ grantee: old })] };
    await page('m_b');
    expect(rows('Services')[0]).toContain('No machine');
    await click('Access: postgres');
    expect(screen.getByText('Machine changed')).toBeTruthy();
    await flip('laptop');
    await press('Give access');
    await waitFor(() => expect(docs().map((d) => d.kind)).toEqual(['link.revoke', 'link.grant']));
    expect(docs()[1]?.args).toMatchObject({ grantee: key('m_a') });
  });

  it('refused by the machine is told in the words of the page', async () => {
    sent.mockResolvedValue({
      ok: false,
      error: { code: 'invalid_argument', message: 'not_after is too far ahead' },
    } as never);
    await page('m_b');
    await click('Access: postgres');
    await flip('laptop');
    await press('Give access');
    await waitFor(() => expect(screen.getByText('The machine refused this. Try again.')).toBeTruthy());
  });

  it('says what port 22 gives', async () => {
    await page('m_b');
    const LINE = 'This gives a shell to any machine holding a key it accepts.';
    await click('Access: ssh');
    expect(screen.queryByText(LINE)).toBeNull();
    await flip('laptop');
    expect(screen.getByText(LINE)).toBeTruthy();
  });

  it('a dot at each machine that is connected now', async () => {
    lists.m_b = {
      ...lists.m_b,
      machine_grants: [grant()],
      attached: [
        { resource: 'svc_1', machine: 'm_a' },
        { resource: 'svc_2', machine: 'm_c' },
      ],
    };
    await page('m_b', { machines: [LAPTOP, DEVBOX, OLD] });
    await click('Access: postgres');
    expect(screen.getAllByText('Connected')).toHaveLength(1);
    expect(screen.getByText('Connected').parentElement?.textContent).toContain('laptop');
  });

  describe('with Lock on', () => {
    const pinned = { keyVersion: 1, keyId: 'mine' };
    const lock = (grants: ListedGrant[] | null, members = ['m_a', 'm_b']) =>
      fakeLock({
        kept: 'known',
        state: 'open',
        checked: true,
        ...known({
          m_a: at('locked', { pinned, inStep: true, grants: [], links: [] }),
          m_b: at('locked', { pinned, inStep: true, grants, links: [] }),
        }),
        network: network({ members }),
      });

    it('is what the machine signed, and not what the list says or leaves out', async () => {
      lists.m_b = { ...lists.m_b, machine_grants: [grant({ id: 'mgr_x', grantee: { kind: 'network' } })] };
      const signed = grant({ grantee: { kind: 'machine', ...key('m_a'), key_id: 'mine' } });
      await page('m_b', { lock: lock([signed]) });
      await click('Access: postgres');
      expect(screen.getByRole('switch', { name: 'All machines' }).getAttribute('aria-checked')).toBe('false');
      expect(screen.getByText('Ending')).toBeTruthy();
    });

    it('goes to the key that this browser holds the machine to', async () => {
      await page('m_b', { lock: lock([]) });
      await click('Access: postgres');
      await flip('laptop');
      await press('Give access');
      await waitFor(() => expect(docs()).toHaveLength(1));
      expect(docs()[0]?.args).toMatchObject({ grantee: { machine: 'm_a', key_id: 'mine' } });
    });

    it('not to one outside the network', async () => {
      await page('m_b', { lock: lock([], ['m_b']) });
      await click('Access: postgres');
      expect(screen.getByText('Not in your network')).toBeTruthy();
      expect(screen.queryByRole('switch', { name: 'laptop' })).toBeNull();
    });

    const stillLocked = at('locked', { pinned, behind: true, grants: [], links: [] });
    it.each<[string, Partial<LockView>]>([
      ['open', { state: 'open' }],
      ['locked', { state: 'locked' }],
      ['off, and on at this machine', { state: 'off', network: null, ...known({ m_b: stillLocked }) }],
    ])('not to one outside the network leads to Lock in Settings, with Lock %s', async (_, view) => {
      const alone = lock([], ['m_b']);
      alone.show(view);
      await page('m_b', { lock: alone, machines: [LAPTOP, DEVBOX, OLD] });
      await click('Access: postgres');
      await click('Lock settings');
      expect(location.pathname).toBe('/settings/lock');
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('has one whose engine keeps no network updated, and not looked for in Settings', async () => {
      const old = { ...LAPTOP, engine_version: 'lem-0.3.3' };
      await page('m_b', { lock: lock([], ['m_b']), machines: [old, DEVBOX] });
      await click('Access: postgres');
      expect(screen.getByText('Update its Lem Engine first')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Lock settings' })).toBeNull();
    });

    it('to all machines says that it reaches none until another is in the network', async () => {
      const NONE = 'Reaches no machine yet';
      const signed = grant({ grantee: { kind: 'network' } });
      lists.m_b = { ...lists.m_b, machine_grants: [signed] };
      const alone = lock([signed], ['m_b']);
      await page('m_b', { lock: alone });
      expect(rows('Services')[0]).toContain(NONE);
      await click('Access: postgres');
      expect(within(screen.getByRole('dialog')).getByText(NONE)).toBeTruthy();
      await act(async () => alone.show({ network: network({ members: ['m_a', 'm_b'] }) }));
      expect(screen.queryByText(NONE)).toBeNull();
    });

    it('goes by who is in the network, also while one that was removed here is still in it', async () => {
      noteRemoved('u_1', 'm_c');
      await page('m_b', { lock: lock([], ['m_a', 'm_b', 'm_c']), machines: [LAPTOP, DEVBOX, OLD] });
      await click('Access: postgres');
      expect(screen.queryByText('Not in your network')).toBeNull();
      expect(screen.getByRole('switch', { name: 'All machines' })).toHaveProperty('disabled', true);
      expect(screen.queryByRole('switch', { name: 'old' }), 'the one that was removed').toBeNull();
      await flip('laptop');
      await press('Give access');
      await waitFor(() => expect(docs()).toHaveLength(1));
      expect(docs()[0]?.args).toMatchObject({ grantee: { machine: 'm_a', key_id: 'mine' } });
    });

    it('to a service named ssh is told as a shell, whatever port the list gives', async () => {
      lists.m_b = { ...lists.m_b, services: [service('svc_2', 'ssh', 2222), service('svc_1', 'postgres')] };
      await page('m_b', { lock: lock([]) });
      await click('Access: ssh');
      await flip('laptop');
      expect(screen.getByText('This gives a shell to any machine holding a key it accepts.')).toBeTruthy();
    });

    it('of a machine that only the list no longer has can be taken away', async () => {
      const signed = grant({ grantee: { kind: 'machine', ...key('m_a'), key_id: 'mine' } });
      lists.m_b = { ...lists.m_b, machine_grants: [signed] };
      await page('m_b', { lock: lock([signed]), machines: [{ ...LAPTOP, status: 'revoked' }, DEVBOX] });
      await click('Access: postgres');
      expect(screen.queryByText('Ending')).toBeNull();
      await flip('Not in your list (m_a)');
      await press('Save');
      await waitFor(() => expect(docs().map((d) => d.kind)).toEqual(['link.revoke']));
    });

    it('of a machine that is gone shows also where the machine had no room to sign it', async () => {
      noteRemoved('u_1', 'm_a');
      const cut = lock([]);
      const told = cut.view.machines.get('m_b');
      if (told !== undefined)
        cut.show({ machines: new Map([...cut.view.machines, ['m_b', { ...told, accessCut: true }]]) });
      lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
      await page('m_b', { lock: cut });
      await click('Access: postgres');
      expect(screen.getByText('Not in your list (m_a)').parentElement?.textContent).toContain('Ending');
      lists.m_b = {
        ...lists.m_b,
        links: [link({ host: key('m_a') }), link({ id: 'mgr_2', host: key('m_c') })],
      };
      cleanup();
      await page('m_b', { lock: cut });
      expect(rows('From other machines')).toEqual([expect.stringContaining('ending')]);
    });

    it('is not changed where the machine has not said what it is', async () => {
      await page('m_b', { lock: lock(null) });
      expect(rows('Services')[0]).toContain('Could not be checked');
      await click('Access: postgres');
      expect(screen.getByRole('switch', { name: 'laptop' })).toHaveProperty('disabled', true);
    });
  });
});

describe('From other machines', () => {
  const only = () => rows('From other machines');
  it.each([
    ['connected', 'Connected', { state: 'connected' }],
    ['idle', 'Idle', {}],
    ['a port another program has', 'Port in use', { state: 'port_in_use' }],
    ['a port that could not be opened', 'Port could not be opened', { state: 'no_port' }],
    ['another key', 'Machine changed', { state: 'changed' }],
    ['over', 'Ended', { not_after: 1 }],
  ] as [string, string, Partial<LinkItem>][])('%s reads %s', async (_, word, over) => {
    lists.m_a = { access_rev: 'ra', links: [link(over)] };
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_a');
    expect(only()[0]?.toLowerCase()).toContain(`postgres on devbox${word.toLowerCase()}`);
  });

  it('has the command to copy, by the names the machine goes by', async () => {
    lists.m_a = { access_rev: 'ra', links: [link({ label: 'old-name/db' })] };
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_a');
    expect(only()[0]).toContain('postgres on devbox');
    expect(only()[0]).toContain('lem connect db old-name');
  });

  it('a removed machine reads as ending, and offers nothing', async () => {
    lists.m_a = { access_rev: 'ra', links: [link()] };
    await page('m_a', { machines: [LAPTOP, { ...DEVBOX, status: 'revoked' }] });
    expect(only()[0]).toContain('ending');
    expect(only()[0]).not.toContain('lem connect');
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('what was taken away there reads as ending', async () => {
    lists.m_a = { access_rev: 'ra', links: [link()] };
    await page('m_a');
    expect(only()[0]).toContain('ending');
  });

  it('one with another key reads as changed, and nothing of it can be switched', async () => {
    lists.m_a = { access_rev: 'ra', links: [link({ host: { ...key('m_b'), key_id: 'old' } })] };
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_a');
    expect(only()[0]).toContain('machine changed');
    expect(screen.getByRole('switch')).toHaveProperty('disabled', true);
  });

  it('a port can be turned off where none could be turned on', async () => {
    const mine = link({ host: { ...key('m_b'), key_id: 'old' }, listen: { port: 15432, kind: 'tcp' } });
    lists.m_a = { access_rev: 'ra', links: [mine] };
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_a');
    await flip('Local port: postgres on devbox');
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()[0]?.args).not.toHaveProperty('listen');
    await waitFor(() => expect(screen.getByRole('switch')).toHaveProperty('disabled', true));
  });

  it('nothing is switched at a machine that is offline', async () => {
    lists.m_a = { access_rev: 'ra', links: [link()] };
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_a', { machines: [{ ...LAPTOP, online: false }, DEVBOX] });
    expect(screen.getByRole('switch')).toHaveProperty('disabled', true);
  });

  it('is one line on a phone, and a press on it opens the rest', async () => {
    lists.m_a = { access_rev: 'ra', links: [link()] };
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_a');
    const rest = screen.getByText('Local port').closest('.max-sm\\:hidden');
    expect(rest?.textContent).toContain('lem connect postgres devbox');
    const line = screen.getByRole('button', { name: 'postgres on devbox' });
    expect(line.getAttribute('aria-expanded')).toBe('false');
    await act(async () => line.click());
    expect(line.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Local port').closest('.max-sm\\:hidden')).toBeNull();
  });

  it('an HTTP port has an address of its own in a browser', async () => {
    lists.m_a = { access_rev: 'ra', links: [link({ listen: { port: 8080, kind: 'http' } })] };
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_a');
    expect(only()[0]).toContain('http://postgres.devbox.localhost:8080HTTP');
  });

  it.each<[string, string, Partial<ResourceListResponse>, number]>([
    ['the port of the service itself', '5432', {}, 5432],
    ['none that the owner may not pick', '', {}, 22],
    ['none that a service here has', '', { services: [service('svc_8', 'mine')] }, 5432],
    [
      'none that another has here',
      '',
      { links: [link(), link({ id: 'mgr_2', resource: 'svc_2', listen: { port: 5432, kind: 'tcp' } })] },
      5432,
    ],
  ])('offers %s', async (_, offered, over, port) => {
    lists.m_a = { access_rev: 'ra', links: [link()], ...over };
    lists.m_b = {
      access_rev: 'rb',
      services: [service('svc_1', 'postgres', port), service('svc_2', 'ssh', 22)],
      machine_grants: [grant(), grant({ id: 'mgr_2', resource: 'svc_2' })],
    };
    await page('m_a');
    await flip('Local port: postgres on devbox');
    expect(screen.getByLabelText('Port')).toHaveProperty('value', offered);
  });

  it('offers the port that only what Lock ended has', async () => {
    const pinned = { keyVersion: 1, keyId: 'k' };
    const ended = {
      ...link({ id: 'mgr_2', resource: 'svc_2', listen: { port: 5432, kind: 'tcp' } }),
      ended: true as const,
    };
    const mine = [link({ name: 'SIGNED' }), ended].map((l) => ({ ...l, label: undefined }));
    const lock = fakeLock({
      kept: 'known',
      state: 'open',
      ...known({
        m_a: at('locked', { pinned, grants: [], links: mine }),
        m_b: at('locked', { pinned, grants: [grant()], links: [] }),
      }),
      network: network({ members: ['m_a', 'm_b'] }),
    });
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_a', { lock, sealed: { SIGNED: 'devbox/postgres' } });
    await flip('Local port: postgres on devbox');
    expect(screen.getByLabelText('Port')).toHaveProperty('value', '5432');
  });

  it('the port is asked for, with who can then reach it, and goes at once', async () => {
    lists.m_a = { access_rev: 'ra', links: [link()] };
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_a');
    await flip('Local port: postgres on devbox');
    expect(sent).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog').textContent).toContain(
      'Any program on laptop can reach postgres on devbox.',
    );
    await type('Port', '80');
    expect(button('Turn on').disabled).toBe(true);
    await type('Port', '15432');
    await click('Turn on');
    await waitFor(() => expect(only()[0]).toContain('127.0.0.1:15432TCP'));
    expect(docs()).toMatchObject([
      {
        at: 'm_a',
        kind: 'link.set',
        args: { rev: 'ra', name: 'postgres', machine_name: 'devbox', listen: { port: 15432, kind: 'tcp' } },
      },
    ]);
    await flip('Local port: postgres on devbox');
    await waitFor(() => expect(docs()).toHaveLength(2));
    expect(docs()[1]?.args).not.toHaveProperty('listen');
    await waitFor(() => expect(only()[0]).not.toContain('127.0.0.1'));
  });

  it("with Lock on, by the machine's word", async () => {
    const pinned = { keyVersion: 1, keyId: 'k' };
    const said = { ...link({ name: 'SIGNED', listen: { port: 15432, kind: 'tcp' } }), label: undefined };
    const lock = fakeLock({
      kept: 'known',
      state: 'open',
      ...known({
        m_a: at('locked', { pinned, grants: [], links: [said] }),
        m_b: at('locked', { pinned, grants: [grant()], links: [] }),
      }),
      network: network({ members: ['m_a', 'm_b'] }),
    });
    lists.m_a = {
      access_rev: 'ra',
      links: [link({ label: 'evil/evil', listen: { port: 1, kind: 'http' } }), link({ id: 'mgr_x' })],
    };
    lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
    await page('m_a', { lock, sealed: { SIGNED: 'devbox/postgres' } });
    expect(only()).toHaveLength(1);
    expect(only()[0]).toContain('lem connect postgres devbox');
    expect(only()[0]).toContain('127.0.0.1:15432TCP');
  });
});

describe('a machine that came back as an older copy', () => {
  let held: boolean;
  let all: MachineSummary[];
  const copySeen = vi.fn<Api['copySeen']>();
  const show = (lock: FakeLock = fakeLock()) =>
    renderSignedIn(<CopiedMachines />, {
      api: {
        machines: async () => ({
          machines: all.map((m) => ({ ...m, ...(held && m === DEVBOX && { held }) })),
        }),
        resources: async (m: string) => list(m, []),
        copySeen,
      },
      lem: { lock },
    });
  beforeEach(() => {
    held = true;
    all = [LAPTOP, DEVBOX];
    copySeen.mockReset();
    copySeen.mockImplementation(async () => void (held = false));
  });

  it.each([
    ['with Lock off', () => fakeLock()],
    ['with Lock on', () => fakeLock({ state: 'open', network: network() })],
    ['in a browser that has not unlocked', () => fakeLock({ state: 'locked' })],
  ])('is told of %s, and it is one press to say it was me', async (_, lock) => {
    show(lock());
    expect(await screen.findAllByRole('region')).toHaveLength(1);
    expect(screen.getByRole('region').textContent).toBe(
      'devboxThis machine connected from an older copy.It was meRemove machine',
    );
    await click('It was me');
    await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
    expect(copySeen).toHaveBeenCalledWith('m_b');
  });

  it('takes a sign-in first where the last one is too long ago, and comes back to where it was', async () => {
    const left = vi.spyOn(leavePage, 'to').mockImplementation(() => undefined);
    copySeen.mockRejectedValue(
      new ProblemError({ type: 'about:blank', title: 'x', status: 401, code: 'reauth_required' }),
    );
    show();
    await screen.findByRole('region');
    history.replaceState(null, '', '/machines');
    await click('It was me');
    await waitFor(() => expect(left).toHaveBeenCalledTimes(1));
    expect(waitingTrip(tabStorage())?.path).toBe('/machines');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says so where it was not saved', async () => {
    copySeen.mockRejectedValue(new Error('offline'));
    show();
    await screen.findByRole('region');
    await click('It was me');
    expect((await screen.findByRole('alert')).textContent).toBe(' Not saved. Try again.');
  });

  it('is not spoken of where it is the only machine', async () => {
    all = [DEVBOX];
    show();
    await flush();
    expect(screen.queryByRole('region')).toBeNull();
  });
});

const WORDS = /Service|Access|From other machines|Local port|network|lem connect|All machines/;

describe('to an account with one machine', () => {
  it('nothing of it is shown', async () => {
    lists.m_b = { access_rev: 'rb' };
    await page('m_b', { machines: [DEVBOX] });
    expect(document.body.textContent).toContain('Terminals');
    expect(document.body.textContent).not.toMatch(WORDS);
  });
  it('but for a service from when there were two', async () => {
    await page('m_b', { machines: [DEVBOX] });
    expect(rows('Services')).toHaveLength(2);
  });
});

describe('to a machine below the version that has it', () => {
  it.each(['m_a', 'm_b'])('nothing of it is shown at %s', async (id) => {
    lists = {};
    await page(id);
    expect(document.body.textContent).toContain('Terminals');
    expect(document.body.textContent).not.toMatch(WORDS);
    expect(screen.queryByRole('switch')).toBeNull();
  });
  it('nor from an address that asks for it, and nothing is sent', async () => {
    lists = {};
    history.replaceState(null, '', '/machines/m_b?service=svc_1&to=all');
    await page('m_b');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sent).not.toHaveBeenCalled();
  });
});

it('no word of it is link', async () => {
  lists.m_a = { access_rev: 'ra', links: [link()], services: [service('svc_9', 'ssh', 22)] };
  lists.m_b = { ...lists.m_b, machine_grants: [grant()] };
  await page('m_a');
  const said = [document.body.textContent];
  await click('Access: ssh');
  await flip('devbox');
  said.push(document.body.textContent);
  for (const x of said) expect(x).not.toMatch(/\blinks?\b/i);
});
