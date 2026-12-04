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

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import { ProblemError, type Api } from '@/api/client';
import type { EnrollmentApproveRequest, MachineSummary } from '@/api/types';
import { encodeHttp } from '@/api/wire';
import { DialogsContext, type DialogRequest, type Dialogs } from '@/components/dialogs/controller';
import { InventoryContext, InventoryStore } from '@/lib/inventory';
import { EnrollPage, JOIN_POLL_MS, JOIN_POLLS, joinedMachine } from './EnrollPage';

const NOW = 1_800_000_000_000;
const INSTALL = 'curl -fsSL https://get.lem.test/install.sh | sh';

function renderWith(
  api: Partial<Api>,
  fresh: boolean,
  email: string | null = 'ada@example.com',
  installCommand: string | null = INSTALL,
) {
  const lem = {
    cfg: { installCommand },
    api: { machines: async () => ({ machines: [] }), ...api } as Api,
    session: {
      user: {
        id: 'u_1',
        issuer: 'https://id.example',
        name: 'Ada',
        ...(email !== null ? { email } : {}),
      },
      tenant: { id: 't_1', name: 'Ada' },
      step_up_fresh: fresh,
      cp_origin: 'https://app.lem.test',
    },
  } as unknown as Lem;
  // The inventory is not read until something asks: the polls are counted.
  const store = new InventoryStore(lem.api);
  const requests: DialogRequest[] = [];
  const dialogs: Dialogs = { current: null, open: (d) => void requests.push(d), close: () => {} };
  const view = render(
    <LemContext.Provider value={lem}>
      <InventoryContext.Provider value={store}>
        <DialogsContext.Provider value={dialogs}>
          <EnrollPage />
        </DialogsContext.Provider>
      </InventoryContext.Provider>
    </LemContext.Provider>,
  );
  return { ...view, requests, store };
}

const lookup = async () => ({
  enrollment_id: 'enr_1',
  hints: { hostname: 'build-box', os: 'linux', engine_version: '0.1.0' },
  key_fingerprint: 'ABCD-EFGH-IJKL-MNOP-QRST',
  start_network: '203.0.113.0/24',
  expires_at: NOW + 600_000,
});

afterEach(cleanup);

