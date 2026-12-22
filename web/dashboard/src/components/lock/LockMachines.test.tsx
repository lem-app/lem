// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LockStop,
  STANDING_TEXT,
  STOP_TEXT,
  type LockView,
  type MachineView,
  type Standing,
} from '@/lock/keeper';
import { fakeLock } from '@/test-lock';
import { at, button, flush, known, showLocked } from '@/test-lock-screens';
import { machine } from '@/test-utils';
import { actionOf, LockMachines, WRONG_CODE } from './LockMachines';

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

const ALL = Object.keys(STANDING_TEXT) as Standing[];

describe('machines and Lock', () => {
  it('with Lock off there is nothing', async () => {
    await draw({ m_a: at('never') }, { state: 'off' });
    expect(screen.queryByRole('list')).toBeNull();
  });

  it.each(ALL)('%s: its own words, called locked only when it is, and at most one action', async (stands) => {
    await draw({ m_a: at(stands) });
    const li = row('alpha');
    expect(within(li).getByText(STANDING_TEXT[stands])).toBeTruthy();
    expect(li.textContent?.includes('Locked')).toBe(stands === 'locked' || stands === 'other');
    expect(within(li).queryAllByRole('button').length).toBeLessThanOrEqual(1);
  });

  it('an old word is dated, and one that is off can be locked only once it is there', async () => {
    const old = Math.floor(Date.now() / 1000) - 7200;
    await draw({ m_a: { ...at('locked', false), at: old }, m_b: at('never', false) });
    expect(row('alpha').textContent).toContain('Locked, checked 2 h ago');
    expect(row('beta').textContent).toContain('once it is online');
    expect(within(row('beta')).queryByRole('button')).toBeNull();
  });

  it('left off the list by the control plane, or called removed, a machine stays in sight', async () => {
    const behind = { ...at('behind'), acceptsRemoved: true };
    await draw({ m_a: at('locked'), m_b: behind, m_hidden: behind }, {}, [
      machine('m_a', 'alpha'),
      machine('m_b', 'beta', { status: 'revoked' }),
    ]);
    for (const name of ['beta', 'Not in your list (hidden)']) {
      expect(row(name).textContent).toContain('Still takes a passkey you removed.');
      expect(within(row(name)).queryByRole('button')).toBeNull();
    }
    expect(actionOf(fakeLock({ state: 'open' }).view, at('locked'), false)).toBe('forget');
  });

  it('Lock locks it; a refusal is said in the row', async () => {
    const lock = await draw({ m_a: at('never') });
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
    const lock = await draw({ m_a: at('key') });
    lock.answer('trust', answer);
    await act(async () => button('Verify alpha').click());
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: ' abcd efgh ' } });
    await act(async () => void fireEvent.submit(screen.getByLabelText('Code')));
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
