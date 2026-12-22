// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Shares under Lock, against a control plane that lies. The grant is read where it is handed to be
// proven: what is in it is what the machine is asked to take.

import { act, cleanup, fireEvent, render as render_, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import { runOperation, type OperationOutcome } from '@/api/operations';
import type { OperationDoc, ProblemCode, ShareItem } from '@/api/types';
import { KeepShares, useKeepShares } from '@/components/lock/KeepShares';
import { ContinueSharing } from '@/components/sharing/OwnerShares';
import { SharingSection } from '@/components/sharing/OwnerSharing';
import { useStopSharing } from '@/components/sharing/actions';
import { AppShell } from '@/components/shell/AppShell';
import { SharingStore, type SharingEvent } from '@/lib/share-store';
import { dateText, SHARE_POLL_MS } from '@/lib/sharing';
import { ToastStore } from '@/lib/toasts';
import { fakeLock, type FakeLock } from '@/test-lock';
import { HOSTILE, share, shareN, TRM } from '@/test-sharing';
import { app, list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';
import { LockStop, STOP_TEXT, type MachineShare, type MachineView } from './keeper';
import { END_MARGIN_MS, GUEST_LINE, hasAccess, keptEnd, shareEnd } from './shares';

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
  reached: true,
  at: Math.floor(Date.now() / 1000),
  acceptsRemoved: false,
  shares,
  sharesCut: false,
  ...over,
});
const locked = (shares: MachineShare[] | null, over: Partial<MachineView> = {}) =>
  fakeLock({ state: 'open', machines: new Map([['m_1', view(shares, over)]]) });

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
    expect(await within(d).findByText(/Lem has not recorded it/)).toBeTruthy();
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
      lock.show({ state: 'open', machines: new Map([['m_1', view([])]]) });
    });
    const api = fakeApi([accepted], {
      confirmShare: vi.fn<Api['confirmShare']>().mockRejectedValue(refused(409, 'machine_locked')),
    });
    const { d } = await confirmDialog(api, lock);
    give(d);
    expect(await within(d).findByText(/laptop is locked. Look at the end shown now/)).toBeTruthy();
    expect(within(d).getByTestId('guest-line')).toBeTruthy();
    expect(proven).not.toHaveBeenCalled();
  });

  it('a browser that has held a lock asks the machine before it believes the control plane', async () => {
    const lock = fakeLock({ known: true });
    lock.answer('taken', async () => {
      lock.show({ state: 'locked', machines: new Map([['m_1', view([])]]) });
    });
    const api = fakeApi([accepted]);
    const { d } = await confirmDialog(api, lock);
    give(d);
    expect(await within(d).findByRole('button', { name: 'Unlock' })).toBeTruthy();
    expect(api.confirmShare).not.toHaveBeenCalled();
    expect(proven).not.toHaveBeenCalled();
  });

  it('a browser without a pass sends nothing at all', async () => {
    const lock = locked([]);
    lock.show({ state: 'locked' });
    const api = fakeApi([accepted]);
    const { d } = await confirmDialog(api, lock);
    expect((within(d).getByTestId('give-access') as HTMLButtonElement).disabled).toBe(true);
    // Before the terms: on a phone the end of the dialog is out of sight.
    const unlock = within(d).getByRole('button', { name: 'Unlock' });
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

describe("the owner's list under Lock", () => {
  const section = async (owned: ShareItem[], lock: FakeLock) => {
    const r = await render(<SharingSection />, fakeApi(owned), lock);
    return r.container;
  };

  it('a share the machine has not signed for is never shown as active', async () => {
    const lock = locked([]);
    const root = await section([active()], lock);
    expect(root.textContent).toContain('Not confirmed');
    expect(root.textContent).toContain("laptop hasn't confirmed this share");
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

  it("a name does not go with another person's ID", async () => {
    const s = active();
    const root = await section([s], locked([onMachine(s, { grantee: 'u_mallory' })]));
    expect(root.textContent).not.toContain('Bob Smith');
  });

  it('a share the control plane calls over, or leaves out, and the machine still lets in, is shown', async () => {
    const gone = active({ state: 'revoked', ended_at: Date.now() });
    const hidden = shareN(7, { state: 'active', grantee_id: 'u_eve', not_after: Date.now() + DAY });
    const root = await section([gone], locked([onMachine(gone), onMachine(hidden)]));
    expect(root.textContent?.match(/Still open on laptop/g)).toHaveLength(2);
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
    expect(await screen.findByText("laptop hasn't confirmed this share.")).toBeTruthy();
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
    expect(await screen.findByText(/hasn't confirmed that it stopped sharing/)).toBeTruthy();
    expect(screen.queryByText(/They were disconnected/)).toBeNull();
  });

  it('a report from before the revoke proves nothing', async () => {
    await press(locked([], { at: Math.floor(Date.now() / 1000) - 60 }), active());
    expect(await screen.findByText(/hasn't confirmed that it stopped sharing/)).toBeTruthy();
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
      lock.show({ state: 'open', machines: new Map([['m_1', view(shares)]]) });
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
    expect(root.textContent).toContain(`until ${dateText(bob.not_after ?? 0)}`);
    expect(root.textContent).toContain('with an end too far off to keep');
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
    expect(rows.map((r) => r?.includes('until '))).toEqual([true, false]);
  });

  it.each([
    ['another person', { grantee: 'u_mallory' }],
    ['more access', { role: 'terminal.typist' }],
    ['another terminal', { resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ' }],
    ['another end', { notAfter: Date.now() + 25 * DAY }],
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

  it('a machine that signed that it stands elsewhere is proven nothing', async () => {
    const lock = fakeLock();
    await render(<Mounted />, fakeApi([bob]), lock);
    fireEvent.click(screen.getByRole('checkbox', { name: /Bob Smith/ }));
    lock.answer('taken', async () => {
      lock.show({ state: 'open', machines: new Map([['m_1', view([onMachine(bob, { ended: true })])]]) });
      throw new LockStop('fork');
    });
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    expect(await screen.findByText(STOP_TEXT.fork)).toBeTruthy();
    expect(proven).not.toHaveBeenCalled();
  });

  it('the Change moves the list on before run(): the choice made at the press still gets its answer', async () => {
    const lock = fakeLock();
    const other = [onMachine(bob, { ended: true, notAfter: Date.now() + 25 * DAY })];
    const change = () => lock.show({ state: 'open', machines: new Map([['m_1', view(other)]]) });
    await render(<Mounted change={change} />, fakeApi([bob]), lock);
    fireEvent.click(screen.getByRole('checkbox', { name: /Bob Smith/ }));
    fireEvent.click(screen.getByRole('button', { name: 'run' }));
    expect(await screen.findByText(/holds this share with other details/)).toBeTruthy();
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
    expect(await screen.findByText("laptop hasn't confirmed this share.")).toBeTruthy();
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