describe('enrollment approval', () => {
  it('code, then what the machine is and what approving grants, then approve into the session tenant', async () => {
    const approved: EnrollmentApproveRequest[] = [];
    const codes: string[] = [];
    renderWith(
      {
        lookupEnrollment: async (c: string) => {
          codes.push(c);
          return lookup();
        },
        approveEnrollment: async (r: EnrollmentApproveRequest) => {
          approved.push(r);
        },
      },
      true,
    );
    expect(screen.getByText(/Never type a code someone sent you/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'bcdf-ghjk' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(screen.getByTestId('key-fingerprint').textContent).toBe('ABCD-EFGH-IJKL-MNOP-QRST'),
    );
    expect(codes).toEqual(['BCDFGHJK']);
    expect(screen.getByText('build-box')).toBeTruthy();
    expect(screen.getByText('203.0.113.0/24')).toBeTruthy();
    expect(screen.getByText(/gets no access to your account/)).toBeTruthy();
    expect(screen.getByTestId('approver').textContent).toMatch(/Ada \(ada@example.com\)/);
    expect(screen.queryByText(/No email on this account/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approved.length).toBe(1));
    expect(approved[0]).toEqual({
      user_code: 'BCDFGHJK',
      enrollment_id: 'enr_1',
      tenant_id: 't_1',
      alias: 'build-box',
    });
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe("Last step: type yes in the machine's terminal."),
    );
    expect(screen.getByText(/Waiting for build-box to join/)).toBeTruthy();
    // The command is for before a code; it is gone once there is one.
    expect(screen.queryByTestId('run-lem')).toBeNull();
  });

  it("a new machine takes no other machine's name: said under the field, Approve waits; the CP's alias_taken says the same", async () => {
    renderWith(
      {
        machines: async () => ({
          machines: [
            { machine_id: 'm_1', alias: 'Build-Box', status: 'active', online: false, key_version: 1 },
            { machine_id: 'm_2', alias: 'gone', status: 'revoked', online: false, key_version: 1 },
          ],
        }),
        lookupEnrollment: lookup,
        approveEnrollment: async () => {
          throw new ProblemError({
            type: 'about:blank',
            title: 'Name taken',
            status: 409,
            code: 'alias_taken',
          });
        },
      },
      true,
    );
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'BCDFGHJK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const name = (await screen.findByLabelText('Name it')) as HTMLInputElement;
    const approve = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement;
    const said =
      'You already have a machine named build-box. Name it something else, or choose the machine it replaces.';
    expect(screen.getByText(said)).toBeTruthy();
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(approve.disabled).toBe(true);
    // Under 64 characters but over 64 bytes (multi-byte text): too long.
    fireEvent.change(name, { target: { value: 'ступенька'.repeat(4) } }); // 36 characters, 72 bytes
    expect(
      screen.getByText(
        'This name is too long: names can be at most 64 bytes, and some characters take several.',
      ),
    ).toBeTruthy();
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(approve.disabled).toBe(true);
    // A removed machine's name is free.
    fireEvent.change(name, { target: { value: 'gone' } });
    expect(name.getAttribute('aria-invalid')).toBe('false');
    expect(approve.disabled).toBe(false);
    // The CP knows of one the list did not have.
    fireEvent.click(approve);
    expect(
      await screen.findByText(
        'You already have a machine named gone. Name it something else, or choose the machine it replaces.',
      ),
    ).toBeTruthy();
  });

  it('a replacement sends replaces_machine_id and no alias, and keeps the old name (review sign-in-1, S4)', async () => {
    const approved: EnrollmentApproveRequest[] = [];
    renderWith(
      {
        machines: async () => ({
          machines: [
            { machine_id: 'm_1', alias: 'old box', status: 'active', online: false, key_version: 1 },
          ],
        }),
        lookupEnrollment: lookup,
        approveEnrollment: async (r: EnrollmentApproveRequest) => {
          approved.push(r);
        },
      },
      true,
    );
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'BCDFGHJK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => screen.getByLabelText('This replaces (optional)'));
    // The name is pre-filled from the hint for a new machine...
    expect((screen.getByLabelText('Name it') as HTMLInputElement).value).toBe('build-box');
    fireEvent.change(screen.getByLabelText('This replaces (optional)'), { target: { value: 'm_1' } });
    // ...and gone for a replacement, which keeps its name.
    expect(screen.queryByLabelText('Name it')).toBeNull();
    expect(screen.getByTestId('keeps-name').textContent).toContain('old box');
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approved.length).toBe(1));
    expect(approved[0]).toEqual({
      user_code: 'BCDFGHJK',
      enrollment_id: 'enr_1',
      tenant_id: 't_1',
      replaces_machine_id: 'm_1',
    });
    // Through the real contract: the body this sends is one the CP accepts.
    expect(() => encodeHttp('enrollment.approve.request', approved[0] as object)).not.toThrow();
    await waitFor(() => expect(screen.getByText(/Waiting for old box to join/)).toBeTruthy());
  });

  it('an old sign-in asks for step-up before any code is typed', () => {
    renderWith({ lookupEnrollment: lookup }, false);
    const link = screen.getByRole('link', { name: 'Confirm it is you' });
    expect(link.getAttribute('href')).toBe('/auth/step-up?return_to=%2Fenroll');
    expect(screen.queryByLabelText('Code')).toBeNull();
  });
});

describe('the command to run on the new machine', () => {
  it('comes first, with the code entry after it', () => {
    renderWith({ lookupEnrollment: lookup }, true);
    const run = screen.getByTestId('run-lem');
    expect(run.textContent).toContain('On the new machine, run this in a terminal');
    expect(run.textContent).toContain(INSTALL);
    expect(run.textContent).toMatch(/already has Lem installed can run lem enroll instead/);
    const code = screen.getByLabelText('Code');
    expect(run.compareDocumentPosition(code) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(/Never type a code someone sent you/)).toBeTruthy();
  });

  it('shows before the step-up too: a code comes only after it has run', () => {
    renderWith({ lookupEnrollment: lookup }, false);
    expect(screen.getByTestId('run-lem').textContent).toContain(INSTALL);
    expect(screen.getByRole('link', { name: 'Confirm it is you' })).toBeTruthy();
    expect(screen.queryByLabelText('Code')).toBeNull();
  });

  it('without one from the CP, names lem enroll only', () => {
    renderWith({ lookupEnrollment: lookup }, true, 'ada@example.com', null);
    const run = screen.getByTestId('run-lem');
    expect(run.textContent).toBe(
      'On a machine that already has Lem installed, run lem enroll in a terminal. It shows a code and a link to this page.',
    );
    expect(screen.queryByText(/run this in a terminal/)).toBeNull();
    expect(screen.queryByText(/curl/)).toBeNull();
  });
});

const m = (
  id: string,
  alias: string,
  online: boolean,
  extra: Partial<MachineSummary> = {},
): MachineSummary => ({
  machine_id: id,
  alias,
  status: 'active',
  online,
  key_version: 1,
  ...extra,
});

