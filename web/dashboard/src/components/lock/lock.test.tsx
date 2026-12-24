// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import { HomePage } from '@/components/pages/HomePage';
import { LockStop, OFF, STOP_TEXT, type Outcome, type TurnedOn } from '@/lock/keeper';
import type { Passkey } from '@/lock/statements';
import { fakeLock, type FakeLock } from '@/test-lock';
import {
  ALPHA,
  armedPage,
  at,
  BETA,
  button,
  count,
  flush,
  known,
  press,
  showLocked,
  wait,
} from '@/test-lock-screens';
import { machine, OpenDialog, renderSignedIn } from '@/test-utils';
import { TurnOff } from './TurnOff';
import { TurnOn } from './TurnOn';

beforeEach(armedPage);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const PASSKEY: Passkey = {
  credentialId: new Uint8Array(16).fill(1),
  algorithm: -7,
  publicKey: new Uint8Array(91).fill(1),
  addedAt: 1_790_000_000,
  aaguid: new Uint8Array(16),
  syncable: true,
};

const hurry = (name: string) =>
  act(async () => {
    fireEvent.pointerDown(button(name));
    fireEvent.click(button(name), { detail: 1 });
  });

describe('Home', () => {
  it('has the card first while the lock is on and this browser has no pass, and hides nothing', async () => {
    const lock = fakeLock({ state: 'locked' });
    showLocked(<HomePage />, lock);
    await screen.findByRole('list', { name: 'Terminals' });
    const card = screen.getByTestId('unlock-card');
    expect(card.parentElement?.firstElementChild).toBe(card);
    expect(screen.getByRole('heading', { name: 'Your machines' })).toBeTruthy();
    act(() => lock.show({ state: 'open' }));
    expect(screen.queryByTestId('unlock-card')).toBeNull();
  });

  it('has none with Lock off, and asks nothing of it', async () => {
    const lock = fakeLock();
    showLocked(<HomePage />, lock);
    await screen.findByRole('list', { name: 'Terminals' });
    expect(screen.queryByTestId('unlock-card')).toBeNull();
    expect(lock.calls).toEqual([]);
  });
});

