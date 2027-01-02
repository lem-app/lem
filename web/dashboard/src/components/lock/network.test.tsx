// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOperation } from '@/api/operations';
import type { HeldGrant, HeldLink } from '@/api/types';
import type { Lem } from '@/app-context';
import type { LockView, Outcome } from '@/lock/keeper';
import { fakeLock, memoryStorage, type FakeLock } from '@/test-lock';
import { ALPHA, armedPage, at, BETA, button, flush, known, network, press, wait } from '@/test-lock-screens';
import { list, machine, OpenDialog, renderSignedIn } from '@/test-utils';
import { KeepAccess } from './KeepAccess';
import { RemoveMachineDialog } from '@/components/dialogs/RemoveMachineDialog';
import { useInventory } from '@/lib/inventory';
import { MAX_MACHINES } from '@/lock/roster';
import { useJoinNetwork } from './JoinNetwork';
import { LockSection } from './LockSection';

vi.mock('@/api/operations', async (real) => ({
  ...(await real<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
}));
const sent = vi.mocked(runOperation);
const docs = () => sent.mock.calls.map(([, , , id, doc]) => ({ at: id, ...doc }));

beforeEach(() => {
  armedPage();
  vi.stubGlobal('localStorage', memoryStorage());
  sent.mockReset();
  sent.mockResolvedValue({ ok: true } as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const LOCKED = known({ m_a: at('locked'), m_b: at('locked') });
const open = (over: Partial<LockView> = {}) =>
  fakeLock({ kept: 'known', state: 'open', checked: true, ...LOCKED, ...over });

async function draw(
  ui: React.ReactNode,
  lock: FakeLock,
  listed = [ALPHA, BETA],
  api: object = {},
  names: Lem['names'] = undefined,
) {
  const r = renderSignedIn(ui, {
    api: {
      machines: async () => ({ machines: listed }),
      resources: async (id: string) => ({ ...list(id, []), access_rev: `r_${id}` }),
      ...api,
    },
    lem: { lock, names },
  });
  await flush();
  return r;
}
const signedFor = (lock: FakeLock) =>
  lock.calls.filter((c) => c.what === 'signNetwork').map((c) => c.args[1]);
const flip = (name: string) => act(async () => screen.getByRole('switch', { name }).click());
const MOST = '128 machines is the most a network can have.';
const card = () => within(screen.getByRole('list', { name: 'In your network' }));

describe('In your network', () => {
  it('a switch a machine, and one touch for all that was switched', async () => {
    const lock = open({ network: network({ members: ['m_a'] }) });
    await draw(<LockSection />, lock);
    const states = card()
      .getAllByRole('switch')
      .map((s) => s.getAttribute('aria-checked'));
    expect(states).toEqual(['true', 'false']);
    expect(screen.queryByRole('button', { name: 'Use passkey' })).toBeNull();
    await flip('beta');
    await flip('alpha');
    expect(signedFor(lock)).toEqual([]);
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([['m_b']]);
  });

  it('what is signed goes with the list that was on the screen', async () => {
    const lock = open({ network: network({ head: 'one', members: ['m_a'] }) });
    await draw(<LockSection />, lock);
    await flip('beta');
    await press('Use passkey');
    expect(lock.calls.find((c) => c.what === 'signNetwork')?.args[0]).toBe('one');
  });

  it('one whose key in the list is another than the one known here stays until it is switched off', async () => {
    const lock = open({ network: network({ members: ['m_x'], rekeyed: ['m_a'] }) });
    await draw(<LockSection />, lock);
    await flip('beta');
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([['m_x', 'm_a', 'm_b']]);
  });

  it('one whose key changed says what to do, and no other does', async () => {
    const lock = open({ network: network({ members: ['m_b'], rekeyed: ['m_a'] }) });
    await draw(<LockSection />, lock);
    const said = () =>
      card()
        .getAllByRole('listitem')
        .map((row) => row.textContent);
    expect(said()).toEqual(['alphaMachine key changed. Verify it, then switch it off and on.', 'beta']);
    act(() => lock.show({ network: network({ members: ['m_b'], rekeyed: ['m_a'], verified: ['m_a'] }) }));
    expect(said()).toEqual(['alphaMachine key changed. Switch it off and on.', 'beta']);
    act(() => lock.show({ network: network({ members: ['m_a', 'm_b'] }) }));
    expect(said()).toEqual(['alpha', 'beta']);
  });

  it('Cancel leaves it as it was', async () => {
    const lock = open({ network: network({ members: ['m_a'] }) });
    await draw(<LockSection />, lock);
    await flip('beta');
    await act(async () => button('Cancel').click());
    expect(screen.getByRole('switch', { name: 'beta' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Use passkey' })).toBeNull();
    expect(signedFor(lock)).toEqual([]);
  });

  it('what was switched goes when another browser signs a list', async () => {
    const lock = open({ network: network({ members: ['m_a'] }) });
    await draw(<LockSection />, lock);
    await flip('beta');
    act(() => lock.show({ network: network({ members: ['m_b'], may: ['m_a', 'm_b'] }) }));
    expect(screen.queryByRole('button', { name: 'Use passkey' })).toBeNull();
  });

  it('names the machines that have not confirmed it, and those with another', async () => {
    const lock = open({
      network: network({ members: ['m_a', 'm_b'], waiting: ['m_a', 'm_b'], split: ['m_b'] }),
    });
    await draw(<LockSection />, lock);
    expect(
      card()
        .getAllByRole('listitem')
        .map((l) => l.textContent),
    ).toEqual(['alphaWaiting for a change', 'betaHas a different list']);
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([['m_a', 'm_b']]);
  });

  it('one that the account no longer lists is there to switch off', async () => {
    const lock = open({ network: network({ members: ['m_a', 'm_removed'] }) });
    await draw(<LockSection />, lock);
    await flip('Not in your list (emoved)');
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([['m_a']]);
  });

  it('a machine whose key nobody vouched for is verified first', async () => {
    const lock = open({ network: network({ members: ['m_a'], may: ['m_a'] }) });
    await draw(<LockSection />, lock);
    expect(card().queryByRole('switch', { name: 'beta' })).toBeNull();
    await act(async () => card().getByRole('button', { name: 'Verify beta' }).click());
    expect(screen.getByRole('heading', { name: 'Verify machine' })).toBeTruthy();
  });

  it('the last one goes by a touch too', async () => {
    const lock = open({ network: network({ members: ['m_a'] }) });
    await draw(<LockSection />, lock);
    await flip('alpha');
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([[]]);
  });

  it('no more than a list can hold, which it says once there is one too many', async () => {
    const members = Array.from({ length: MAX_MACHINES }, (_, i) => `m_${i}`);
    const lock = open({ network: network({ members: members.slice(1) }) });
    await draw(<LockSection />, lock);
    expect(screen.queryByText(MOST)).toBeNull();
    act(() => lock.show({ network: network({ members }) }));
    expect((screen.getByRole('switch', { name: 'alpha' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(MOST)).toBeTruthy();
    act(() => lock.show({ network: network({ members: ['m_a', 'm_b', ...members.slice(2)] }) }));
    expect(screen.queryByText(MOST)).toBeNull();
  });

  it('says that the numbers are used up and by which passkey, accuses nobody, and offers to remove it', async () => {
    const id = Uint8Array.of(7);
    const key = (credentialId: Uint8Array, name: string) => ({
      credentialId,
      aaguid: new Uint8Array(16),
      transports: 0,
      publicKey: Uint8Array.of(1),
      name,
      was: '',
      state: 'in',
      addedAt: 1,
      acceptedBy: [],
    });
    const lock = open({
      network: network({ members: ['m_a'], lastBy: id }),
      passkeys: [key(id, 'Old phone'), key(Uint8Array.of(8), 'Mac')] as never,
    });
    await draw(<LockSection />, lock);
    const alert = screen.getByText(/takes no more changes/).closest('div');
    expect(alert?.textContent).toContain('The last change used this passkey:Old phone');
    expect(alert?.textContent).not.toMatch(/somebody/i);
    expect(
      card()
        .getAllByRole('switch')
        .every((s) => (s as HTMLButtonElement).disabled),
    ).toBe(true);
    await act(async () => button('Remove passkey').click());
    expect(screen.getByRole('heading', { name: 'Remove Old phone?' })).toBeTruthy();
  });
});

describe('a machine that is removed', () => {
  const remove = async (lock: FakeLock) => {
    const revokeMachine = vi.fn(async () => {});
    await draw(<OpenDialog request={{ kind: 'remove-machine', machineId: 'm_b' }} />, lock, undefined, {
      revokeMachine,
    });
    await act(async () => button('Remove').click());
    await flush();
    return revokeMachine;
  };

  it('leaves the account first, then the network by one touch, and says who has yet to hear', async () => {
    const lock = open({ network: network({ members: ['m_a', 'm_b'] }) });
    lock.answer('signNetwork', async () => {
      lock.show({ network: network({ members: ['m_a'], dropped: ['m_b'], waiting: ['m_a'] }) });
      return 'done' satisfies Outcome;
    });
    const revoked = await remove(lock);
    expect(revoked).toHaveBeenCalledWith('m_b', undefined);
    expect(screen.getByRole('heading').textContent).toBe('Remove from your network too?');
    expect(screen.getByRole('list', { name: 'Removed' }).textContent).toBe('beta');
    expect(signedFor(lock)).toEqual([]);
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([['m_a']]);
    expect(screen.getByRole('heading').textContent).toBe('Not everywhere yet');
    expect(screen.getByRole('list', { name: 'Waiting for a change' }).textContent).toBe('alpha');
    act(() => lock.show({ network: network({ members: ['m_a'], dropped: ['m_b'] }) }));
    expect(screen.queryByRole('list', { name: 'Waiting for a change' })).toBeNull();
    expect(screen.getByRole('heading').textContent).toBe('Out of your network');
  });

  it('tells who asked for its removal once the network was asked about, not while that is on the screen', async () => {
    const onRemoved = vi.fn();
    const request = { kind: 'remove-machine', machineId: 'm_b' } as const;
    await draw(
      <RemoveMachineDialog request={request} close={() => {}} onRemoved={onRemoved} />,
      open({ network: network({ members: ['m_a', 'm_b'] }) }),
      undefined,
      { revokeMachine: async () => {} },
    );
    await act(async () => button('Remove').click());
    await flush();
    expect(screen.getByRole('heading').textContent).toBe('Remove from your network too?');
    expect(onRemoved).not.toHaveBeenCalled();
    await act(async () => button('Not now').click());
    expect(onRemoved).toHaveBeenCalledOnce();
  });

  it('names no machine that was removed here before as one that has yet to hear', async () => {
    localStorage.setItem('lem.removed.v1:u_1', '["m_old"]');
    const lock = open({ network: network({ members: ['m_a', 'm_b'] }) });
    lock.answer('signNetwork', async () => {
      const dropped = ['m_old', 'm_b'];
      lock.show({ network: network({ members: ['m_a'], dropped, waiting: dropped }) });
      return 'done';
    });
    await remove(lock);
    await press('Use passkey');
    expect(screen.getByRole('heading').textContent).toBe('Out of your network');
  });

  it('takes along no other whose key in the list is another than the one known here', async () => {
    const lock = open({ network: network({ members: ['m_b'], rekeyed: ['m_a'] }) });
    await remove(lock);
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([['m_a']]);
  });

  it('is the last one: a touch takes it out too', async () => {
    const lock = open({ network: network({ members: ['m_b'] }) });
    await remove(lock);
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([[]]);
  });

  it('is noted here beside those from before', async () => {
    localStorage.setItem('lem.removed.v1:u_1', '["m_old"]');
    await remove(open({ network: null }));
    expect(localStorage.getItem('lem.removed.v1:u_1')).toBe('["m_old","m_b"]');
  });

  it('is noted here whatever is pressed next', async () => {
    const lock = open({ network: network({ members: ['m_a', 'm_b'] }) });
    await remove(lock);
    await act(async () => button('Not now').click());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(signedFor(lock)).toEqual([]);
    expect(localStorage.getItem('lem.removed.v1:u_1')).toBe('["m_b"]');
  });

  it('and so do several at once, by one touch', async () => {
    const lock = open({ network: network({ members: ['m_a', 'm_b', 'm_c'] }) });
    const unseen = (id: string, alias: string) => machine(id, alias, { online: false, last_seen: 1 });
    const revokeMachine = vi.fn(async () => {});
    const listed = [ALPHA, unseen('m_b', 'beta'), unseen('m_c', 'gamma')];
    await draw(<OpenDialog request={{ kind: 'review-machines' }} />, lock, listed, { revokeMachine });
    for (const box of screen.getAllByRole('checkbox')) await act(async () => void fireEvent.click(box));
    await act(async () => button('Remove 2 machines').click());
    await flush();
    expect(within(screen.getByRole('list', { name: 'Removed' })).getAllByRole('listitem')).toHaveLength(2);
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([['m_a']]);
    await act(async () => button('Done').click());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is asked about no more where it is in no list', async () => {
    await remove(open({ network: network({ members: ['m_a'] }) }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

function Join({ id }: { id: string | null }) {
  const { text, buttons } = useJoinNetwork(id);
  return (
    <div data-testid="join">
      {text}
      {buttons}
    </div>
  );
}
const joinText = () => screen.getByTestId('join').textContent;

describe('a machine that is added', () => {
  it('is in the network after a touch in the same flow', async () => {
    const lock = open({ network: network({ members: ['m_a'] }) });
    lock.answer('signNetwork', async () => {
      lock.show({ network: network({ members: ['m_a', 'm_b'] }) });
      return 'done';
    });
    await draw(<Join id="m_b" />, lock);
    expect(joinText()).toContain('Add it to your network?');
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([['m_a', 'm_b']]);
    expect(joinText()).toBe('In your network');
  });

  it('is not after Not now', async () => {
    const lock = open({ network: network({ members: ['m_a'] }) });
    await draw(<Join id="m_b" />, lock);
    await act(async () => button('Not now').click());
    expect(joinText()).toBe('');
    expect(signedFor(lock)).toEqual([]);
  });

  it.each([
    ['the others wait to be kept', { were: ['m_a'] }],
    ['the list takes no more changes', { members: ['m_a'], lastBy: Uint8Array.of(7) }],
  ])('is not asked about while %s', async (_, over) => {
    await draw(<Join id="m_b" />, open({ network: network(over) }));
    expect(joinText()).toBe('');
  });

  it('is not said to be in it where the list has it under the key it had before', async () => {
    const lock = open({ network: network({ members: ['m_a'], rekeyed: ['m_b'] }) });
    await draw(<Join id="m_b" />, lock);
    expect(joinText()).toBe('Machine key changed');
    act(() => lock.show({ network: network({ members: ['m_a', 'm_b'] }) }));
    expect(joinText()).toBe('In your network');
  });

  it('leaves one in whose key in the list is another than the one known here', async () => {
    const lock = open({ network: network({ rekeyed: ['m_a'] }) });
    await draw(<Join id="m_b" />, lock);
    await press('Use passkey');
    expect(signedFor(lock)).toEqual([['m_a', 'm_b']]);
  });

  it('is not where the list can hold no more, and that is said', async () => {
    const members = Array.from({ length: MAX_MACHINES }, (_, i) => `m_${i}`);
    await draw(<Join id="m_b" />, open({ network: network({ members }) }));
    expect(joinText()).toBe(MOST);
  });

  it('is asked about once its own key is known here', async () => {
    const lock = open({ network: network({ members: ['m_a'], may: ['m_a'] }) });
    await draw(<Join id="m_b" />, lock);
    expect(joinText()).toBe('');
    act(() => lock.show({ network: network({ members: ['m_a'] }) }));
    expect(joinText()).toContain('Add it to your network?');
    act(() => lock.show(known({ m_a: at('locked'), m_b: at('changed') })));
    expect(joinText()).toBe('');
  });
});

const grant = (id: string, over: Partial<HeldGrant> = {}): HeldGrant => ({
  id,
  resource: `svc_${id}`,
  grantee: { kind: 'network' },
  not_after: Date.now() + 9e8,
  ended: true,
  ...over,
});
const toAlpha = {
  grantee: { kind: 'machine' as const, machine: 'm_a', key_version: 1, alg: 'Ed25519', key_id: 'k' },
};
const pinned = { keyVersion: 1, keyId: 'k' };

describe('Keep access', () => {
  const ended = (grants: HeldGrant[], over: Partial<LockView> = {}) =>
    open({
      ...known({ m_a: at('locked', { pinned }), m_b: at('locked', { pinned, grants }) }),
      network: network({ were: ['m_a', 'm_b'] }),
      ...over,
    });
  /** The machine takes the list, and what is asked of it. */
  const honest = (lock: FakeLock, grants: HeldGrant[]) => {
    let now = grants;
    const show = (inStep: boolean) =>
      lock.show({
        ...known({ m_a: at('locked', { pinned }), m_b: at('locked', { pinned, inStep, grants: now }) }),
        network: network({ members: inStep ? ['m_a', 'm_b'] : [] }),
      });
    lock.answer('signNetwork', async () => {
      show(true);
      return 'done';
    });
    sent.mockImplementation(async (_a, _s, _w, _id, doc) => {
      const id = 'grant_id' in doc.args ? doc.args.grant_id : '';
      now = now.flatMap((g) =>
        g.id !== id ? [g] : doc.kind === 'link.revoke' ? [] : [{ ...g, ended: undefined } as HeldGrant],
      );
      show(true);
      return { ok: true } as never;
    });
  };

  it('one touch for the list, then every access that ended, by one press', async () => {
    const grants = [grant('1'), grant('2', toAlpha)];
    const lock = ended(grants);
    honest(lock, grants);
    await draw(<KeepAccess />, lock);
    expect(screen.getAllByRole('checkbox').every((c) => (c as HTMLInputElement).checked)).toBe(true);
    expect(sent).not.toHaveBeenCalled();
    await press('Keep access');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Access kept'));
    expect(signedFor(lock)).toEqual([['m_a', 'm_b']]);
    expect(docs()).toMatchObject([
      { at: 'm_b', kind: 'link.renew', args: { rev: 'r_m_b', grant_id: '1', keep: true } },
      { at: 'm_b', kind: 'link.renew', args: { rev: 'r_m_b', grant_id: '2', keep: true } },
    ]);
  });

  it('what is not ticked is not kept', async () => {
    const grants = [grant('1'), grant('2', toAlpha)];
    const lock = ended(grants);
    honest(lock, grants);
    await draw(<KeepAccess />, lock);
    await act(async () => void fireEvent.click(screen.getByRole('checkbox', { name: /^beta$/ })));
    await act(async () => void fireEvent.click(screen.getByRole('checkbox', { name: /^All machines/ })));
    await press('Keep access');
    await waitFor(() => expect(docs()).toHaveLength(2));
    expect(signedFor(lock)).toEqual([['m_a']]);
    expect(docs().map((d) => d.kind)).toEqual(['link.revoke', 'link.renew']);
  });

  it('nor is anything said to be, where all of it was taken away', async () => {
    const grants = [grant('1', toAlpha)];
    const lock = ended(grants, { network: network({ members: ['m_a', 'm_b'] }) });
    honest(lock, grants);
    await draw(<KeepAccess />, lock);
    await act(async () => void fireEvent.click(screen.getByRole('checkbox')));
    await press('Keep access');
    await waitFor(() => expect(screen.queryByTestId('keep-access')).toBeNull());
    expect(docs().map((d) => d.kind)).toEqual(['link.revoke']);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('what could not be taken away says so, and not that it was not kept', async () => {
    const lock = ended([grant('1', toAlpha)], { network: network({ members: ['m_a', 'm_b'] }) });
    sent.mockResolvedValue({ ok: false, error: { code: 'internal', message: '' } } as never);
    await draw(<KeepAccess />, lock);
    await act(async () => void fireEvent.click(screen.getByRole('checkbox')));
    await press('Keep access');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Not removed. Try again.'));
  });

  it('is tried once more where the access there changed since it was read', async () => {
    const grants = [grant('1', toAlpha)];
    const lock = ended(grants, { network: network({ members: ['m_a', 'm_b'] }) });
    honest(lock, grants);
    sent.mockResolvedValueOnce({ ok: false, error: { code: 'changed', message: '' } } as never);
    await draw(<KeepAccess />, lock);
    await press('Keep access');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Access kept'));
    expect(docs().map((d) => d.kind)).toEqual(['link.renew', 'link.renew']);
  });

  it('goes by what the machine says after the press', async () => {
    const lock = ended([grant('1', toAlpha)], { network: network({ members: ['m_a', 'm_b'] }) });
    lock.answer('taken', async () => {
      lock.show(known({ m_a: at('locked', { pinned }), m_b: at('locked', { pinned, grants: [] }) }));
    });
    await draw(<KeepAccess />, lock);
    await press('Keep access');
    expect(sent).not.toHaveBeenCalled();
  });

  it('nothing is kept without the touch', async () => {
    const lock = ended([grant('1')]);
    lock.answer('signNetwork', async () => 'declined');
    await draw(<KeepAccess />, lock);
    await press('Keep access');
    expect(sent).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('No passkey was used.');
  });

  it('not for all machines where the machine did not take the list', async () => {
    const lock = ended([grant('1')]);
    lock.answer('signNetwork', async () => {
      lock.show({ network: network({ members: ['m_a', 'm_b'] }) });
      return 'done';
    });
    await draw(<KeepAccess />, lock);
    await press('Keep access');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Not kept. Try again.'));
    expect(sent).not.toHaveBeenCalled();
  });

  it('not what became access for another since it was shown', async () => {
    const shown = [grant('1', toAlpha)];
    const lock = ended(shown);
    honest(lock, [grant('1')]);
    await draw(<KeepAccess />, lock);
    await press('Keep access');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Not kept. Try again.'));
    expect(sent).not.toHaveBeenCalled();
  });

  const inList = { network: network({ members: ['m_a', 'm_b'] }) };
  const ticks = () => screen.getAllByRole('checkbox').map((c) => (c as HTMLInputElement).checked);

  it.each([
    ['has another key', at('locked', { pinned: { keyVersion: 1, keyId: 'other' } })],
    ['was never met here', at('offline')],
  ])('nothing is given to a machine that %s, nor taken from it', async (_, alpha) => {
    const grants = [grant('1', toAlpha), grant('2')];
    const lock = ended(grants, {
      ...inList,
      ...known({ m_a: alpha, m_b: at('locked', { pinned, inStep: true, grants }) }),
    });
    await draw(<KeepAccess />, lock);
    expect(ticks()).toEqual([false, true]);
    expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).disabled).toBe(true);
    await press('Keep access');
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()).toMatchObject([{ kind: 'link.renew', args: { grant_id: '2' } }]);
    act(() => lock.show(known({ m_a: alpha, m_b: at('locked', { pinned, grants: grants.slice(0, 1) }) })));
    expect(screen.queryByTestId('keep-access')).toBeNull();
  });

  it('nor is there a press while the list of machines is not read', async () => {
    const lock = ended([grant('1', toAlpha), grant('2')]);
    await draw(<KeepAccess />, lock, [ALPHA, BETA], {
      machines: async () => {
        throw new Error('500');
      },
    });
    await press('Keep access');
    expect(button('Keep access').disabled).toBe(true);
    expect(signedFor(lock)).toEqual([]);
    expect(sent).not.toHaveBeenCalled();
  });

  it('nor what the control plane has as removed since, and the press waits for the person to see it', async () => {
    let reload = async () => {};
    const Reload = () => {
      ({ reload } = useInventory());
      return null;
    };
    const grants = [grant('1', toAlpha), grant('2')];
    const lock = ended(grants, inList);
    honest(lock, grants);
    const listed = [ALPHA, BETA];
    const ui = (
      <>
        <KeepAccess />
        <Reload />
      </>
    );
    await draw(ui, lock, listed);
    act(() =>
      lock.show(
        known({ m_a: at('locked', { pinned }), m_b: at('locked', { pinned, inStep: true, grants }) }),
      ),
    );
    await wait();
    expect(button('Keep access').getAttribute('aria-disabled')).toBe('false');
    listed[0] = { ...ALPHA, status: 'revoked' };
    await act(async () => void (await reload()));
    expect(ticks()).toEqual([false, true]);
    expect(button('Keep access').getAttribute('aria-disabled')).toBe('true');
    await press('Keep access');
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()).toMatchObject([{ kind: 'link.renew', args: { grant_id: '2' } }]);
  });

  it('all machines are not let in again by a list with one that was removed here', async () => {
    localStorage.setItem('lem.removed.v1:u_1', '["m_a"]');
    const grants = [grant('1')];
    const lock = ended(grants, {
      ...inList,
      ...known({ m_b: at('locked', { pinned, inStep: true, grants }) }),
    });
    await draw(<KeepAccess />, lock);
    await press('Keep access');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Not kept. Try again.'));
    expect(sent).not.toHaveBeenCalled();
  });

  it('a machine that was removed here is not put back', async () => {
    localStorage.setItem('lem.removed.v1:u_1', '["m_b"]');
    const lock = ended([]);
    await draw(<KeepAccess />, lock);
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    await press('Keep access');
    expect(signedFor(lock)).toEqual([['m_a']]);
  });

  it('to a service on port 22 is told as a shell, while it is ticked', async () => {
    const ssh = { ref: { kind: 'service', id: 'svc_1' }, label: 'ssh', created_at: 0, updated_at: 0 };
    const services = [{ ...ssh, upstream: { kind: 'loopback', port: 22, family: 'v4' } }];
    const resources = async (id: string) => ({ ...list(id, []), ...(id === 'm_b' && { services }) });
    await draw(<KeepAccess />, ended([grant('1')], { network: network() }), [ALPHA, BETA], { resources });
    const LINE = 'This gives a shell to any machine holding a key it accepts.';
    expect(screen.getByText(LINE)).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getByRole('checkbox', { name: /^All machines/ })));
    expect(screen.queryByText(LINE)).toBeNull();
  });

  describe('where both ends of it ended', () => {
    const PORT = { port: 15432, kind: 'tcp' };
    const half: HeldLink = {
      id: '1',
      host: { machine: 'm_b', key_version: 1, alg: 'Ed25519', key_id: 'k' },
      resource: 'svc_1',
      not_after: 1,
      name: 'S',
      ended: true,
      listen: PORT,
    };
    const names = { link: async () => 'beta/postgres' } as never;
    const both = (link: HeldLink, later = link) => {
      const grants = [grant('1', toAlpha)];
      let kept = { grants, links: [later] };
      const view = (links: HeldLink[], g = grants) =>
        known({ m_a: at('locked', { pinned, links }), m_b: at('locked', { pinned, grants: g }) });
      const lock = open({ ...view([link]), network: network({ members: ['m_a', 'm_b'] }) });
      const isLive = <T extends { ended?: true }>(all: T[]) =>
        all.map((x) => ({ ...x, ended: undefined }) as T);
      lock.answer('taken', async () => lock.show(view(kept.links, kept.grants)));
      sent.mockImplementation(async (_a, _s, _w, _id, doc) => {
        if (doc.kind === 'link.renew') kept = { ...kept, grants: isLive(kept.grants) };
        if (doc.kind === 'link.set') kept = { ...kept, links: isLive(kept.links) };
        if (doc.kind === 'link.revoke') kept = { ...kept, grants: [] };
        if (doc.kind === 'link.remove') kept = { ...kept, links: [] };
        lock.show(view(kept.links, kept.grants));
        return { ok: true } as never;
      });
      return lock;
    };

    it('it is one row, with its port, and is kept at both', async () => {
      await draw(<KeepAccess />, both(half), [ALPHA, BETA], {}, names);
      expect(screen.getAllByRole('checkbox', { name: /^alpha.*Service.*127\.0\.0\.1:15432/ })).toHaveLength(
        1,
      );
      await press('Keep access');
      await waitFor(() => expect(docs()).toHaveLength(2));
      expect(docs()).toMatchObject([
        { at: 'm_b', kind: 'link.renew', args: { grant_id: '1', keep: true } },
        {
          at: 'm_a',
          kind: 'link.set',
          args: {
            rev: 'r_m_a',
            link_id: '1',
            host: half.host,
            name: 'postgres',
            machine_name: 'beta',
            listen: PORT,
          },
        },
      ]);
    });

    it('it shows an HTTP port as the machine does', async () => {
      const web = { ...half, listen: { port: 8080, kind: 'http' } };
      await draw(<KeepAccess />, both(web), [ALPHA, BETA], {}, names);
      expect(screen.getByText('http://postgres.beta.localhost:8080')).toBeTruthy();
    });

    it('it is dropped at both', async () => {
      await draw(<KeepAccess />, both(half), [ALPHA, BETA], {}, names);
      await act(async () => void fireEvent.click(screen.getByRole('checkbox', { name: /^alpha.*Service/ })));
      await press('Keep access');
      await waitFor(() =>
        expect(docs().map((d) => `${d.at} ${d.kind}`)).toEqual(['m_b link.revoke', 'm_a link.remove']),
      );
    });

    it('not with a port other than was shown', async () => {
      await draw(
        <KeepAccess />,
        both(half, { ...half, listen: { port: 22, kind: 'tcp' } }),
        [ALPHA, BETA],
        {},
        names,
      );
      await press('Keep access');
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Not kept. Try again.'));
      expect(docs().map((d) => d.kind)).not.toContain('link.set');
    });
  });

  it('the first list names every machine that Lock was turned on on', async () => {
    const lock = open({ network: network() });
    await draw(<KeepAccess isNew />, lock);
    await press('Keep access');
    expect(signedFor(lock)).toEqual([['m_a', 'm_b']]);
  });

  it.each([
    ['where there is a list', { members: ['m_a'] }, true],
    ['where there is a list with nobody in it', { members: [] }, true],
    ['where there was none before, but for a new Lock', {}, false],
  ])('no machine is offered %s', async (_, over, isNew) => {
    await draw(<KeepAccess isNew={isNew} />, open({ network: network(over) }));
    expect(screen.queryByTestId('keep-access')).toBeNull();
  });
});

describe('until machines keep such a list, nobody hears of one', () => {
  const WORDS = /network|All machines|Keep access|Between your machines/i;
  const screens: [string, React.ReactNode][] = [
    ['Lock in Settings', <LockSection key="s" />],
    ['after Lock was turned on', <KeepAccess key="k" isNew />],
    ['a machine that was added', <Join key="j" id="m_b" />],
    ['removing a machine', <OpenDialog key="r" request={{ kind: 'remove-machine', machineId: 'm_b' }} />],
  ];
  it.each(screens)('%s', async (_, ui) => {
    await draw(ui, open({ network: null }), [ALPHA, BETA], { revokeMachine: async () => {} });
    expect(document.body.textContent).not.toMatch(WORDS);
    const remove = screen.queryByRole('button', { name: 'Remove' });
    if (remove === null) return;
    await act(async () => remove.click());
    await flush();
    expect(document.body.textContent).not.toMatch(WORDS);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
  it.each([
    ['Lock in Settings', <LockSection key="s" />],
    ['after Lock was turned on', <KeepAccess key="k" isNew />],
  ])('nor where there is one machine: %s', async (_, ui) => {
    const one = { ...known({ m_a: at('locked') }), network: network({ may: ['m_a'] }) };
    await draw(ui, open(one), [ALPHA]);
    expect(document.body.textContent).not.toMatch(WORDS);
  });
  it('but for the list from when there were two', async () => {
    await draw(<LockSection />, open({ network: network({ head: 'one', members: ['m_a'] }) }), [ALPHA]);
    expect(card().getAllByRole('switch')).toHaveLength(1);
  });
  it('nor before this browser is unlocked', async () => {
    await draw(<LockSection />, open({ state: 'locked', network: network({ members: ['m_a'] }) }));
    expect(document.body.textContent).not.toMatch(WORDS);
  });
  it('nor with Lock off', async () => {
    await draw(<LockSection />, fakeLock({ offered: true, kept: 'none' }), [machine('m_a', 'alpha')]);
    expect(document.body.textContent).not.toMatch(WORDS);
  });
});
