// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Shares under Lock, against a control plane that lies. The grant is read where it is handed to be
// proven: what is in it is what the machine is asked to take.

import { act, cleanup, fireEvent, render as render_, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import { runOperation, type OperationOutcome } from '@/api/operations';
import type { OperationDoc, ProblemCode, ShareItem } from '@/api/types';
import { KeepShares, useKeepShares } from '@/components/lock/KeepShares';
import { ConfirmPanel, ContinueSharing, Gone } from '@/components/sharing/OwnerShares';
import { SharingSection } from '@/components/sharing/OwnerSharing';
import { useStopSharing } from '@/components/sharing/actions';
import { AppShell } from '@/components/shell/AppShell';
import { SharingStore, type SharingEvent } from '@/lib/share-store';
import { dateText, SHARE_POLL_MS } from '@/lib/sharing';
import { ToastStore } from '@/lib/toasts';
import { fakeLock, type FakeLock } from '@/test-lock';
import { HOSTILE, share, shareN, TRM } from '@/test-sharing';
import { app, list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';
import { LockStop, STOP_TEXT, type Kept, type MachineShare, type MachineView } from './keeper';
import {
  END_MARGIN_MS,
  GUEST_LINE,
  hasAccess,
  keepable,
  keepShares,
  keptEnd,
  NOT_ENDED,
  seen,
  shareEnd,
  UNCONFIRMED,
} from './shares';

vi.mock('@/api/operations', async (original) => ({
  ...(await original<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
}));

// Frames need a browser, and nothing here is about them.
vi.mock('@/components/WorkspaceView', () => ({ WorkspaceView: () => null, useChromeAway: () => false }));

const DAY = 86400_000;
const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const proven = vi.mocked(runOperation);
type Grant = Extract<OperationDoc, { kind: 'share.grant' }>;
const grants = () => proven.mock.calls.map((c) => ({ machine: c[3], doc: c[4] as Grant }));
const yes = { ok: true } as OperationOutcome;
const no = (code: string) => ({ ok: false, error: { code, message: 'no' } }) as OperationOutcome;
const refused = (status: number, code: ProblemCode) =>
  new ProblemError({ type: 'about:blank', title: 'Refused', status, code });

const accepted = share({
  state: 'accepted',
  role: 'terminal.typist',
  lifetime: 86400,
  grantee_id: 'u_bob',
  grantee_name: 'Bob Smith',
  grantee_email: 'bob@example.com',
});
const active = (over: Partial<ShareItem> = {}) =>
  share({
    state: 'active',
    grantee_id: 'u_bob',
    grantee_name: 'Bob Smith',
    not_after: Date.now() + 3 * DAY,
    ...over,
  });
const onMachine = (s: ShareItem, over: Partial<MachineShare> = {}): MachineShare => ({
  id: s.id,
  resource: s.resource,
  grantee: s.grantee_id ?? '',
  role: s.role,
  notAfter: s.not_after ?? 0,
  held: false,
  ended: false,
  ...over,
});
const view = (shares: MachineShare[] | null, over: Partial<MachineView> = {}): MachineView => ({
  stands: 'locked',
  off: false,
  on: true,
  behind: false,
  stuck: false,
  split: false,
  unread: false,
  unwritable: false,
  branch: null,
  other: false,
  vouched: false,
  shares,
  sharesCut: false,
  grants: null,
  links: null,
  accessCut: false,
  inStep: false,
  pinned: null,
  ...over,
});
const locked = (shares: MachineShare[] | null, over: Partial<MachineView> = {}) =>
  fakeLock({ state: 'open', kept: 'known', machines: new Map([['m_1', view(shares, over)]]) });

function fakeApi(owned: ShareItem[], over: Partial<Api> = {}) {
  return {
    machines: vi.fn(async () => ({ machines: [machine('m_1', 'laptop')] })),
    resources: vi.fn(async (id: string) => list(id, [terminal(TRM, 'build'), app(APP, 'site', 3000)])),
    shares: vi.fn(async () => ({ shares: owned })),
    shared: vi.fn(async () => ({ shares: [], invitations_total: 0 })),
    confirmShare: vi.fn<Api['confirmShare']>(async () => ({ ...accepted, state: 'active' })),
    revokeShare: vi.fn<Api['revokeShare']>(async () => {}),
    repinShare: vi.fn<Api['repinShare']>(),
    ...over,
  };
}
// The control plane as it is with a locked machine: the first ask is refused, the next recorded.
const honest = () =>
  vi
    .fn<Api['confirmShare']>()
    .mockRejectedValueOnce(refused(409, 'machine_locked'))
    .mockResolvedValue({ ...accepted, state: 'active', not_after: Date.now() + 900 * DAY });

async function render(ui: React.ReactNode, api: ReturnType<typeof fakeApi>, lock: FakeLock) {
  const sharing = new SharingStore(api as unknown as Api, { on: true, apps: true });
  await sharing.refresh('owned');
  const toasts = new ToastStore();
  const r = renderSignedIn(ui, { api: api as unknown as Partial<Api>, sharing, toasts, lem: { lock } });
  await act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });
  return { ...r, sharing };
}
async function confirmDialog(api: ReturnType<typeof fakeApi>, lock: FakeLock, s = accepted) {
  const r = await render(
    <OpenDialog request={{ kind: 'share', machineId: 'm_1', resourceId: s.resource, confirm: s.id }} />,
    api,
    lock,
  );
  return { ...r, d: await screen.findByRole('dialog', { name: 'Give access?' }) };
}
const give = (d: HTMLElement) => fireEvent.click(within(d).getByTestId('give-access'));

beforeEach(() => {
  proven.mockReset();
  proven.mockResolvedValue(yes);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('the end of a share', () => {
  const now = Date.UTC(2030, 0, 1, 12, 0, 30);
  it("is this browser's clock and the role's longest, less the margin, to the minute", () => {
    expect(shareEnd('terminal.viewer', 86400, now)).toBe(Date.UTC(2030, 0, 2, 11, 55));
    expect(shareEnd('terminal.typist', 900 * 86400, now)).toBe(shareEnd('terminal.typist', 30 * 86400, now));
  });
  it('kept: its own; cut when over by no more than the margin; refused beyond, and once past', () => {
    const longest = now + 30 * DAY;
    expect(keptEnd('terminal.typist', now + 1, now)).toBe(now + 1);
    expect(keptEnd('terminal.typist', now, now)).toBe('over');
    const cut = keptEnd('terminal.typist', longest + END_MARGIN_MS, now) as number;
    expect(cut).toBeLessThanOrEqual(longest - END_MARGIN_MS);
    expect(cut).toBeGreaterThan(longest - END_MARGIN_MS - 60_000);
    expect(keptEnd('terminal.typist', longest + END_MARGIN_MS + 1, now)).toBe('late');
  });
});

describe('Give access under Lock', () => {
  it('proves what is on the screen, after the control plane was asked, and says it from there', async () => {
    const order: string[] = [];
    const ask = honest();
    const api = fakeApi([accepted], {
      confirmShare: (...a) => {
        order.push('ask');
        return ask(...a);
      },
    });
    proven.mockImplementation(async () => {
      order.push('prove');
      return yes;
    });
    const { d } = await confirmDialog(api, locked([]));
    expect(within(d).getByTestId('guest-line').textContent).toBe(GUEST_LINE);
    give(d);
    const done = await screen.findByTestId('access-given');
    expect(order).toEqual(['ask', 'prove', 'ask']);
    const [g] = grants();
    expect(g?.machine).toBe('m_1');
    expect(g?.doc).toMatchObject({
      kind: 'share.grant',
      target: { kind: 'terminal', id: TRM },
      args: {
        grant_id: accepted.id,
        grantee: { kind: 'user', sub: 'u_bob' },
        role: 'terminal.typist',
        display: 'Bob Smith',
      },
    });
    const end = g?.doc.args.not_after ?? 0;
    expect(Math.abs(end - (Date.now() + DAY - END_MARGIN_MS))).toBeLessThan(120_000);
    // The control plane's answer named an end years away.
    expect(d.textContent).toContain(dateText(end));
    expect(done.textContent).toContain(dateText(end));
  });

  it("a control plane with another clock and other ends does not move the machine's grant", async () => {
    const lying = { ...accepted, created_at: Date.now() + 400 * DAY, not_after: Date.now() + 400 * DAY };
    const { d } = await confirmDialog(fakeApi([lying], { confirmShare: honest() }), locked([]), lying);
    give(d);
    await screen.findByTestId('access-given');
    expect(grants()[0]?.doc.args.not_after).toBeLessThan(Date.now() + DAY);
  });

  it("the control plane's yes alone is not access given", async () => {
    proven.mockResolvedValue(no('invalid_argument'));
    const { d } = await confirmDialog(fakeApi([accepted]), locked([]));
    give(d);
    expect(await within(d).findByText(/can't be used any more/)).toBeTruthy();
    expect(screen.queryByTestId('access-given')).toBeNull();
  });

  it('taken by the machine and not recorded: said, and another try finishes it', async () => {
    const confirmShare = vi
      .fn<Api['confirmShare']>()
      .mockRejectedValueOnce(refused(409, 'machine_locked'))
      .mockRejectedValueOnce(refused(503, 'unavailable'))
      .mockResolvedValue({ ...accepted, state: 'active' });
    const { d } = await confirmDialog(fakeApi([accepted], { confirmShare }), locked([]));
    give(d);
    expect(await within(d).findByText(/the guest may have access/)).toBeTruthy();
    expect(screen.queryByTestId('access-given')).toBeNull();
    give(d);
    await screen.findByTestId('access-given');
  });

  it('machine_locked for a machine that signed that it is not: nothing is granted', async () => {
    const lock = fakeLock();
    const { d } = await confirmDialog(fakeApi([accepted], { confirmShare: honest() }), lock);
    give(d);
    expect(await within(d).findByText("Couldn't finish. Try again.")).toBeTruthy();
    expect(lock.calls).toEqual([{ what: 'heed', args: ['m_1', 'pass_required'] }]);
    expect(proven).not.toHaveBeenCalled();
  });

  it('a lock that becomes known after the press: shown again under it before anything is proven', async () => {
    const lock = fakeLock();
    lock.answer('heed', async () => {
      lock.show({ state: 'open', kept: 'known', machines: new Map([['m_1', view([])]]) });
    });
    const api = fakeApi([accepted], {
      confirmShare: vi.fn<Api['confirmShare']>().mockRejectedValue(refused(409, 'machine_locked')),
    });
    const { d } = await confirmDialog(api, lock);
    give(d);
    expect(await within(d).findByText(/This machine is locked. Look at the end shown now/)).toBeTruthy();
    expect(within(d).getByTestId('guest-line')).toBeTruthy();
    expect(proven).not.toHaveBeenCalled();
  });

  it('a lock learned while the control plane was saying yes: shown again under it', async () => {
    const lock = fakeLock();
    const api = fakeApi([accepted], {
      confirmShare: vi.fn<Api['confirmShare']>(async () => {
        lock.show({ state: 'open', kept: 'known', machines: new Map([['m_1', view([])]]) });
        return { ...accepted, state: 'active' };
      }),
    });
    const { d } = await confirmDialog(api, lock);
    give(d);
    expect(await within(d).findByText(/Look at the end shown now/)).toBeTruthy();
    expect(screen.queryByTestId('access-given')).toBeNull();
    expect(proven).not.toHaveBeenCalled();
  });

  it('a stop after the grant went out is not taken for nothing given', async () => {
    proven.mockRejectedValue(new LockStop('silent', true));
    const lock = locked([]);
    const { d } = await confirmDialog(fakeApi([accepted], { confirmShare: honest() }), lock);
    give(d);
    expect(await within(d).findByText(/It may or may not have done this/)).toBeTruthy();
    expect(seen(accepted, lock).on).toBe('maybe');
  });

  it('why nothing happened is brought into view', async () => {
    const into = vi.fn();
    Element.prototype.scrollIntoView = into;
    proven.mockResolvedValue(no('invalid_argument'));
    const { d } = await confirmDialog(fakeApi([accepted]), locked([]));
    give(d);
    await within(d).findByText(/can't be used any more/);
    await waitFor(() => expect(into).toHaveBeenCalled());
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  });

  it('a browser whose lock is over asks the machine before it believes the control plane', async () => {
    const lock = fakeLock({ kept: 'known' });
    lock.answer('taken', async () => {
      lock.show({ state: 'locked', kept: 'known', machines: new Map([['m_1', view([])]]) });
    });
    const api = fakeApi([accepted]);
    const { d } = await confirmDialog(api, lock);
    give(d);
    expect(await within(d).findByRole('button', { name: 'Use passkey' })).toBeTruthy();
    expect(api.confirmShare).not.toHaveBeenCalled();
    expect(proven).not.toHaveBeenCalled();
  });

  it.each([
    ['has yet to sign that it is off', { behind: true }, 'silent', 'Offline'],
    ['answers under another key', { off: true }, 'identity', STOP_TEXT.identity],
    ['signs that it is off', { off: true }, null, null],
    ['never had it and does not answer', { stands: 'offline' }, 'silent', null],
  ] as [string, Partial<MachineView>, 'silent' | 'identity' | null, string | null][])(
    'the lock kept here is over, and the machine %s',
    async (_, m, stop, stopped) => {
      const lock = fakeLock({ kept: 'known', machines: new Map([['m_1', view(null, m)]]) });
      lock.answer('taken', async () => {
        if (stop !== null) throw new LockStop(stop);
      });
      const api = fakeApi([accepted]);
      const { d } = await confirmDialog(api, lock);
      give(d);
      if (stopped !== null) expect(await within(d).findByText(stopped)).toBeTruthy();
      else await screen.findByTestId('access-given');
      expect(api.confirmShare).toHaveBeenCalledTimes(stopped === null ? 1 : 0);
      expect(proven).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['without a pass', 'locked', false],
    ['with a pass for another lock than the machine has', 'open', true],
  ] as const)('a browser %s sends nothing at all', async (_, state, other) => {
    const lock = locked([], { other });
    lock.show({ state });
    const api = fakeApi([accepted]);
    const { d } = await confirmDialog(api, lock);
    expect((within(d).getByTestId('give-access') as HTMLButtonElement).disabled).toBe(true);
    // Before the terms: on a phone the end of the dialog is out of sight.
    const unlock = within(d).getByRole('button', { name: 'Use passkey' });
    const access = within(d).getByTestId('guest-line');
    expect(unlock.compareDocumentPosition(access) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    give(d);
    expect(api.confirmShare).not.toHaveBeenCalled();
    expect(proven).not.toHaveBeenCalled();
  });

  it('another person under the same name, put there behind the panel, is not granted by the press', async () => {
    const owned = [accepted];
    const api = fakeApi(owned, { confirmShare: honest() });
    const { d, sharing } = await confirmDialog(api, locked([]));
    owned[0] = { ...accepted, grantee_id: 'u_mallory' };
    await act(() => sharing.refresh('owned'));
    give(d);
    expect(await within(d).findByText(/This invitation changed while you were looking/)).toBeTruthy();
    expect(api.confirmShare).not.toHaveBeenCalled();
    expect(proven).not.toHaveBeenCalled();
  });
});

describe('the machine that is named is the one that is signed for', () => {
  const OTHER = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ';
  const both = () =>
    fakeLock({
      state: 'open',
      kept: 'known',
      machines: new Map([
        ['m_1', view([])],
        ['m_2', view([])],
      ]),
    });
  const two = (owned: ShareItem[]) =>
    fakeApi(owned, {
      machines: vi.fn(async () => ({ machines: [machine('m_1', 'laptop'), machine('m_2', 'desk')] })),
    });
  const request = { kind: 'share', machineId: 'm_1', resourceId: TRM, confirm: accepted.id } as const;
  const elsewhere = { ...accepted, machine_id: 'm_2', resource: OTHER };

  it.each([
    ['another machine and terminal', elsewhere],
    ['another machine alone', { ...accepted, machine_id: 'm_2' }],
    ['another terminal alone', { ...accepted, resource: OTHER }],
  ])('a share moved to %s behind the dialog is not offered in it again', async (_, moved) => {
    const owned = [accepted];
    const api = two(owned);
    const { d, sharing } = await confirmDialog(api, both());
    owned[0] = moved;
    await act(() => sharing.refresh('owned'));
    expect(d.textContent).toContain('This invitation is not for what you opened');
    expect(within(d).queryByTestId('give-access')).toBeNull();
    // Nor when it says again what the dialog was opened for.
    owned[0] = accepted;
    await act(() => sharing.refresh('owned'));
    expect(within(d).queryByTestId('give-access')).toBeNull();
    expect(api.confirmShare).not.toHaveBeenCalled();
    expect(proven).not.toHaveBeenCalled();
  });

  it('nor one that had moved before the dialog opened, as from an old notice', async () => {
    await render(<OpenDialog request={request} />, two([elsewhere]), both());
    const d = await screen.findByRole('dialog', { name: 'Give access?' });
    expect(d.textContent).toContain('This invitation is not for what you opened');
    expect(within(d).queryByTestId('give-access')).toBeNull();
  });

  it.each([
    ['machine_id', { machine_id: 'm_2' }],
    ['resource', { resource: OTHER }],
    ['role', { role: 'terminal.viewer' }],
    ['lifetime', { lifetime: 86400 * 7 }],
    ['grantee_id', { grantee_id: 'u_mallory' }],
  ] as [string, Partial<ShareItem>][])(
    'a press after %s changed under the panel signs nothing',
    async (_, over) => {
      let swap = () => {};
      function Panel() {
        const [s, setS] = useState(accepted);
        useEffect(() => {
          swap = () => setS({ ...accepted, ...over });
        }, []);
        return <ConfirmPanel share={s} onDone={() => {}} onClose={() => {}} />;
      }
      const api = two([accepted]);
      await render(<Panel />, api, both());
      act(() => swap());
      fireEvent.click(screen.getByTestId('give-access'));
      expect(await screen.findByText(/This invitation changed while you were looking/)).toBeTruthy();
      expect(api.confirmShare).not.toHaveBeenCalled();
      expect(proven).not.toHaveBeenCalled();
    },
  );

  it('the panel names the machine of the share', async () => {
    const s = { ...accepted, machine_id: 'm_2' };
    const { container } = await render(
      <ConfirmPanel share={s} onDone={() => {}} onClose={() => {}} />,
      two([s]),
      both(),
    );
    expect(container.textContent).toContain('desk');
    expect(container.textContent).not.toContain('laptop');
  });
});

describe('what is said of a grant the machine may hold', () => {
  it("the control plane's no after the machine took it, and a share it dropped, are not nothing shared", async () => {
    const owned = [accepted];
    const confirmShare = vi
      .fn<Api['confirmShare']>()
      .mockRejectedValueOnce(refused(409, 'machine_locked'))
      .mockRejectedValue(refused(409, 'conflict'));
    const { d, sharing } = await confirmDialog(fakeApi(owned, { confirmShare }), locked([]));
    give(d);
    const said = await within(d).findByText(/the guest may have access/);
    expect(said.textContent).not.toContain("can't connect");
    owned.length = 0;
    await act(() => sharing.refresh('owned'));
    expect(d.textContent).not.toContain('Nothing was shared');
  });

  it.each([
    ['holds nothing it signed for', []],
    ['holds it', [onMachine({ ...accepted, not_after: Date.now() + DAY })]],
  ])('an invitation called gone, with a machine that %s', async (_, held) => {
    const owned = [accepted];
    const { d, sharing } = await confirmDialog(fakeApi(owned), locked([]));
    owned.length = 0;
    const lock = locked(held);
    await act(() => sharing.refresh('owned'));
    expect(d.textContent).toContain('This invitation was cancelled');
    expect(d.textContent).not.toContain('Nothing was shared');
    cleanup();
    const { container } = await render(<Gone machineId="m_1" shareId={accepted.id} />, fakeApi([]), lock);
    expect(container.textContent).toContain(
      held.length > 0 ? 'The machine still lets this guest in' : "hasn't confirmed that nothing was shared",
    );
  });

  it('the control plane’s conflict at the press, with the share gone, is not nothing shared', async () => {
    const owned = [accepted];
    const confirmShare = vi.fn<Api['confirmShare']>(async () => {
      owned.length = 0;
      throw refused(409, 'conflict');
    });
    const panel = <ConfirmPanel share={accepted} onDone={() => {}} onClose={() => {}} />;
    const { container } = await render(panel, fakeApi(owned, { confirmShare }), locked([]));
    fireEvent.click(screen.getByTestId('give-access'));
    expect(await screen.findByText(/This invitation was cancelled/)).toBeTruthy();
    expect(container.textContent).not.toContain('Nothing was shared');
  });

  it('an active share the machine has not signed for is not called given', async () => {
    const s = { ...accepted, state: 'active' as const, not_after: Date.now() + DAY };
    await render(<ConfirmPanel share={s} onDone={() => {}} onClose={() => {}} />, fakeApi([s]), locked([]));
    expect(screen.getByText(UNCONFIRMED)).toBeTruthy();
    expect(screen.queryByText('Access is given.')).toBeNull();
  });

  it.each([
    ['says nothing', null],
    ['signs that it holds nothing', []],
  ])('Decline asks the machine, which %s', async (_, held) => {
    const lock = locked(held);
    // Each answer is from the moment it was asked for.
    lock.answer('taken', async () => lock.show({ machines: new Map([['m_1', view(held)]]) }));
    const { d } = await confirmDialog(fakeApi([accepted]), lock);
    const before = lock.calls.filter((c) => c.what === 'taken').length;
    fireEvent.click(within(d).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(lock.calls.filter((c) => c.what === 'taken').length).toBeGreaterThan(before));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(screen.queryByText(new RegExp(NOT_ENDED)) !== null).toBe(held === null);
  });

  it('no answer, then Decline: the list goes on saying what the machine may hold', async () => {
    proven.mockRejectedValue(new Error('no answer'));
    const owned = [accepted];
    const api = fakeApi(owned, {
      confirmShare: honest(),
      revokeShare: vi.fn<Api['revokeShare']>(async () => void (owned.length = 0)),
    });
    const lock = locked([]);
    const { d } = await confirmDialog(api, lock);
    give(d);
    await waitFor(() => expect(proven).toHaveBeenCalledTimes(1));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    fireEvent.click(within(d).getByRole('button', { name: 'Decline' }));
    expect(await screen.findByText(new RegExp(NOT_ENDED))).toBeTruthy();
    cleanup();
    const { container } = await render(<SharingSection />, api, lock);
    expect(container.textContent).toContain('Bob Smith');
    expect(container.textContent).toContain('The guest may have access until');
  });

  it("a share given here stays in the list when the control plane drops it, until the machine's report", async () => {
    const owned = [accepted];
    const api = fakeApi(owned, { confirmShare: honest() });
    const lock = locked(null);
    const { d } = await confirmDialog(api, lock);
    give(d);
    await screen.findByTestId('access-given');
    owned.length = 0;
    cleanup();
    const { container } = await render(<SharingSection />, api, lock);
    expect(container.textContent).toContain('Still open on the machine');
    // The page's own memory does not outlive a later word of the machine.
    act(() => lock.show({ machines: new Map([['m_1', view([])]]) }));
    expect(container.textContent).not.toContain('Still open on the machine');
    expect(seen({ ...accepted, state: 'active' }, lock).on).toBe('unconfirmed');
  });

  it('a second grant without an answer is remembered after a report ended the first', async () => {
    const lock = locked(null);
    const { d } = await confirmDialog(fakeApi([accepted], { confirmShare: honest() }), lock);
    give(d);
    await screen.findByTestId('access-given');
    const s = { ...accepted, state: 'active' as const, not_after: Date.now() + DAY };
    lock.show({ machines: new Map([['m_1', view([onMachine(s, { ended: true })])]]) });
    proven.mockRejectedValue(new Error('no answer'));
    const k = keepable(s);
    if (typeof k === 'string') throw new Error(k);
    await keepShares({ lock, workspace: {} } as unknown as Parameters<typeof keepShares>[0], [k], () => {});
    expect(seen(s, lock).on).toBe('maybe');
  });
});

describe("the owner's list under Lock", () => {
  const section = async (owned: ShareItem[], lock: FakeLock) => {
    const r = await render(<SharingSection />, fakeApi(owned), lock);
    return r.container;
  };

  it('a share the machine has not signed for is never shown as active', async () => {
    const lock = locked([]);
    const root = await section([active()], lock);
    expect(root.textContent).toContain('Not confirmed');
    expect(root.textContent).not.toContain('Active');
    expect(lock.calls.filter((c) => c.what === 'taken')).toEqual([{ what: 'taken', args: ['m_1'] }]);
  });

  it("access and end are the machine's, whatever the control plane says", async () => {
    const s = active({ not_after: Date.now() + DAY });
    const root = await section(
      [s],
      locked([onMachine(s, { role: 'terminal.typist', notAfter: Date.now() + 20 * DAY })]),
    );
    expect(root.textContent).toContain('Can type');
    expect(root.textContent).not.toContain('Can view');
  });

  it.each(['accepted', 'invited'] as const)(
    'one the control plane calls %s is open where the machine says so',
    async (state) => {
      const s = { ...accepted, state, not_after: Date.now() + DAY };
      const root = await section([s], locked([onMachine(s)]));
      expect(root.textContent).toContain('Still open on the machine');
      expect(within(root).queryByRole('button', { name: 'Review' }) !== null).toBe(state === 'accepted');
    },
  );

  it('a machine that still lets a guest in after the end is believed', () => {
    const now = Date.now();
    const gone = active({ state: 'expired', not_after: now - 60_000 });
    expect(seen(gone, locked([onMachine(gone)]), now).on).toBe('lingers');
  });

  it.each(['loading', 'unreadable'] as Kept[])('nothing is a fact while what is kept is %s', async (kept) => {
    const s = active();
    const lock = fakeLock({ kept });
    const root = await section([s], lock);
    expect(root.textContent).toContain('Not confirmed');
    expect(root.textContent).not.toContain('Active');
    expect(hasAccess(s, lock)).toBe(false);
  });

  it.each([
    [/Stop sharing/, active()],
    [/Decline/, accepted],
    [/Cancel/, share({ state: 'invited' })],
  ])("%s in the row menu waits for the machine's word", async (name, s) => {
    const lock = locked(null);
    const root = await section([s], lock);
    const before = lock.calls.filter((c) => c.what === 'taken').length;
    fireEvent.click(within(root).getByRole('button', { name: /^More/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name }));
    expect(await screen.findByText(NOT_ENDED)).toBeTruthy();
    expect(lock.calls.filter((c) => c.what === 'taken').length).toBe(before + 1);
  });

  it("a name does not go with another person's ID", async () => {
    const s = active();
    const root = await section([s], locked([onMachine(s, { grantee: 'u_mallory' })]));
    expect(root.textContent).not.toContain('Bob Smith');
  });

  it('a share the control plane calls over, or leaves out, and the machine still lets in, is shown', async () => {
    const gone = active({ state: 'revoked', ended_at: Date.now() });
    const hidden = shareN(7, { state: 'active', grantee_id: 'u_eve', not_after: Date.now() + DAY });
    const root = await section([gone], locked([onMachine(gone), onMachine(hidden)]));
    expect(root.textContent?.match(/Still open on the machine/g)).toHaveLength(2);
  });

  it('one that ended when Lock changed is given again with its own end, and only then', async () => {
    const s = active();
    const lock = locked([onMachine(s, { ended: true })]);
    const root = await section([s], lock);
    expect(root.textContent).toContain('Ended when Lock changed');
    expect(root.textContent).toContain(`Would end ${dateText(s.not_after ?? 0)}`);
    expect(root.textContent).toContain(GUEST_LINE);
    expect(proven).not.toHaveBeenCalled();
    fireEvent.click(within(root).getByRole('button', { name: /Share again/ }));
    await waitFor(() => expect(proven).toHaveBeenCalledTimes(1));
    expect(grants()[0]?.doc.args.not_after).toBe(s.not_after);
  });

  it.each([
    ['said nothing of', false],
    ['signed for', true],
  ])('the page and a guest whom the machine has %s', async (_, said) => {
    // Any page: the notices are the shell's.
    history.replaceState(null, '', '/none');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const joined = active();
    const answers = [[{ ...joined, state: 'invited' as const }], [joined]];
    const shares = vi.fn(async () => ({ shares: answers.length > 1 ? answers.shift() : answers[0] }));
    const relayUsage = () => new Promise(() => {});
    const api = { ...fakeApi([]), shares, relayUsage } as unknown as Partial<Api>;
    const { lem } = renderSignedIn(null, { api, lem: { lock: locked(said ? [onMachine(joined)] : []) } });
    cleanup();
    const setEngines = () => {};
    const workspace = {
      ...lem.workspace,
      setEngines,
      snapshot: { waiting: 0, tabs: [], full: null, tiles: null },
    };
    const here = { ...lem, workspace, session: { ...lem.session, sharing: true } };
    render_(<AppShell lem={here as unknown as typeof lem} />);
    const soon = () => act(() => new Promise((r) => setTimeout(r, 50)));
    await soon();
    vi.advanceTimersByTime(SHARE_POLL_MS);
    await soon();
    expect(shares).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/now has access/) !== null).toBe(said);
  });

  it('nobody is announced as having access on the control plane’s word', async () => {
    const lock = locked([]);
    const owned = [{ ...accepted, state: 'invited' as ShareItem['state'] }];
    const api = fakeApi(owned);
    const store = new SharingStore(api as unknown as Api, { on: true, access: (s) => hasAccess(s, lock) });
    const events: SharingEvent[] = [];
    store.onEvent((e) => events.push(e));
    await store.refresh('owned');
    owned[0] = { ...accepted, state: 'active', joined_notice: true, not_after: Date.now() + DAY };
    await store.refresh('owned');
    expect(events.filter((e) => e.kind === 'joined')).toEqual([]);
    const { owned: read } = store.getSnapshot();
    expect(read.state === 'ok' && read.value[0]?.joined_notice).toBe(false);
  });
});

describe('Continue sharing under Lock', () => {
  const held = active({ resource: APP, resource_label: 'site', role: 'app.user', held: 'listener_changed' });

  it('repins with the very end the machine holds, and asks the control plane nothing', async () => {
    const at = (held.not_after ?? 0) - 12_345;
    const api = fakeApi([held]);
    await render(
      <ContinueSharing shares={[held]} alias="laptop" />,
      api,
      locked([onMachine(held, { held: true, notAfter: at })]),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Continue sharing' }));
    await waitFor(() => expect(proven).toHaveBeenCalledTimes(1));
    expect(grants()[0]?.doc).toMatchObject({
      target: { kind: 'app', id: APP },
      args: { repin: true, not_after: at, role: 'app.user' },
    });
    expect(api.repinShare).not.toHaveBeenCalled();
  });

  it('nothing is proven for a share the machine has not signed for', async () => {
    await render(<ContinueSharing shares={[held]} alias="laptop" />, fakeApi([held]), locked(null));
    fireEvent.click(screen.getByRole('button', { name: 'Continue sharing' }));
    expect(await screen.findByText(UNCONFIRMED)).toBeTruthy();
    expect(proven).not.toHaveBeenCalled();
  });
});

describe('Continue sharing with other terms than are shown', () => {
  const held = active({ resource: APP, resource_label: 'site', role: 'app.user', held: 'listener_changed' });
  it.each([
    ['person', { grantee: 'u_mallory' }],
    ['app', { resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ' }],
    ['access', { role: 'terminal.typist' }],
  ])('another %s: not proven', async (_, over) => {
    await render(
      <ContinueSharing shares={[held]} alias="laptop" />,
      fakeApi([held]),
      locked([onMachine(held, { held: true, ...over })]),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Continue sharing' }));
    expect(await screen.findByText(/holds this share with other details/)).toBeTruthy();
    expect(proven).not.toHaveBeenCalled();
  });
});

describe('Stop sharing under Lock', () => {
  function Stop({ s }: { s: ShareItem }) {
    const stop = useStopSharing();
    return <button onClick={() => void stop(s)}>stop</button>;
  }
  const press = async (lock: FakeLock, s: ShareItem) => {
    await render(<Stop s={s} />, fakeApi([s]), lock);
    fireEvent.click(screen.getByRole('button', { name: 'stop' }));
  };

  it('a revoke the control plane swallowed is not called stopped', async () => {
    const s = active();
    await press(locked([onMachine(s)]), s);
    expect(await screen.findByText(NOT_ENDED)).toBeTruthy();
    expect(screen.queryByText(/They were disconnected/)).toBeNull();
  });

  it('a machine that is offline is still held to Lock: not active, and not stopped, by any other word', async () => {
    const s = active();
    const lock = locked(null, { stands: 'offline' });
    lock.answer('taken', async () => {
      throw new LockStop('silent');
    });
    expect(seen(s, lock).on).toBe('unconfirmed');
    await press(lock, s);
    expect(await screen.findByText(NOT_ENDED)).toBeTruthy();
    expect(screen.queryByText(/They were disconnected/)).toBeNull();
  });

  it('a machine that could not be asked, or whose list was cut, proves nothing', async () => {
    const silent = locked([]);
    silent.answer('taken', async () => {
      throw new LockStop('silent');
    });
    await press(silent, active());
    expect(await screen.findByText(NOT_ENDED)).toBeTruthy();
    cleanup();
    await press(locked([], { sharesCut: true }), active());
    expect(await screen.findByText(NOT_ENDED)).toBeTruthy();
  });

  it('once the machine signs that nobody comes in on it, it is', async () => {
    const s = active();
    const lock = locked([onMachine(s)]);
    lock.answer('taken', async () => {
      lock.show({ machines: new Map([['m_1', view([])]]) });
    });
    await press(lock, s);
    expect(await screen.findByText(/They were disconnected/)).toBeTruthy();
  });
});

describe('KeepShares', () => {
  const MACHINES = ['m_1'];
  const BOTH = ['m_1', 'm_2'];
  function Mounted({ change }: { change?: () => void }) {
    const keep = useKeepShares();
    const [busy, setBusy] = useState(false);
    return (
      <>
        <KeepShares machineIds={MACHINES} {...keep.props} />
        <button
          disabled={busy}
          onClick={() => {
            setBusy(true);
            // As a dialog does: the Change first, and what it did is drawn before run() is called.
            change?.();
            setTimeout(() => void keep.run(), 20);
          }}
        >
          run
        </button>
      </>
    );
  }
  const bob = active();
  const carol = shareN(2, {
    state: 'active',
    grantee_id: 'u_carol',
    grantee_name: HOSTILE.markup,
    not_after: Date.now() + 2 * DAY,
  });
  const years = shareN(3, {
    state: 'active',
    grantee_id: 'u_dan',
    grantee_name: 'Dan',
    not_after: Date.now() + 4000 * DAY,
  });
  const afterwards = (lock: FakeLock, shares: MachineShare[] | null) =>
    lock.answer('taken', async () => {
      lock.show({ state: 'open', kept: 'known', machines: new Map([['m_1', view(shares)]]) });
    });

  it('names every share that ends, with nothing chosen and no way to choose all', async () => {
    await render(<Mounted />, fakeApi([bob, carol, years, accepted]), fakeLock());
    const root = screen.getByTestId('keep-shares');
    const boxes = within(root).getAllByRole<HTMLInputElement>('checkbox');
    expect(boxes.map((b) => [b.checked, b.disabled])).toEqual([
      [false, false],
      [false, false],
      [false, true],
    ]);
    expect(within(root).queryByRole('button')).toBeNull();
    expect(root.textContent).toContain(`Until ${dateText(bob.not_after ?? 0)}`);
    expect(root.textContent).toContain('Its end is too far off to keep');
    expect(root.textContent).toContain(GUEST_LINE);
    expect(root.querySelector('img')).toBeNull();
  });

  it('proves only what was ticked, after the machine signed, with the end shown', async () => {
    const lock = fakeLock();
    await render(<Mounted />, fakeApi([bob, carol]), lock);
    fireEvent.click(screen.getByRole('checkbox', { name: /Bob Smith/ }));
    afterwards(lock, [onMachine(bob, { ended: true }), onMachine(carol, { ended: true })]);
    proven.mockImplementation(async () => {
      expect(lock.calls.some((c) => c.what === 'taken')).toBe(true);
      return yes;
    });
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    expect(await screen.findByText('Shared again')).toBeTruthy();
    expect(grants()).toHaveLength(1);
    expect(grants()[0]?.doc.args).toMatchObject({ grant_id: bob.id, not_after: bob.not_after });
    expect(grants()[0]?.doc.args).not.toHaveProperty('repin');
    const rows = screen.getAllByRole('listitem').map((r) => r.textContent);
    expect(rows.map((r) => r?.includes('Until '))).toEqual([true, false]);
  });

  it.each([
    ['another person', { grantee: 'u_mallory' }],
    ['more access', { role: 'terminal.typist' }],
    ['another terminal', { resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ' }],
  ])('the machine holds it with %s than was shown: not proven', async (_, over) => {
    const lock = fakeLock();
    await render(<Mounted />, fakeApi([bob]), lock);
    fireEvent.click(screen.getByRole('checkbox', { name: /Bob Smith/ }));
    afterwards(lock, [onMachine(bob, { ended: true, ...over })]);
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    expect(await screen.findByText(/holds this share with other details/)).toBeTruthy();
    expect(screen.getByRole('listitem').textContent).toContain('Can view');
    expect(proven).not.toHaveBeenCalled();
  });

  it.each([
    ['has ended is given the end shown, whatever end the machine lists', true],
    ['is open with another end is left alone', false],
  ])('a share that %s', async (_, ended) => {
    const lock = locked([onMachine(bob, { ended, notAfter: Date.now() + 25 * DAY })]);
    const k = keepable(bob);
    if (typeof k === 'string') throw new Error(k);
    const told = vi.fn();
    await keepShares({ lock, workspace: {} } as unknown as Parameters<typeof keepShares>[0], [k], told);
    expect(told.mock.calls[0]?.[1]).toEqual(ended ? null : expect.objectContaining({ what: 'changed' }));
    expect(grants().map((g) => g.doc.args.not_after)).toEqual(ended ? [bob.not_after] : []);
  });

  it('a machine that signed that it stands elsewhere is proven nothing', async () => {
    const lock = fakeLock();
    await render(<Mounted />, fakeApi([bob]), lock);
    fireEvent.click(screen.getByRole('checkbox', { name: /Bob Smith/ }));
    lock.answer('taken', async () => {
      lock.show({
        state: 'open',
        kept: 'known',
        machines: new Map([['m_1', view([onMachine(bob, { ended: true })])]]),
      });
      throw new LockStop('stuck');
    });
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    const row = await screen.findByText(new RegExp(STOP_TEXT.stuck));
    expect(row.textContent).not.toContain('Ended');
    expect(proven).not.toHaveBeenCalled();
  });

  it('the Change moves the list on before run(): the choice made at the press still gets its answer', async () => {
    const lock = fakeLock();
    const other = [onMachine(bob, { ended: true, role: 'terminal.typist' })];
    const change = () =>
      lock.show({ state: 'open', kept: 'known', machines: new Map([['m_1', view(other)]]) });
    await render(<Mounted change={change} />, fakeApi([bob]), lock);
    fireEvent.click(screen.getByRole('checkbox', { name: /Bob Smith/ }));
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    expect(await screen.findByText(/holds this share with other details/)).toBeTruthy();
    expect(proven).not.toHaveBeenCalled();
  });

  it("ended is each machine's own word: one that does not answer has not said it", async () => {
    const lock = fakeLock();
    const there = shareN(5, {
      state: 'active',
      machine_id: 'm_2',
      grantee_id: 'u_eve',
      grantee_name: 'Eve',
      not_after: Date.now() + DAY,
    });
    function Two() {
      const keep = useKeepShares();
      return (
        <>
          <KeepShares machineIds={BOTH} {...keep.props} />
          <button onClick={() => void keep.run()}>run</button>
        </>
      );
    }
    let answer = () => {};
    lock.answer('taken', (id) =>
      id === 'm_1' ? new Promise<void>((r) => (answer = r)) : new Promise(() => {}),
    );
    await render(<Two />, fakeApi([bob, there]), lock);
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    const root = screen.getByTestId('keep-shares');
    await waitFor(() => expect(lock.calls.filter((c) => c.what === 'taken')).toHaveLength(2));
    expect(root.textContent).not.toMatch(/ended/i);
    await act(async () => answer());
    const [one, two] = screen.getAllByRole('listitem').map((x) => x.textContent);
    expect(one).toContain('Ended');
    expect(two).not.toContain('Ended');
  });

  it('asks a machine once after the Change, and none that has no share in the list', async () => {
    const lock = locked([onMachine(bob)]);
    lock.show({
      machines: new Map([
        ['m_1', view([onMachine(bob)])],
        ['m_2', view([])],
      ]),
    });
    function Two() {
      const keep = useKeepShares();
      return (
        <>
          <KeepShares machineIds={BOTH} {...keep.props} />
          <button onClick={() => void keep.run()}>run</button>
        </>
      );
    }
    const asked = () => lock.calls.filter((c) => c.what === 'taken').map((c) => c.args[0]);
    await render(<Two />, fakeApi([bob]), lock);
    expect(asked()).toEqual(['m_1']);
    fireEvent.click(screen.getByRole('checkbox', { name: /Bob Smith/ }));
    afterwards(lock, [onMachine(bob, { ended: true })]);
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    expect(await screen.findByText('Shared again')).toBeTruthy();
    expect(asked()).toEqual(['m_1', 'm_1']);
  });

  it('a machine that does not answer is offline, and nothing on it is called ended', async () => {
    const lock = fakeLock();
    lock.answer('taken', async () => {
      throw new LockStop('silent');
    });
    await render(<Mounted />, fakeApi([bob, carol]), lock);
    fireEvent.click(screen.getByRole('checkbox', { name: /Bob Smith/ }));
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    await waitFor(() => expect(screen.getAllByText('Offline')).toHaveLength(2));
    expect(screen.getByTestId('keep-shares').textContent).not.toContain('Ended');
    expect(proven).not.toHaveBeenCalled();
  });

  it('a machine that stands elsewhere has not confirmed that anything ended', async () => {
    const lock = fakeLock();
    lock.answer('taken', async () => {
      throw new LockStop('stuck');
    });
    await render(<Mounted />, fakeApi([bob]), lock);
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    expect(await screen.findByText('Not confirmed')).toBeTruthy();
  });

  it.each([
    ['refused it', () => proven.mockResolvedValue(no('unavailable'))],
    ['did not answer', () => proven.mockRejectedValue(new Error('no answer'))],
  ])('a share given again by a machine that %s: its report is read again', async (_, fail) => {
    fail();
    const ended = [onMachine(bob, { ended: true })];
    const lock = locked(ended);
    const k = keepable(bob);
    if (typeof k === 'string') throw new Error(k);
    const deps = { lock, workspace: {} } as unknown as Parameters<typeof keepShares>[0];
    await keepShares(deps, [k], () => {});
    // Once before the grant, and once after it.
    expect(lock.calls.filter((c) => c.what === 'taken')).toHaveLength(2);
  });

  it('nothing is proven without a pass', async () => {
    const lock = locked([onMachine(bob, { ended: true })]);
    lock.show({ state: 'locked' });
    const k = keepable(bob);
    if (typeof k === 'string') throw new Error(k);
    const told = vi.fn();
    await keepShares({ lock } as unknown as Parameters<typeof keepShares>[0], [k], told);
    expect(told.mock.calls[0]?.[1]).toMatchObject({ what: 'unlock' });
    expect(proven).not.toHaveBeenCalled();
  });

  it('a share the owner stopped is not offered, though the machine still holds it', async () => {
    const gone = active({ state: 'revoked', ended_at: Date.now() });
    await render(<Mounted />, fakeApi([gone]), locked([onMachine(gone)]));
    expect(screen.queryByTestId('keep-shares')).toBeNull();
  });

  it('a machine that did not say what it holds is proven nothing', async () => {
    const lock = fakeLock();
    await render(<Mounted />, fakeApi([bob]), lock);
    fireEvent.click(screen.getByRole('checkbox', { name: /Bob Smith/ }));
    afterwards(lock, null);
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    expect(await screen.findByText(`Ended. ${UNCONFIRMED}`)).toBeTruthy();
    expect(proven).not.toHaveBeenCalled();
  });

  it('a share that changed after it was ticked is ticked no more', async () => {
    const owned = [bob];
    const { sharing } = await render(<Mounted />, fakeApi(owned), fakeLock());
    fireEvent.click(screen.getByRole('checkbox', { name: /Bob Smith/ }));
    owned[0] = { ...bob, grantee_id: 'u_mallory' };
    await act(() => sharing.refresh('owned'));
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false));
  });
});

describe('with Lock off', () => {
  it('sharing asks the control plane what it always did, says the same, and asks Lock nothing', async () => {
    const until = Date.now() + 9 * DAY;
    const confirmShare = vi.fn<Api['confirmShare']>(async () => ({
      ...accepted,
      state: 'active',
      not_after: until,
    }));
    const lock = fakeLock();
    const { d } = await confirmDialog(fakeApi([accepted, active()], { confirmShare }), lock);
    expect(d.textContent).toContain('(24 hours)');
    expect(within(d).queryByTestId('guest-line')).toBeNull();
    give(d);
    expect((await screen.findByTestId('access-given')).textContent).toContain(dateText(until));
    expect(confirmShare.mock.calls).toEqual([
      [accepted.id, { grantee_id: 'u_bob', role: 'terminal.typist', lifetime: 86400 }],
    ]);
    expect(proven).not.toHaveBeenCalled();
    expect(lock.calls).toEqual([]);
  });

  it("the list is the control plane's, and Continue sharing goes to it", async () => {
    const held = active({ resource: APP, role: 'app.user', held: 'listener_changed' });
    const api = fakeApi([held]);
    const lock = fakeLock();
    const { container } = await render(<SharingSection />, api, lock);
    expect(container.textContent).not.toContain('Not confirmed');
    fireEvent.click(within(container).getByRole('button', { name: 'Continue sharing' }));
    await waitFor(() => expect(api.repinShare).toHaveBeenCalledWith(held.id));
    expect(proven).not.toHaveBeenCalled();
    expect(lock.calls).toEqual([]);
  });
});
