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

// The sharing screens against a mocked API: the owner's Share dialog and
// confirmation, the invitation page, Shared with me, reports and presence;
// every state and refusal the API names, and names a hostile party picks.

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { PresenceResponse, ProblemCode, ShareItem } from '@/api/types';
import type { DialogRequest } from '@/components/dialogs/controller';
import { PaneHead } from '@/components/workspace/Panes';
import { SharingStore } from '@/lib/share-store';
import { leavePage } from '@/lib/sharing';
import type { Tab } from '@/runtime/workspace';
import { list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';
import { HOSTILE, SHR, share, shareN, TOKEN, TRM } from '@/test-sharing';
import { InvitationPage } from './Invitation';
import { ShareResume, SharingSection } from './OwnerSharing';
import { SharedLine } from './Presence';
import { SharedPage } from './SharedPage';

const refused = (status: number, code: ProblemCode, extra: { contact?: string } = {}) =>
  new ProblemError({ type: 'about:blank', title: 'Refused', status, code, ...extra });

const BUILD = terminal(TRM, 'build');
const LAPTOP = machine('m_1', 'laptop');

type Fn<K extends keyof Api> = Api[K];
type Fake = {
  [K in
    | 'shares'
    | 'shared'
    | 'createShare'
    | 'confirmShare'
    | 'revokeShare'
    | 'leaveShare'
    | 'lookupInvitation'
    | 'acceptInvitation'
    | 'declineInvitation'
    | 'machinePresence'
    | 'sharedPresence'
    | 'report']: Mock<Fn<K>>;
} & Pick<Api, 'machines' | 'resources'>;

/** An API with the inventory (laptop, its terminal build) and the share lists; `over` replaces calls. */
function fakeApi(over: Partial<Api> & { owned?: ShareItem[]; mine?: ShareItem[] } = {}): Fake {
  const { owned = [], mine = [], ...rest } = over;
  const fake: Fake = {
    machines: async () => ({ machines: [LAPTOP] }),
    resources: async (id: string) => list(id, [BUILD]),
    shares: vi.fn<Fn<'shares'>>(async () => ({ shares: owned })),
    shared: vi.fn<Fn<'shared'>>(async () => ({ shares: mine })),
    createShare: vi.fn<Fn<'createShare'>>(),
    confirmShare: vi.fn<Fn<'confirmShare'>>(),
    revokeShare: vi.fn<Fn<'revokeShare'>>(async () => {}),
    leaveShare: vi.fn<Fn<'leaveShare'>>(async () => {}),
    lookupInvitation: vi.fn<Fn<'lookupInvitation'>>(),
    acceptInvitation: vi.fn<Fn<'acceptInvitation'>>(),
    declineInvitation: vi.fn<Fn<'declineInvitation'>>(async () => {}),
    machinePresence: vi.fn<Fn<'machinePresence'>>(),
    sharedPresence: vi.fn<Fn<'sharedPresence'>>(),
    report: vi.fn<Fn<'report'>>(async () => 'rpt01JDX5Q0Z8K3M4N5P6R7S8T9VW'),
  };
  return Object.assign(fake, rest);
}

async function render(ui: React.ReactNode, api: ReturnType<typeof fakeApi>, lem = {}) {
  const sharing = new SharingStore(api as unknown as Api);
  await sharing.refresh('owned');
  const r = renderSignedIn(ui, { api: api as unknown as Partial<Api>, sharing, lem });
  // The first poll's answer lands inside act.
  await act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });
  return { ...r, sharing };
}

const shareDialog = (over: Partial<DialogRequest & { kind: 'share' }> = {}): DialogRequest => ({
  kind: 'share',
  machineId: 'm_1',
  terminalId: TRM,
  ...over,
});

/** [secure] Nothing a name holds became markup. */
function noMarkup(root: HTMLElement) {
  expect(root.querySelector('img')).toBeNull();
  expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
}