describe('after approving: waiting for the machine to join', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Fake timers throughout: promises settle on flush(), polls on tick().
  const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
  const tick = (ms = JOIN_POLL_MS) => act(() => vi.advanceTimersByTimeAsync(ms));

  async function approveWith(lists: MachineSummary[][], name?: string) {
    vi.useFakeTimers();
    let calls = 0;
    const api = {
      // The first answer is the page's own load; then one per poll. The
      // last list repeats.
      machines: async () => ({ machines: lists[Math.min(calls++, lists.length - 1)] ?? [] }),
      resources: async (id: string) => ({
        machine_id: id,
        state_id: 's_1',
        seq: 1,
        resources: [],
        unknown: [],
      }),
      lookupEnrollment: lookup,
      approveEnrollment: async () => {},
    };
    const view = renderWith(api, true);
    await flush();
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'BCDFGHJK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await flush();
    if (name !== undefined) fireEvent.change(screen.getByLabelText('Name it'), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await flush();
    expect(screen.getByRole('status').textContent).toBe("Last step: type yes in the machine's terminal.");
    return { calls: () => calls, view, requests: view.requests, store: view.store };
  }

  it('turns to Connected once the new machine is online, and stops asking', async () => {
    const old = m('m_old', 'other', true);
    const { calls } = await approveWith([
      [old],
      [old],
      [old, m('m_new', 'build-box', false)],
      [old, m('m_new', 'build-box', true)],
    ]);
    expect(calls()).toBe(1);
    await tick();
    expect(calls()).toBe(2);
    await tick();
    expect(calls()).toBe(3);
    // Listed but not online yet: still waiting.
    expect(screen.queryByText('Connected')).toBeNull();
    await tick();
    expect(calls()).toBe(4);
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('build-box has joined and is online.');
    await tick(JOIN_POLL_MS * 10);
    expect(calls()).toBe(4);
    fireEvent.click(screen.getByRole('button', { name: 'Open machine' }));
    expect(location.pathname).toBe('/machines/m_new');
    history.pushState(null, '', '/');
  });

  it('then offers what next: a terminal or an app on the new machine, once the inventory has it', async () => {
    const old = m('m_old', 'other', true);
    const { requests, store, calls } = await approveWith([[old], [old, m('m_new', 'build-box', true)]]);
    await tick();
    expect(screen.getByRole('status').textContent).toBe('build-box has joined and is online.');
    const next = screen.getByRole('region', { name: 'What next?' });
    expect(store.machine('m_new')).toBeUndefined();
    fireEvent.click(within(next).getByRole('button', { name: 'Open a terminal' }));
    await flush();
    // The shared inventory was read again first, so the dialog can offer it.
    expect(calls()).toBe(3);
    expect(store.machine('m_new')?.online).toBe(true);
    expect(requests).toEqual([{ kind: 'terminal', machineId: 'm_new' }]);
    fireEvent.click(within(next).getByRole('button', { name: 'Connect a running app' }));
    await flush();
    // Known and online now: not read again.
    expect(calls()).toBe(3);
    expect(requests).toEqual([
      { kind: 'terminal', machineId: 'm_new' },
      { kind: 'app', machineId: 'm_new' },
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'View machines' }));
    expect(location.pathname).toBe('/machines');
    history.pushState(null, '', '/');
  });

  it('a machine listed before approving is not the one that joined', async () => {
    // Its name is the hint's: the new one is named otherwise (names are one per machine).
    const { calls } = await approveWith([[m('m_old', 'build-box', true)]], 'build-box 2');
    await tick(JOIN_POLL_MS * 3);
    expect(calls()).toBe(4);
    expect(screen.queryByText('Connected')).toBeNull();
  });

  it('gives up after 5 minutes, with the earlier words and the way back', async () => {
    const { calls } = await approveWith([[]]);
    await tick(JOIN_POLL_MS * (JOIN_POLLS - 1));
    expect(screen.getByRole('status').textContent).toBe("Last step: type yes in the machine's terminal.");
    await tick();
    expect(calls()).toBe(1 + JOIN_POLLS);
    expect(JOIN_POLL_MS * JOIN_POLLS).toBe(5 * 60_000);
    expect(screen.getByRole('status').textContent).toBe(
      'Answer yes on the machine to finish enrolling build-box.',
    );
    expect(screen.getByRole('button', { name: 'View machines' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'What next?' })).toBeNull();
    await tick(JOIN_POLL_MS * 10);
    expect(calls()).toBe(1 + JOIN_POLLS);
  });

  it('stops asking when the page goes away', async () => {
    const { calls, view } = await approveWith([[]]);
    await tick();
    expect(calls()).toBe(2);
    view.unmount();
    await tick(JOIN_POLL_MS * 10);
    expect(calls()).toBe(2);
  });
});

