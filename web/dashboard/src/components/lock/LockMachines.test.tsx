// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LockStop, STOP_TEXT, type LockView, type MachineView } from '@/lock/keeper';
import { fakeLock } from '@/test-lock';
import { at, button, count, flush, known, showLocked, split, unread } from '@/test-lock-screens';
import { machine } from '@/test-utils';
import { LockMachines, WRONG_CODE } from './LockMachines';

afterEach(cleanup);

async function draw(
  m: Record<string, MachineView>,
  view: Partial<LockView> = {},
  listed?: ReturnType<typeof machine>[],
) {
  const lock = fakeLock({ state: 'open', checked: true, ...known(m), ...view });
  showLocked(<LockMachines />, lock, listed);
  await flush();
  return lock;
}
const row = (name: string) => {
  const li = screen.getByText(name).closest('li');
  if (li === null) throw new Error(`no row ${name}`);
  return li;
};

const more = async (name: string) => {
  await act(async () => button(`More: ${name}`).click());
  return screen.getAllByRole('menuitem').map((i) => i.textContent);
};

describe('machines and Lock', () => {
  it('says what to do with a machine that cannot use the lock', async () => {
    await draw({ m_a: at('locked', { behind: true, stuck: true }), m_b: at('locked', { behind: true }) });
    expect(row('alpha').textContent).toBe('alphaCannot use your lock. Remove it, then add it again.');
    expect(row('beta').textContent).toBe('betaWaiting for a change');
  });

  it('gives no advice where it cannot tell what is wrong, and none that would not help', async () => {
    await draw({ m_a: unread, m_b: at('locked', { stuck: true, unwritable: true }) });
    expect(row('alpha').textContent).toBe('alphaCould not be checked');
    expect(row('beta').textContent).toBe('betaCannot save changes. Check its disk.');
  });

  it('with Lock off, one that will never take that is not said to when it is back', async () => {
    const m_a = split([], { stands: 'offline', on: true });
    await draw({ m_a, m_b: { ...unread, stands: 'offline' } }, { state: 'off' });
    expect(row('alpha').textContent).toBe('alphaStill locked. Remove it, then add it again.');
    expect(row('beta').textContent).toBe('betaStill locked');
  });

  it('with Lock off, a machine whose key changed is said to be that before anything else', async () => {
    const m_a = at('changed', { on: true });
    await draw({ m_a, m_b: { ...unread, stands: 'changed' } }, { state: 'off' });
    for (const name of ['alpha', 'beta'])
      expect(row(name).querySelector('.text-red-700')?.textContent).toBe('Machine key changed');
  });

  it('with Lock off it keeps the machines that were away and are locked still', async () => {
    const m = { m_a: at('unlocked'), m_b: at('offline', { on: true, behind: true }) };
    const lock = await draw(m, { state: 'off' });
    expect(screen.getAllByRole('listitem').map((l) => l.textContent)).toEqual([
      'betaLocked until it is back online',
    ]);
    act(() => lock.show(known({ m_a: at('unlocked'), m_b: at('unlocked') })));
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('with Lock off there is nothing', async () => {
    await draw({ m_a: at('unlocked', { off: true }) }, { state: 'off' });
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('a row is a name, one of three words, and Lock where the machine has none', async () => {
    await draw({ m_a: at('locked'), m_b: at('unlocked', { off: true }) });
    expect(row('alpha').textContent).toBe('alphaLocked');
    expect(row('beta').textContent).toBe('betaNot lockedLock');
  });

  it('a machine that does not answer is Offline, whatever it said before, and offers nothing', async () => {
    await draw({ m_a: at('offline'), m_b: at('offline', { off: true }) });
    expect(row('alpha').textContent).toBe('alphaOffline');
    expect(row('beta').textContent).toBe('betaOffline');
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('a machine that answers with another key says so, and offers to compare it', async () => {
    await draw({ m_a: at('changed') });
    expect(row('alpha').textContent).toBe('alphaMachine key changedVerify');
    await act(async () => button('Verify alpha').click());
    expect(screen.getByRole('dialog', { name: 'Verify machine' })).toBeTruthy();
  });

  it('a browser that is not unlocked can lock nothing', async () => {
    await draw({ m_b: at('unlocked', { off: true }) }, { state: 'locked' });
    expect(screen.queryByRole('button', { name: 'Lock beta' })).toBeNull();
  });

  it('Verify is in the menu; Forget only for a machine that is off the list', async () => {
    const lock = await draw({ m_a: at('locked'), m_gone: at('offline') });
    expect(await more('alpha')).toEqual(['Verify']);
    cleanup();
    await draw({ m_gone: at('offline') });
    expect(await more('Not in your list (m_gone)')).toEqual(['Forget']);
    expect(count(lock, 'forget')).toBe(0);
  });

  it('Lock locks it; a refusal is said in the row', async () => {
    const lock = await draw({ m_a: at('unlocked', { off: true }) });
    lock.answer('lockMachine', async () => {
      throw new LockStop('silent');
    });
    await act(async () => button('Lock alpha').click());
    expect(lock.calls.at(-1)).toEqual({ what: 'lockMachine', args: ['m_a'] });
    expect(within(row('alpha')).getByRole('alert').textContent).toBe(STOP_TEXT.silent);
  });

  it('a hostile name is text, and cannot turn a row around', async () => {
    await draw({ m_a: at('locked') }, {}, [machine('m_a', '<b>x</b>\u202egpj')]);
    expect(document.querySelector('li b')).toBeNull();
    expect(document.body.textContent).not.toContain('\u202e');
  });
});

describe('verifying a machine', () => {
  async function verify(answer: () => Promise<boolean>) {
    const lock = await draw({ m_a: at('locked') });
    lock.answer('trust', answer);
    await more('alpha');
    await act(async () => screen.getByRole('menuitem', { name: 'Verify' }).click());
    fireEvent.change(screen.getByLabelText('Machine key'), { target: { value: ' abcd efgh ' } });
    await act(async () => void fireEvent.submit(screen.getByLabelText('Machine key')));
    await flush();
    return lock;
  }

  it('the core decides on what was typed, and the page names a command, never a code', async () => {
    const lock = await verify(async () => false);
    expect(lock.calls.at(-1)).toEqual({ what: 'trust', args: ['m_a', ' abcd efgh '] });
    expect(screen.getByRole('alert').textContent).toBe(WRONG_CODE);
    expect(screen.getByRole('dialog').textContent).toContain('lem lock status');
    expect(screen.getByRole('dialog').textContent).not.toMatch(/[A-Z2-7]{4}-[A-Z2-7]{4}/);
  });

  it('the right one closes it', async () => {
    await verify(async () => true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