beforeEach(() => {
  history.replaceState(null, '', '/');
  sessionStorage.clear();
});
afterEach(cleanup);

describe('Share dialog: inviting', () => {
  it('offers Can view (default, 7 days) and Can type (24 hours, at most 30 days), each in one line', async () => {
    await render(<OpenDialog request={shareDialog()} />, fakeApi());
    const d = await screen.findByRole('dialog', { name: 'Share build' });
    const view = within(d).getByRole('radio', { name: /Can view/ });
    const type = within(d).getByRole('radio', { name: /Can type/ });
    expect((view as HTMLInputElement).checked).toBe(true);
    expect(d.textContent).toContain('Cannot type.');
    expect(d.textContent).toContain('run any command as you on laptop');
    const life = within(d).getByLabelText('Access ends after') as HTMLSelectElement;
    expect(life.selectedOptions[0]?.textContent).toBe('7 days');
    fireEvent.click(type);
    expect(life.selectedOptions[0]?.textContent).toBe('24 hours');
    expect([...life.options].map((o) => o.textContent).at(-1)).toBe('30 days');
  });

  it('a link invitation: created, and its link shown once with the token in the fragment', async () => {
    const created = share();
    const api = fakeApi({ createShare: vi.fn(async () => ({ share: created, token: TOKEN })) });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share build' });
    fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
    const ready = await screen.findByRole('dialog', { name: 'Invitation ready' });
    expect(api.createShare).toHaveBeenCalledWith({
      machine_id: 'm_1',
      resource: TRM,
      role: 'terminal.viewer',
      lifetime: 7 * 86400,
    });
    expect((within(ready).getByLabelText('Invitation link') as HTMLInputElement).value).toBe(
      `https://app.lem.test/i#${TOKEN}`,
    );
    expect(ready.textContent).toContain('Anyone who opens the link can accept it.');
    expect(ready.textContent).toContain('Nothing is shared until you confirm who accepted.');
  });

  it('an email invitation says where the invitee also finds it', async () => {
    const api = fakeApi({
      createShare: vi.fn(async () => ({ share: share({ email: 'bob@example.com' }), token: TOKEN })),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share build' });
    fireEvent.change(within(d).getByLabelText('Email'), { target: { value: 'bob@example.com' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Invite' }));
    const ready = await screen.findByRole('dialog', { name: 'Invitation ready' });
    expect(api.createShare).toHaveBeenCalledWith(expect.objectContaining({ email: 'bob@example.com' }));
    expect(ready.textContent).toContain('If bob@example.com signs in to Lem with that address');
  });

  it('refuses an address that is not one, before asking', async () => {
    const api = fakeApi();
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share build' });
    fireEvent.change(within(d).getByLabelText('Email'), { target: { value: 'not an address' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Invite' }));
    expect(within(d).getByLabelText('Email').getAttribute('aria-invalid')).toBe('true');
    expect(api.createShare).not.toHaveBeenCalled();
  });

  it('Can type: the warning first; a sign-in is asked for, the form kept in this tab, never in the URL', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    const api = fakeApi({ createShare: vi.fn(async () => Promise.reject(refused(401, 'reauth_required'))) });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share build' });
    fireEvent.change(within(d).getByLabelText('Email'), { target: { value: 'bob@example.com' } });
    fireEvent.click(within(d).getByRole('radio', { name: /Can type/ }));
    fireEvent.click(within(d).getByRole('button', { name: 'Invite' }));
    expect(api.createShare).not.toHaveBeenCalled();
    expect(d.textContent).toContain('Never share it because someone contacted you offering help or support.');
    expect(d.textContent).toContain('Let bob@example.com type in build?');
    fireEvent.click(within(d).getByRole('button', { name: "Continue and confirm it's you" }));
    await waitFor(() => expect(to).toHaveBeenCalled());
    const url = to.mock.calls[0]?.[0] ?? '';
    expect(url).toBe(`/auth/step-up?return_to=${encodeURIComponent('/?share=resume')}`);
    expect(url).not.toContain('bob');
    expect(JSON.parse(sessionStorage.getItem('lem-share-draft') ?? '{}')).toMatchObject({
      email: 'bob@example.com',
      role: 'terminal.typist',
      lifetime: 86400,
    });
    to.mockRestore();
  });

  it('back from the sign-in: the warning again, filled in, and one click creates it', async () => {
    sessionStorage.setItem(
      'lem-share-draft',
      JSON.stringify({
        machineId: 'm_1',
        terminalId: TRM,
        email: 'bob@example.com',
        role: 'terminal.typist',
        lifetime: 8 * 3600,
      }),
    );
    history.replaceState(null, '', '/workspace?share=resume');
    const api = fakeApi({
      createShare: vi.fn(async () => ({ share: share({ role: 'terminal.typist' }), token: TOKEN })),
    });
    await render(<ShareResume />, api);
    const d = await screen.findByRole('dialog', { name: 'Share build' });
    expect(location.search).toBe('');
    expect(d.textContent).toContain('You signed in again.');
    expect(d.textContent).toContain('Access ends 8 hours after you give it.');
    fireEvent.click(within(d).getByRole('button', { name: 'Create invitation' }));
    await screen.findByRole('dialog', { name: 'Invitation ready' });
    expect(api.createShare).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'terminal.typist', lifetime: 8 * 3600, email: 'bob@example.com' }),
    );
    expect(sessionStorage.getItem('lem-share-draft')).toBeNull();
  });

  it('limit reached: which limit, and what to do', async () => {
    const owned = Array.from({ length: 20 }, (_, i) => shareN(i, { state: 'invited', resource: `trm_${i}` }));
    const api = fakeApi({
      owned,
      createShare: vi.fn(async () => Promise.reject(refused(429, 'limit_reached'))),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share build' });
    fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
    expect(await within(d).findByText(/You have 20 open invitations\. Cancel one/)).toBeTruthy();
  });

  it('lists who has the terminal, by state, with what can be done', async () => {
    const owned = [
      shareN(1, { state: 'invited', email: 'dave@example.net' }),
      shareN(2, {
        state: 'accepted',
        grantee_id: 'u_2',
        grantee_name: 'Erin',
        grantee_email: 'erin@example.com',
      }),
      shareN(3, {
        state: 'active',
        grantee_id: 'u_3',
        grantee_name: 'Carol',
        not_after: Date.now() + 6.5 * 86400_000,
      }),
      shareN(4, { state: 'ended', end_reason: 'lost_on_machine', ended_at: Date.now() - 1000 }),
      shareN(5, { state: 'active', resource: 'trm_other', grantee_name: 'Not here' }),
    ];
    const api = fakeApi({ owned });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share build' });
    const people = within(d).getByRole('list', { name: 'People with access' });
    expect(people.textContent).toContain('Ada(you)');
    expect(people.textContent).toContain('dave@example.net');
    expect(people.textContent).toContain('Waiting for you to confirm');
    expect(people.textContent).toContain('6 days left');
    expect(people.textContent).not.toContain('Not here');
    const ended = within(d).getByRole('list', { name: 'Ended recently' });
    expect(ended.textContent).toContain('Someone');
    expect(ended.textContent).toContain('Share again');
    // Stop sharing with Carol.
    fireEvent.click(within(people).getByRole('button', { name: 'More: Carol' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop sharing' }));
    await waitFor(() => expect(api.revokeShare).toHaveBeenCalledWith(shareN(3).id));
  });

  it('[secure] hostile names are text: no markup, no bidi override, long ones cut with a title', async () => {
    const owned = [
      shareN(1, {
        state: 'active',
        grantee_id: 'u_2',
        grantee_name: HOSTILE.markup,
        grantee_email: HOSTILE.rtl,
      }),
      shareN(2, { state: 'active', grantee_id: 'u_3', grantee_name: HOSTILE.long }),
    ];
    const { container } = await render(<OpenDialog request={shareDialog()} />, fakeApi({ owned }));
    const d = await screen.findByRole('dialog', { name: 'Share build' });
    noMarkup(container.ownerDocument.body);
    expect(d.textContent).toContain(HOSTILE.markup);
    expect(d.textContent).not.toContain('\u202E');
    expect(d.textContent).toContain('Bobfdp.exe');
    const long = within(d).getByTitle(HOSTILE.long.slice(0, 256) + '…');
    expect(long.className).toContain('truncate');
    expect(long.tagName).toBe('BDI');
  });
});

describe('Confirm: giving access to the account that accepted', () => {
  const accepted = share({
    state: 'accepted',
    grantee_id: 'u_bob',
    grantee_name: 'Bob Smith',
    grantee_email: 'bob@example.com',
    grantee_provider: 'GitHub',
    grantee_since: Date.now() - 2 * 86400_000,
    role: 'terminal.typist',
    lifetime: 86400,
  });

  async function confirmDialog(api: ReturnType<typeof fakeApi>, s: ShareItem = accepted) {
    api.shares.mockImplementation(async () => ({ shares: [s] }));
    await render(<OpenDialog request={shareDialog({ confirm: s.id })} />, api);
    return screen.findByRole('dialog', { name: 'Give access?' });
  }

  it('shows who first: name, verified email, provider, account age; then what, where, for how long', async () => {
    const d = await confirmDialog(fakeApi());
    const who = within(d).getByTestId('confirm-identity');
    expect(who.textContent).toContain('Bob Smith');
    expect(who.textContent).toContain('bob@example.com');
    expect(who.textContent).toContain('Signed in with GitHub');
    expect(who.textContent).toContain('joined Lem 2 days ago');
    expect(d.textContent).toContain('Can type');
    expect(d.textContent).toContain('laptop');
    expect(d.textContent).toContain('24 hours from now');
    expect(d.textContent).toContain('anyone who had the link could have accepted it');
  });

  it('an account without a verified email says so plainly', async () => {
    const { grantee_email: _, ...noEmail } = accepted;
    void _;
    const d = await confirmDialog(fakeApi(), noEmail);
    expect(within(d).getByTestId('confirm-identity').textContent).toContain('No verified email');
  });

  it('[secure] confirms exactly what it showed', async () => {
    const api = fakeApi({ confirmShare: vi.fn(async () => ({ ...accepted, state: 'active' as const })) });
    const d = await confirmDialog(api);
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    await waitFor(() =>
      expect(api.confirmShare).toHaveBeenCalledWith(accepted.id, {
        grantee_id: 'u_bob',
        role: 'terminal.typist',
        lifetime: 86400,
      }),
    );
  });

  it('a sign-in needed: the step-up, returning to this confirmation', async () => {
    history.replaceState(null, '', '/settings');
    const api = fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(401, 'reauth_required'))) });
    const d = await confirmDialog(api);
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    const link = await within(d).findByRole('link', { name: "Confirm it's you" });
    expect(link.getAttribute('href')).toBe(
      `/auth/step-up?return_to=${encodeURIComponent(`/settings?confirm=${accepted.id}`)}`,
    );
  });

  it('the share changed meanwhile: says so, and reads it again', async () => {
    const api = fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(409, 'conflict'))) });
    const d = await confirmDialog(api);
    const reads = api.shares.mock.calls.length;
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    expect(await within(d).findByText('This invitation changed. Review it again.')).toBeTruthy();
    expect(api.shares.mock.calls.length).toBeGreaterThan(reads);
  });

  it('engine too old, machine offline, the limit', async () => {
    const outdated = fakeApi({
      confirmShare: vi.fn(async () => Promise.reject(refused(409, 'engine_outdated'))),
    });
    let d = await confirmDialog(outdated);
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    expect(await within(d).findByText(/needs a newer Lem Engine to share terminals/)).toBeTruthy();
    cleanup();
    const offline = fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(503, 'unavailable'))) });
    d = await confirmDialog(offline);
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    expect(await within(d).findByText(/is offline or did not answer/)).toBeTruthy();
    expect((within(d).getByRole('button', { name: 'Try again' }) as HTMLButtonElement).disabled).toBe(false);
    cleanup();
    const full = fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(429, 'limit_reached'))) });
    d = await confirmDialog(full);
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    expect(await within(d).findByText(/as many terminals as you can at once/)).toBeTruthy();
  });

  it('a machine known offline: Give access waits, and says why', async () => {
    const api = fakeApi({
      machines: async () => ({ machines: [machine('m_1', 'laptop', { online: false })] }),
    });
    const d = await confirmDialog(api);
    await waitFor(() =>
      expect((within(d).getByRole('button', { name: 'Give access' }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    expect(d.textContent).toContain('is offline. You can give access when it is back.');
  });

  it('[secure] coming back with ?confirm= opens the confirmation and gives nothing by itself', async () => {
    history.replaceState(null, '', `/?confirm=${accepted.id}`);
    const api = fakeApi({ owned: [accepted] });
    await render(<ShareResume />, api);
    await screen.findByRole('dialog', { name: 'Give access?' });
    expect(api.confirmShare).not.toHaveBeenCalled();
    expect(location.search).toBe('');
  });

  it('Decline ends it', async () => {
    const api = fakeApi();
    const d = await confirmDialog(api);
    fireEvent.click(within(d).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(api.revokeShare).toHaveBeenCalledWith(accepted.id));
  });
});

describe('the invitation page', () => {
  const invite = share({
    owner_name: 'Alice Martin',
    owner_email: 'alice@example.com',
    role: 'terminal.viewer',
  });

  it('shows who shares what, and before the answers what the owner will see', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({ lookupInvitation: vi.fn(async () => invite) });
    await render(<InvitationPage />, api);
    expect(
      await screen.findByRole('heading', { name: 'Alice Martin wants to share a terminal with you' }),
    ).toBeTruthy();
    expect(api.lookupInvitation).toHaveBeenCalledWith({ token: TOKEN });
    const main = document.body;
    expect(main.textContent).toContain('alice@example.com');
    expect(main.textContent).toContain('Signed in with Google');
    expect(main.textContent).toContain('You see the terminal live. You cannot type in it.');
    const note = screen.getByText(/sees your name/);
    const accept = screen.getByRole('button', { name: 'Accept' });
    // The note comes before the buttons, in reading order.
    expect(note.compareDocumentPosition(accept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(main.textContent).toContain('verified email');
  });

  it('Accept: waiting for the owner, and the link is forgotten', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({
      lookupInvitation: vi.fn(async () => invite),
      acceptInvitation: vi.fn(async () => ({ ...invite, state: 'accepted' as const })),
    });
    await render(<InvitationPage />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    expect((await screen.findByText(/Waiting for/)).textContent).toContain(
      "Waiting for Alice Martin to confirm it's you.",
    );
    expect(api.acceptInvitation).toHaveBeenCalledWith({ token: TOKEN });
    expect(sessionStorage.getItem('lem-invitation')).toBeNull();
  });

  it('Decline', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({ lookupInvitation: vi.fn(async () => invite) });
    await render(<InvitationPage />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    expect(await screen.findByText('Declined. Nothing was shared.')).toBeTruthy();
    expect(api.declineInvitation).toHaveBeenCalledWith({ token: TOKEN });
  });

  it('refusals read as the API makes them: one for unknown, used or expired; one for another account', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    let api = fakeApi({ lookupInvitation: vi.fn(async () => Promise.reject(refused(404, 'not_found'))) });
    await render(<InvitationPage />, api);
    expect((await screen.findByRole('alert')).textContent).toContain(
      'This invitation has already been used or has expired. Ask the person who sent it for a new one.',
    );
    cleanup();
    api = fakeApi({
      lookupInvitation: vi.fn(async () => Promise.reject(refused(403, 'invitation_mismatch'))),
    });
    await render(<InvitationPage />, api);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('This invitation is not for this account.');
    expect(alert.textContent).not.toMatch(/@/);
  });

  it('no link: asks for it, and sends nothing', async () => {
    const api = fakeApi();
    await render(<InvitationPage />, api);
    expect((await screen.findByRole('alert')).textContent).toContain('Open the invitation link again.');
    expect(api.lookupInvitation).not.toHaveBeenCalled();
  });

  it('[secure] a hostile owner name is text', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({ lookupInvitation: vi.fn(async () => share({ owner_name: HOSTILE.markup })) });
    await render(<InvitationPage />, api);
    await screen.findByRole('button', { name: 'Accept' });
    noMarkup(document.body);
    expect(document.body.textContent).toContain(HOSTILE.markup);
  });
});

describe('Shared with me', () => {
  const mine = [
    shareN(1, { state: 'invited', owner_name: 'Dave', resource_label: 'deploy', machine_alias: 'server-2' }),
    shareN(2, { state: 'accepted', owner_name: 'Carol' }),
    shareN(3, {
      state: 'active',
      owner_name: 'Alice',
      role: 'terminal.typist',
      not_after: Date.now() + 3 * 86400_000,
    }),
    shareN(4, { state: 'active', owner_name: 'Erin', role: 'terminal.viewer', resource_label: 'notes' }),
    shareN(5, { state: 'revoked', owner_name: 'Frank' }),
  ];

  it('lists invitations, waiting, shared and ended, with the owner named', async () => {
    const api = fakeApi({ mine });
    await render(<SharedPage />, api);
    expect((await screen.findByRole('list', { name: 'Invitations' })).textContent).toContain(
      "deployDave's server-2",
    );
    expect(screen.getByRole('list', { name: 'Waiting for the owner' }).textContent).toContain(
      'Waiting for Carol to confirm',
    );
    expect(screen.getByRole('list', { name: 'Shared with you' }).textContent).toContain("Alice's laptop");
    expect(screen.getByRole('list', { name: 'Ended' }).textContent).toContain('Frank stopped sharing');
  });

  it("Open: a Can type terminal opens in the workspace through the share; Can view says it can't yet", async () => {
    const openShared = vi.fn(async () => 'tab-1');
    const api = fakeApi({ mine });
    await render(<SharedPage />, api, {
      workspace: { openShared, subscribe: () => () => {}, snapshot: { tabs: [] } },
    });
    const active = await screen.findByRole('list', { name: 'Shared with you' });
    fireEvent.click(within(active).getByRole('button', { name: 'Open build' }));
    await waitFor(() =>
      expect(openShared).toHaveBeenCalledWith(mine[2], {
        label: 'build',
        machine: "Alice's laptop",
        owner: 'Alice',
      }),
    );
    expect(location.pathname).toBe('/workspace');
    expect((within(active).getByRole('button', { name: 'Open notes' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(active.textContent).toContain('View-only terminals cannot be opened here yet.');
  });

  it('Leave', async () => {
    const api = fakeApi({ mine });
    await render(<SharedPage />, api);
    const active = await screen.findByRole('list', { name: 'Shared with you' });
    fireEvent.click(within(active).getByRole('button', { name: 'More: build' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Leave' }));
    await waitFor(() => expect(api.leaveShare).toHaveBeenCalledWith(mine[2]?.id));
  });

  it('Review opens an invitation addressed to the user, answered by its ID', async () => {
    const api = fakeApi({
      mine,
      acceptInvitation: vi.fn(async () => ({ ...mine[0], state: 'accepted' }) as ShareItem),
    });
    await render(<SharedPage />, api);
    const inv = await screen.findByRole('list', { name: 'Invitations' });
    fireEvent.click(within(inv).getByRole('button', { name: 'Review' }));
    const d = await screen.findByRole('dialog', { name: 'Dave wants to share a terminal with you' });
    fireEvent.click(within(d).getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(api.acceptInvitation).toHaveBeenCalledWith({ share_id: mine[0]?.id }));
  });

  it('nothing shared yet', async () => {
    await render(<SharedPage />, fakeApi());
    expect(await screen.findByText('Nothing is shared with you yet.')).toBeTruthy();
  });

  it('[secure] hostile owner and terminal names are text', async () => {
    const api = fakeApi({
      mine: [shareN(1, { state: 'active', owner_name: HOSTILE.markup, resource_label: HOSTILE.rtl })],
    });
    await render(<SharedPage />, api);
    await screen.findByRole('list', { name: 'Shared with you' });
    noMarkup(document.body);
    expect(document.body.textContent).not.toContain('\u202E');
  });
});

describe('Report', () => {
  const request: DialogRequest = {
    kind: 'report',
    share: share({ state: 'active', grantee_id: 'u_2', grantee_name: 'Bob' }),
    side: 'owner',
  };

  it('sends the reason and the text', async () => {
    const api = fakeApi();
    await render(<OpenDialog request={request} />, api);
    const d = await screen.findByRole('dialog', { name: 'Report' });
    fireEvent.change(within(d).getByLabelText('Reason'), { target: { value: 'phishing' } });
    fireEvent.change(within(d).getByLabelText('What happened (optional)'), {
      target: { value: 'asked for my password' },
    });
    fireEvent.click(within(d).getByRole('button', { name: 'Send report' }));
    expect(await within(d).findByText(/Report sent/)).toBeTruthy();
    expect(api.report).toHaveBeenCalledWith({
      share_id: SHR,
      reason: 'phishing',
      text: 'asked for my password',
    });
  });

  it('turned away: the contact as an encoded mailto: link', async () => {
    const api = fakeApi({
      report: vi.fn(async () =>
        Promise.reject(refused(429, 'rate_limited', { contact: 'abuse@lem.example' })),
      ),
    });
    await render(<OpenDialog request={request} />, api);
    const d = await screen.findByRole('dialog', { name: 'Report' });
    fireEvent.change(within(d).getByLabelText('Reason'), { target: { value: 'spam' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Send report' }));
    const link = await within(d).findByRole('link', { name: 'abuse@lem.example' });
    expect(link.getAttribute('href')).toBe('mailto:abuse%40lem.example');
  });

  it('[secure] a contact that is no plain address is shown as text, never a link', async () => {
    const api = fakeApi({
      report: vi.fn(async () =>
        Promise.reject(refused(429, 'rate_limited', { contact: 'javascript:alert(1)' })),
      ),
    });
    await render(<OpenDialog request={request} />, api);
    const d = await screen.findByRole('dialog', { name: 'Report' });
    fireEvent.change(within(d).getByLabelText('Reason'), { target: { value: 'spam' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Send report' }));
    expect((await within(d).findByText(/Too many reports/)).textContent).toContain(
      'Write to javascript:alert(1) instead.',
    );
    expect(within(d).queryByRole('link')).toBeNull();
  });
});

describe('presence on a shared tab', () => {
  const guestTab = (role: ShareItem['role']) =>
    ({
      id: 'tab-1',
      seq: 1,
      machineId: 'm_owner',
      machineAlias: "Alice's laptop",
      ref: { kind: 'terminal', id: TRM },
      label: 'build',
      guest: { shareId: SHR, role, ownerName: 'Alice' },
      idle: 'ready',
      item: null,
      since: 0,
      conn: null,
      host: null,
    }) as Tab;

  const presence = (p: PresenceResponse) => vi.fn(async () => p);

  it("a guest's tab: whose, View only, and who is here (the user left out, an unnamed one as Someone)", async () => {
    const api = fakeApi({
      sharedPresence: presence({
        online: true,
        attached_by: [
          { resource: TRM, user_id: 'u_owner', mode: 'control', name: 'Alice' },
          { resource: TRM, user_id: 'u_1', mode: 'view', name: 'Ada' },
          { resource: TRM, user_id: 'unknown', mode: 'view' },
        ],
        others: 2,
      }),
    });
    await render(<SharedLine tab={guestTab('terminal.viewer')} shown />, api);
    const line = await screen.findByTestId('shared-line');
    expect(line.textContent).toContain('Shared by Alice');
    expect(line.textContent).toContain('View only');
    await waitFor(() => expect(line.textContent).toContain('Alice (can type)'));
    expect(line.textContent).toContain('Someone (viewing)');
    expect(line.textContent).toContain('2 other people');
    expect(line.textContent).not.toContain('Ada');
    expect(api.sharedPresence).toHaveBeenCalledWith(SHR);
  });

  it("[secure] the guest's tab offers nothing of the owner's: no rename, details, share or new terminal", async () => {
    const api = fakeApi({ sharedPresence: presence({ online: true, attached_by: [] }) });
    await render(
      <PaneHead
        tab={guestTab('terminal.typist')}
        onFull={() => {}}
        beside={{ label: 'New terminal on x', title: '', disabled: false, run: () => {} }}
      />,
      api,
    );
    await screen.findByTestId('shared-line');
    expect(screen.queryByRole('button', { name: 'New terminal on x' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More: build' })).toBeNull();
    expect(screen.getByText('Can type')).toBeTruthy();
  });

  it("the owner's tab: Shared, and who is connected; an unshared terminal asks nothing", async () => {
    const own = { ...guestTab('terminal.viewer'), guest: undefined, machineId: 'm_1' } as Tab;
    const api = fakeApi({
      owned: [share({ state: 'active' })],
      machinePresence: presence({
        online: true,
        attached_by: [{ resource: TRM, user_id: 'u_2', mode: 'view', name: HOSTILE.markup }],
      }),
    });
    await render(<SharedLine tab={own} shown />, api);
    const line = await screen.findByTestId('shared-line');
    expect(line.textContent).toContain('Shared');
    await waitFor(() => expect(line.textContent).toContain(`${HOSTILE.markup} (viewing)`));
    noMarkup(document.body);
    cleanup();
    const none = fakeApi({ owned: [] });
    await render(<SharedLine tab={own} shown />, none);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByTestId('shared-line')).toBeNull();
    expect(none.machinePresence).not.toHaveBeenCalled();
  });
});

describe('sharing off', () => {
  it('no Share entry, no Sharing section, and one request in all', async () => {
    const api = fakeApi({ shares: vi.fn(async () => Promise.reject(refused(404, 'not_found'))) });
    const { container } = await render(
      <>
        <SharingSection />
        <OpenDialog request={{ kind: 'resource', machineId: 'm_1', ref: BUILD.ref }} />
      </>,
      api,
    );
    const d = await screen.findByRole('dialog', { name: 'build' });
    await within(d).findByText('Terminal session');
    expect(within(d).queryByRole('button', { name: 'Share…' })).toBeNull();
    expect(container.textContent).not.toContain('Sharing');
    expect(api.shares).toHaveBeenCalledTimes(1);
    expect(api.shared).not.toHaveBeenCalled();
  });

  it('sharing on: the terminal dialog offers Share…', async () => {
    await render(<OpenDialog request={{ kind: 'resource', machineId: 'm_1', ref: BUILD.ref }} />, fakeApi());
    const d = await screen.findByRole('dialog', { name: 'build' });
    fireEvent.click(await within(d).findByRole('button', { name: 'Share…' }));
    expect(await screen.findByRole('dialog', { name: 'Share build' })).toBeTruthy();
  });
});