describe('Turning Lock on', () => {
  const dialog = () => screen.getByRole('dialog');
  async function open(lock: FakeLock, machines?: MachineSummary[]) {
    const r = showLocked(<TurnOn />, lock, machines);
    await flush();
    fireEvent.click(button('Turn on Lock'));
    await flush();
    return r;
  }
  const answered = () => fakeLock(known({ m_a: at('unlocked'), m_b: at('unlocked') }));

  it('asks nothing before the press that opens it', async () => {
    const lock = answered();
    showLocked(<TurnOn />, lock);
    await flush();
    expect(lock.calls).toEqual([]);
  });

  it('makes no passkey where a machine says there is a lock: the unlock card', async () => {
    const lock = answered();
    lock.answer('look', async () => 'locked');
    await open(lock);
    expect(screen.getByRole('dialog', { name: 'Lock is on already' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create passkey' })).toBeNull();
    await press('Use passkey');
    expect(count(lock, 'turnOn')).toBe(0);
    expect(count(lock, 'unlock')).toBe(1);
  });

  it('goes no further where no machine answers', async () => {
    const lock = answered();
    lock.answer('look', async () => 'silent');
    await open(lock);
    expect(dialog().textContent).toContain('Your machines are offline.');
    expect(screen.queryByRole('button', { name: 'Create passkey' })).toBeNull();
    await act(async () => fireEvent.click(button('Try again')));
    expect(count(lock, 'look')).toBe(2);
  });

  it('goes no further without a machine', async () => {
    const lock = answered();
    await open(lock, []);
    expect(dialog().textContent).toContain('Add a machine first.');
    expect(screen.queryByRole('button', { name: 'Create passkey' })).toBeNull();
    expect(count(lock, 'look')).toBe(0);
  });

  it('cannot be pressed while the machines are being asked', async () => {
    const lock = answered();
    lock.answer('look', () => new Promise(() => {}));
    await open(lock);
    await wait();
    expect(button('Create passkey').disabled).toBe(true);
  });

  it('names every machine it locks and those that are offline, and locks those alone', async () => {
    const lock = fakeLock(known({ m_a: at('unlocked') }));
    const listed = [ALPHA, BETA, { ...machine('m_c', 'gone'), status: 'revoked' as const }];
    const { store } = await open(lock, listed);
    const rows = within(screen.getByRole('list', { name: 'Machines' })).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual(['alpha', 'betaOffline']);
    // One that the control plane adds after the person has looked.
    listed.push(machine('m_x', 'planted'));
    await act(async () => void (await store.reload()));
    await press('Create passkey');
    const asked = lock.calls.find((c) => c.what === 'turnOn')?.args[2] as MachineSummary[];
    expect(asked.map((m) => m.machine_id)).toEqual(['m_a', 'm_b']);
  });

  it('takes a second press for the second touch, and says until then that nothing is locked', async () => {
    const lock = answered();
    const again = vi.fn();
    let end: (o: Exclude<Outcome, 'done'> | TurnedOn) => void = () => {};
    lock.answer('turnOn', (_k, _name, _machines, created) => {
      created(again, PASSKEY);
      return new Promise((r) => (end = r));
    });
    await open(lock);
    await press('Create passkey');
    expect(screen.getByRole('dialog', { name: 'Passkey created' }).textContent).toContain(
      'Nothing is locked yet.',
    );
    await wait();
    expect(again).not.toHaveBeenCalled();
    const name = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement;
    expect(name.value).toBe('Passkey');
    expect(document.activeElement).not.toBe(name);
    await act(async () => void fireEvent.change(name, { target: { value: ' ' } }));
    expect(button('Use passkey').disabled).toBe(true);
    await act(async () => void fireEvent.change(name, { target: { value: 'My  Mac ' } }));
    await press('Use passkey');
    expect(again.mock.calls).toEqual([['My Mac']]);
    expect(screen.queryByRole('dialog', { name: 'Lock is on' })).toBeNull();
    lock.show({ state: 'open', ...known({ m_a: at('locked'), m_b: at('locked') }) });
    await act(async () => end({ locked: ['m_a'], notLocked: ['m_b'] }));
    expect(screen.getByRole('dialog', { name: 'Lock is on' })).toBeTruthy();
  });

  it.each(['the touch is refused', 'the dialog is closed'])(
    'says that Lock is not on, and what is left behind, when %s',
    async (how) => {
      const lock = answered();
      let signal: AbortSignal | undefined;
      const again = vi.fn();
      let end: (o: Exclude<Outcome, 'done'> | TurnedOn) => void = () => {};
      vi.stubGlobal('navigator', {
        ...navigator,
        userAgent: '',
        credentials: {
          create: async (o: CredentialCreationOptions) => (
            (signal = o.signal ?? undefined),
            { response: {} }
          ),
        },
      });
      lock.answer('turnOn', async (k, _name, _machines, created) => {
        await k.create({} as PublicKeyCredentialCreationOptions);
        // The second dialog: a signal that is over ends it.
        created(() => again(signal?.aborted), PASSKEY);
        return new Promise((r) => (end = r));
      });
      await open(lock);
      await press('Create passkey');
      if (how === 'the dialog is closed') {
        await act(async () => fireEvent.click(button('Cancel')));
        expect(again).toHaveBeenCalledWith(true);
      } else await press('Use passkey');
      await act(async () => end('declined'));
      const d = screen.getByRole('dialog', { name: 'Lock is not on' });
      expect(d.textContent).toContain('No passkey was used.');
      expect(d.textContent).toContain('you can delete it from your password manager');
      expect(d.textContent).toContain('Ada, ');
    },
  );

  // A browser that can make a passkey, and the keeper asked to use it.
  const makes = (lock: FakeLock, then: () => Promise<Exclude<Outcome, 'done'> | TurnedOn>) => {
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgent: '',
      credentials: { create: async () => ({ response: {} }) },
    });
    lock.answer('turnOn', async (k, _name, _machines, created) => {
      await k.create({} as PublicKeyCredentialCreationOptions);
      await new Promise<unknown>((r) => created(r, PASSKEY));
      return then();
    });
  };

  it('never calls a passkey useless once its touch was given, however the dialog is left', async () => {
    const lock = answered();
    let end: (o: TurnedOn) => void = () => {};
    makes(lock, () => {
      lock.show({ state: 'open', ...known({ m_a: at('locked'), m_b: at('unlocked') }) });
      return new Promise((r) => (end = r));
    });
    await open(lock);
    await press('Create passkey');
    await press('Use passkey');
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    await act(async () => void fireEvent(dialog(), new Event('cancel', { cancelable: true })));
    expect(screen.getByRole('list', { name: 'Machines' }).textContent).toBe('alphaLockedbeta');
    expect(dialog().textContent).not.toMatch(/Nothing is locked|not on|delete/);
    expect(screen.queryByRole('button', { name: 'Lock beta' })).toBeNull();
    await act(async () => end({ locked: ['m_a'], notLocked: ['m_b'] }));
    expect(screen.getByRole('dialog', { name: 'Locked on 1 of 2 machines' })).toBeTruthy();
    expect(button('Lock beta')).toBeTruthy();
  });

  it('nor where the keeper fails after it', async () => {
    const lock = answered();
    makes(lock, async () => {
      lock.show({ state: 'open', ...known({ m_a: at('locked'), m_b: at('offline') }) });
      throw new Error('disk');
    });
    await open(lock);
    await press('Create passkey');
    await press('Use passkey');
    expect(dialog().textContent).not.toMatch(/not on|delete/);
  });

  it('does not take the pass of a lost lock for the new one', async () => {
    const lock = answered();
    lock.show({ state: 'open', mayRetire: true });
    makes(lock, async () => 'declined');
    await open(lock);
    await press('Create passkey');
    await press('Use passkey');
    expect(screen.getByRole('dialog', { name: 'Lock is not on' })).toBeTruthy();
  });

  it('states nothing at the end either, once what is kept here cannot be read', async () => {
    const lock = answered();
    await open(lock);
    await press('Create passkey');
    act(() => lock.show({ kept: 'unreadable', ...known({ m_a: at('locked'), m_b: at('locked') }) }));
    expect(screen.getByRole('dialog', { name: 'Lock could not be checked' })).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Machines' })).toBeNull();
  });

  it('offers no locking of a machine that is offline', async () => {
    const lock = answered();
    await open(lock);
    lock.show(known({ m_a: at('locked'), m_b: at('offline') }));
    await press('Create passkey');
    expect(screen.getByRole('list', { name: 'Machines' }).textContent).toBe('alphaLockedbetaOffline');
  });

  it('can be tried again after it was left between the two touches', async () => {
    const lock = answered();
    makes(lock, async () => 'declined');
    await open(lock);
    await press('Create passkey');
    await act(async () => fireEvent.click(button('Cancel')));
    await act(async () => fireEvent.click(button('Try again')));
    await press('Create passkey');
    expect(screen.getByRole('dialog', { name: 'Passkey created' })).toBeTruthy();
  });

  it('gives up the passkey it made when the dialog goes, and not while a press may still use it', async () => {
    const lock = answered();
    makes(lock, async () => 'declined');
    await open(lock);
    await press('Create passkey');
    expect(count(lock, 'leaveNew')).toBe(0);
    await press('Use passkey');
    expect(count(lock, 'leaveNew')).toBe(0);
    await act(async () => screen.getAllByRole('button', { name: 'Close' })[0]?.click());
    expect(count(lock, 'leaveNew')).toBe(1);
  });

  it('gives it up at the end of the press where the page went on elsewhere meanwhile', async () => {
    const lock = answered();
    let end: (o: 'declined') => void = () => {};
    lock.answer('turnOn', () => new Promise((r) => (end = r)));
    await open(lock);
    await press('Create passkey');
    cleanup();
    expect(count(lock, 'leaveNew')).toBe(0);
    await act(async () => end('declined'));
    expect(count(lock, 'leaveNew')).toBe(1);
  });

  it.each(['no-machine', 'locked'] as const)('names the passkey that was made before %s', async (out) => {
    const lock = answered();
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgent: '',
      credentials: { create: async () => ({ response: {} }) },
    });
    lock.answer('turnOn', async (k) => {
      await k.create({} as PublicKeyCredentialCreationOptions);
      return out;
    });
    await open(lock);
    await press('Create passkey');
    expect(within(dialog()).getByRole('definition').textContent).toContain('Ada, ');
  });

  it('asks for no touch where Lock is on and this browser is in', async () => {
    const lock = answered();
    lock.show({ state: 'open', ...known({ m_a: at('locked'), m_b: at('locked') }) });
    lock.answer('look', async () => 'locked');
    await open(lock);
    expect(screen.getByRole('dialog', { name: 'Lock is on' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Use passkey' })).toBeNull();
  });

  it('says nothing of a passkey that was never made', async () => {
    const lock = answered();
    lock.answer('turnOn', async () => 'declined');
    await open(lock);
    await press('Create passkey');
    expect(screen.getByRole('dialog', { name: 'Lock is not on' }).textContent).not.toContain('delete');
  });

  it('takes no press that began before the button said what it is for', async () => {
    const lock = answered();
    const again = vi.fn();
    lock.answer('turnOn', (_k, _name, _machines, created) => {
      created(again, PASSKEY);
      return new Promise(() => {});
    });
    await open(lock);
    await hurry('Create passkey');
    expect(count(lock, 'turnOn')).toBe(0);
    await press('Create passkey');
    // The second press of a double click.
    await hurry('Use passkey');
    expect(again).not.toHaveBeenCalled();
  });

  it("says what stopped it in Lock's own words, whether before the passkey or after", async () => {
    const lock = answered();
    lock.answer('look', async () => {
      throw new LockStop('storage');
    });
    await open(lock);
    expect(dialog().textContent).toContain(STOP_TEXT.storage);
    lock.answer('look', async () => 'none');
    lock.answer('turnOn', async () => {
      throw new LockStop('account');
    });
    await act(async () => fireEvent.click(button('Try again')));
    await press('Create passkey');
    expect(screen.getByRole('dialog', { name: 'Lock is not on' }).textContent).toContain(STOP_TEXT.account);
  });

  it.each(['loading', 'unreadable'] as const)(
    'states nothing while what is kept here is %s',
    async (kept) => {
      const lock = answered();
      lock.show({ kept });
      await open(lock);
      expect(dialog().textContent).toContain(STOP_TEXT.storage);
      expect(screen.queryByRole('button', { name: 'Create passkey' })).toBeNull();
    },
  );

  it('says on only of what each machine signed, and tries a machine again', async () => {
    const lock = answered();
    await open(lock);
    lock.show({ state: 'open', ...known({ m_a: at('locked'), m_b: at('unlocked') }) });
    await press('Create passkey');
    const d = screen.getByRole('dialog', { name: 'Locked on 1 of 2 machines' });
    expect(
      within(d)
        .getAllByRole('listitem')
        .map((r) => r.textContent),
    ).toEqual(['alphaLocked', 'betaNot lockedLock']);
    expect(d.textContent).toContain('still opens for any browser signed in to your account');
    lock.answer('lockMachine', async () => {
      throw new LockStop('silent');
    });
    await act(async () => fireEvent.click(button('Lock beta')));
    expect(screen.getByRole('alert').textContent).toBe('No answer from the machine.');
    // The call returning is not the machine's word.
    lock.answer('lockMachine', async () => {});
    await act(async () => fireEvent.click(button('Lock beta')));
    expect(screen.queryByRole('dialog', { name: 'Lock is on' })).toBeNull();
    act(() => lock.show(known({ m_a: at('locked'), m_b: at('locked') })));
    expect(screen.getByRole('dialog', { name: 'Lock is on' })).toBeTruthy();
  });
});

describe('Turning Lock off', () => {
  const on = () => fakeLock({ state: 'open', ...known({ m_a: at('locked'), m_b: at('locked') }) });
  async function open(lock: FakeLock) {
    showLocked(<TurnOff />, lock);
    await flush();
    fireEvent.click(button('Turn off'));
    await flush();
  }

  it('says what it does first, then asks for one Change', async () => {
    const lock = on();
    await open(lock);
    expect(screen.getByRole('dialog', { name: 'Turn off Lock?' }).textContent).toContain(
      'can then open your machines, without a passkey',
    );
    expect(count(lock, 'change')).toBe(0);
    await press('Turn off Lock');
    expect(lock.calls.filter((c) => c.what === 'change').map((c) => c.args[0])).toEqual([{ off: true }]);
  });

  it('asks the machines once when it opens, before any press, and a failure of that stops nothing', async () => {
    const lock = on();
    lock.answer('look', async () => {
      throw new LockStop('silent');
    });
    const gone = machine('m_c', 'gamma', { status: 'revoked' });
    const { store } = showLocked(<TurnOff />, lock, [ALPHA, BETA, gone]);
    await flush();
    expect(count(lock, 'look')).toBe(0);
    fireEvent.click(button('Turn off'));
    await flush();
    const looks = lock.calls.filter((c) => c.what === 'look');
    expect(looks.map((c) => (c.args[0] as MachineSummary[]).map((m) => m.machine_id))).toEqual([
      ['m_a', 'm_b'],
    ]);
    expect(screen.queryByRole('alert')).toBeNull();
    // The list read anew, as on every return to the page.
    await act(() => store.reload());
    await press('Turn off Lock');
    expect(count(lock, 'change')).toBe(1);
    expect(count(lock, 'look')).toBe(1);
  });

  it('takes no press that began before the button was there', async () => {
    const lock = on();
    await open(lock);
    await hurry('Turn off Lock');
    expect(count(lock, 'change')).toBe(0);
  });

  it('is off only where a machine signed so, and keeps the passkey until all have', async () => {
    const lock = on();
    await open(lock);
    lock.show(known({ m_a: at('unlocked'), m_b: at('locked', { behind: true }) }));
    await press('Turn off Lock');
    const d = screen.getByRole('dialog', { name: 'Lock is off on 1 of 2 machines' });
    expect(within(d).getByRole('list', { name: 'Not off yet' }).textContent).toBe('beta');
    expect(d.textContent).toContain('Keep your passkey');
    expect(d.textContent).not.toContain('delete');
    act(() => lock.show(known({ m_a: at('unlocked'), m_b: at('locked', { stuck: true }) })));
    expect(within(d).queryByRole('list', { name: 'Not off yet' })).toBeNull();
    expect(within(d).getByRole('list', { name: 'Still locked' }).textContent).toBe('beta');
    act(() => lock.show({ state: 'off', ...known({ m_a: at('unlocked'), m_b: at('unlocked') }) }));
    expect(screen.getByRole('dialog', { name: 'Lock is off' }).textContent).toContain('You can now delete');
  });

  it('does not say off while what is kept here cannot be read', async () => {
    const lock = on();
    await open(lock);
    await press('Turn off Lock');
    act(() => lock.show({ kept: 'unreadable', ...known({ m_a: at('unlocked'), m_b: at('unlocked') }) }));
    expect(screen.getByRole('dialog', { name: 'Lock could not be checked' })).toBeTruthy();
    expect(screen.queryByText(/You can now delete/)).toBeNull();
  });

  it('shows where it stands when it was signed before', async () => {
    const lock = on();
    lock.show({ pending: 'off' });
    await open(lock);
    expect(screen.getByRole('dialog', { name: 'Lock is off on 0 of 2 machines' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Turn off Lock' })).toBeNull();
  });

  it('a refused touch turned nothing off', async () => {
    const lock = on();
    lock.answer('change', async () => 'declined');
    await open(lock);
    await press('Turn off Lock');
    expect(screen.getByRole('alert').textContent).toBe('No passkey was used. Nothing was turned off.');
    expect(screen.getByRole('dialog', { name: 'Turn off Lock?' })).toBeTruthy();
  });

  it('offers no way back once one machine took it, while the others are still being asked', async () => {
    const lock = on();
    lock.answer('change', () => new Promise(() => {}));
    await open(lock);
    await press('Turn off Lock');
    act(() => lock.show({ pending: 'off' }));
    act(() => lock.show({ pending: null, state: 'off', kept: 'known', ...known({ m_a: at('unlocked') }) }));
    expect(screen.getByRole('dialog', { name: 'Lock is off on 1 of 2 machines' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('says that passkeys can be deleted only with the list of machines read', async () => {
    const lock = on();
    lock.show({ kept: 'known', state: 'off', ...known({ m_a: at('unlocked'), m_b: at('unlocked') }) });
    renderSignedIn(<TurnOff />, {
      api: {
        machines: async () => {
          throw new Error('offline');
        },
      },
      lem: { lock },
    });
    await flush();
    fireEvent.click(button('Turn off'));
    await flush();
    expect(screen.getByRole('dialog').textContent).toContain('Keep your passkey');
    expect(screen.getByRole('dialog').textContent).not.toContain('delete');
  });

  it('shows how it stands where it was turned off elsewhere meanwhile', async () => {
    const lock = on();
    lock.answer('change', async () => {
      lock.show({ state: 'off', kept: 'known', ...known({ m_a: at('unlocked'), m_b: at('unlocked') }) });
      return 'no-machine';
    });
    await open(lock);
    await press('Turn off Lock');
    expect(screen.getByRole('dialog', { name: 'Lock is off' }).textContent).not.toContain('Nothing was');
  });

  it('says so when another Change took its place, and asks anew', async () => {
    const lock = on();
    await open(lock);
    await press('Turn off Lock');
    act(() => lock.show({ lost: 'off' }));
    expect(screen.getByRole('dialog', { name: 'Turn off Lock?' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Nothing was turned off.');
  });

  it('unlocks this browser first where its pass is over', async () => {
    const lock = on();
    lock.answer('change', async () => 'needs-unlock');
    await open(lock);
    lock.show({ state: 'locked' });
    await press('Turn off Lock');
    await press('Use passkey');
    expect(button('Turn off Lock')).toBeTruthy();
    expect(count(lock, 'change')).toBe(1);
  });
});

it('the dialogs are up only for their own request', async () => {
  const lock = fakeLock({ ...OFF });
  showLocked(<OpenDialog request={{ kind: 'lock-off' }} />, lock);
  await waitFor(() => expect(screen.getByRole('dialog', { name: 'Turn off Lock?' })).toBeTruthy());
});