describe('which machine joined', () => {
  const before = [m('m_a', 'alpha', true)];
  it('a new id by the approved name, once online', () => {
    const j = { kind: 'new', alias: 'beta', before } as const;
    expect(joinedMachine(j, before)).toBeUndefined();
    expect(joinedMachine(j, [...before, m('m_b', 'beta', false)])).toBeUndefined();
    expect(joinedMachine(j, [...before, m('m_b', 'beta', true)])?.machine_id).toBe('m_b');
    // By name when there are several new ones; the only new one otherwise.
    expect(joinedMachine(j, [...before, m('m_c', 'gamma', true), m('m_b', 'beta', true)])?.machine_id).toBe(
      'm_b',
    );
    expect(joinedMachine(j, [...before, m('m_c', 'renamed', true)])?.machine_id).toBe('m_c');
    expect(joinedMachine(j, [...before, m('m_c', 'x', true), m('m_d', 'y', true)])).toBeUndefined();
    expect(joinedMachine(j, [...before, m('m_b', 'beta', true, { status: 'revoked' })])).toBeUndefined();
  });

  it('a replacement: the same id, online with a newer key', () => {
    const j = { kind: 'replaces', machineId: 'm_a', keyVersion: 1 } as const;
    expect(joinedMachine(j, before)).toBeUndefined();
    expect(joinedMachine(j, [m('m_a', 'alpha', false, { key_version: 2 })])).toBeUndefined();
    expect(joinedMachine(j, [m('m_a', 'alpha', true, { key_version: 2 })])?.machine_id).toBe('m_a');
  });
});

describe('enrollment approval, refused', () => {
  it('reauth_required from the CP turns into step-up, and the code is not kept', async () => {
    renderWith(
      {
        lookupEnrollment: lookup,
        approveEnrollment: async () => {
          throw new ProblemError({
            type: 'about:blank',
            title: 'Re-authenticate',
            status: 403,
            code: 'reauth_required',
          });
        },
      },
      true,
    );
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'BCDFGHJK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => screen.getByTestId('key-fingerprint'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Confirm it is you' })).toBeTruthy());
    expect(screen.queryByTestId('key-fingerprint')).toBeNull();
  });

  it('a malformed code is refused locally', async () => {
    const codes: string[] = [];
    renderWith(
      {
        lookupEnrollment: async (c: string) => {
          codes.push(c);
          return lookup();
        },
      },
      true,
    );
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'AAAA-1111' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/8 letters/));
    expect(codes).toEqual([]);
  });
});

describe('an account without an email', () => {
  it('says so plainly, with no placeholder', async () => {
    renderWith({ lookupEnrollment: lookup }, true, null);
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'BCDFGHJK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => screen.getByTestId('key-fingerprint'));
    expect(screen.getByText(/No email on this account/)).toBeTruthy();
    expect(screen.getByTestId('approver').textContent).toBe('Approving as Ada, into Ada.');
  });
});

describe('the step indicator', () => {
  afterEach(() => vi.useRealTimers());
  const current = () => {
    const steps = within(screen.getByRole('list', { name: 'Steps' })).getAllByRole('listitem');
    expect(steps.map((li) => li.textContent?.replace(/^\d/, ''))).toEqual([
      'Get a code',
      'Verify',
      'Confirm on the machine',
    ]);
    return steps.filter((li) => li.getAttribute('aria-current') === 'step').map((li) => li.textContent);
  };

  it('is above the card, under the page title, and follows the flow to the end', async () => {
    vi.useFakeTimers();
    const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
    let joined = false;
    renderWith(
      {
        machines: async () => ({ machines: joined ? [m('m_new', 'build-box', true)] : [] }),
        lookupEnrollment: lookup,
        approveEnrollment: async () => {},
      },
      true,
    );
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Connect a machine');
    expect(current()).toEqual(['1Get a code']);
    await flush();
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'BCDFGHJK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await flush();
    expect(current()).toEqual(['2Verify']);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await flush();
    expect(current()).toEqual(['3Confirm on the machine']);
    joined = true;
    await act(() => vi.advanceTimersByTimeAsync(JOIN_POLL_MS));
    expect(screen.getByText('Connected')).toBeTruthy();
    // All three done: none is current.
    expect(current()).toEqual([]);
  });

  it('is at the first step while a recent sign-in is needed', () => {
    renderWith({ lookupEnrollment: lookup }, false);
    expect(current()).toEqual(['1Get a code']);
  });
});
