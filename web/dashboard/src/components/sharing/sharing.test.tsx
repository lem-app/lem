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
import { ExitFull, PaneHead, PaneState } from '@/components/workspace/Panes';
import { TabStrip } from '@/components/workspace/TabStrip';
import { PresenceStore } from '@/lib/presence-store';
import { sharedBadge, SharingStore, waitingBadge } from '@/lib/share-store';
import { ToastStore } from '@/lib/toasts';
import { leavePage, toastName } from '@/lib/sharing';
import { COMPACT_QUERY } from '@/lib/viewport';
import type { Tab } from '@/runtime/workspace';
import { fakeWorkspace, list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';
import { HOSTILE, SHR, share, shareN, TOKEN, TRM } from '@/test-sharing';
import { InvitationPage } from './Invitation';
import { AcceptedNotice, ShareResume, SharingSection, SharingSignals } from './OwnerSharing';
import { PresenceAnnouncer, SharedLine, TabPresence, ViewSize } from './Presence';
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
    | 'dismissShareNotice'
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
    shared: vi.fn<Fn<'shared'>>(async () => ({ shares: mine, invitations_total: 0 })),
    createShare: vi.fn<Fn<'createShare'>>(),
    confirmShare: vi.fn<Fn<'confirmShare'>>(),
    revokeShare: vi.fn<Fn<'revokeShare'>>(async () => {}),
    dismissShareNotice: vi.fn<Fn<'dismissShareNotice'>>(async () => {}),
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

async function render(ui: React.ReactNode, api: ReturnType<typeof fakeApi>, lem = {}, on = true) {
  // On or off, as GET /v1/me says.
  const sharing = new SharingStore(api as unknown as Api, { on });
  await sharing.refresh('owned');
  const presence = new PresenceStore(api as unknown as Api, 'u_1');
  const toasts = new ToastStore();
  const r = renderSignedIn(ui, { api: api as unknown as Partial<Api>, sharing, presence, toasts, lem });
  // The first poll's answer lands inside act.
  await act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });
  return { ...r, sharing, presence, toasts };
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
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    const view = within(d).getByRole('radio', { name: /Can view/ });
    const type = within(d).getByRole('radio', { name: /Can type/ });
    expect((view as HTMLInputElement).checked).toBe(true);
    expect(d.textContent).toContain(
      "Sees everything in this terminal, including earlier output. Can't type.",
    );
    expect(d.textContent).toContain(
      'Can run any command as you on laptop, read and change your files, and open your other terminals there.',
    );
    const life = within(d).getByLabelText('Access ends after') as HTMLSelectElement;
    expect(life.selectedOptions[0]?.textContent).toBe('7 days');
    expect(d.textContent).toContain('If no one accepts, the invitation expires after 7 days.');
    // By email (the default): access starts at acceptance, and the sign-in
    // comes before the invitation is sent (ADR-0010 §18).
    expect(d.textContent).toContain('Starts when they accept.');
    expect(d.textContent).toContain("You'll confirm it's you before it's sent.");
    expect(d.textContent).not.toContain("You'll confirm it's you again");
    fireEvent.click(type);
    expect(life.selectedOptions[0]?.textContent).toBe('24 hours');
    expect([...life.options].map((o) => o.textContent).at(-1)).toBe('30 days');
    // By link: access starts at the owner's confirm, signed in again.
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    expect(d.textContent).toContain('Starts when you give access.');
    expect(d.textContent).toContain("You'll confirm it's you again when you give access.");
    // Nothing made yet: the dialog is closed, not done.
    // The X and the footer's Close.
    expect(within(d).getAllByRole('button', { name: 'Close' })).toHaveLength(2);
    expect(within(d).queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('[secure] invite by email is the default, and an empty address invites no one (no link by omission)', async () => {
    const api = fakeApi();
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    expect((within(d).getByRole('radio', { name: 'Invite by email' }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(d.textContent).toContain(
      'They must sign in to Lem with this address. They get access as soon as they accept.',
    );
    const invite = within(d).getByRole('button', { name: 'Invite' }) as HTMLButtonElement;
    expect(invite.disabled).toBe(true);
    fireEvent.submit(invite.closest('form') as HTMLFormElement);
    expect(api.createShare).not.toHaveBeenCalled();
    expect(within(d).queryByRole('button', { name: 'Create link' })).toBeNull();
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    expect(within(d).getByTestId('link-hint').textContent).toBe(
      'Anyone who opens the link can accept it. You check who it was before they get access.',
    );
    expect(within(d).queryByLabelText('Email')).toBeNull();
    expect((within(d).getByRole('button', { name: 'Create link' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('a link invitation: made, its link shown once with the token in the fragment, to copy first', async () => {
    const created = share();
    const api = fakeApi({ createShare: vi.fn(async () => ({ share: created, token: TOKEN })) });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
    const ready = await screen.findByRole('dialog', { name: 'Send this invitation link' });
    expect(api.createShare).toHaveBeenCalledWith({
      machine_id: 'm_1',
      resource: TRM,
      role: 'terminal.viewer',
      lifetime: 7 * 86400,
    });
    expect((within(ready).getByLabelText('Invitation link') as HTMLInputElement).value).toBe(
      `https://app.lem.test/i#${TOKEN}`,
    );
    expect(ready.textContent).toContain(
      "Lem doesn't send it for you, and you can't see this link again after you close this. It works once, until",
    );
    expect(ready.textContent).toContain(
      "When they accept, you'll see it on Home. You check it's them, then give access.",
    );
    // Copy link is the main button; Done is not.
    expect(within(ready).getByRole('button', { name: 'Copy link' }).className).toContain('bg-primary');
    expect(within(ready).getByRole('button', { name: 'Done' }).className).not.toContain('bg-primary');
    // The step's heading has the focus (the button that had it is gone).
    expect(document.activeElement?.textContent).toBe('Send this invitation link');
  });

  it('Copy link is announced; Share… is offered only where the browser has a share sheet, with the link alone', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const api = fakeApi({ createShare: vi.fn(async () => ({ share: share(), token: TOKEN })) });
    await render(<OpenDialog request={shareDialog()} />, api);
    let d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
    d = await screen.findByRole('dialog', { name: 'Send this invitation link' });
    expect(within(d).queryByRole('button', { name: 'Share…' })).toBeNull();
    fireEvent.click(within(d).getByRole('button', { name: 'Copy link' }));
    await waitFor(() =>
      expect(
        within(d)
          .getAllByRole('status')
          .some((e) => e.textContent === 'Copied'),
      ).toBe(true),
    );
    expect(writeText).toHaveBeenCalledWith(`https://app.lem.test/i#${TOKEN}`);
    cleanup();

    const shareSheet = vi.fn(async () => {});
    Object.defineProperty(navigator, 'share', { value: shareSheet, configurable: true });
    try {
      await render(<OpenDialog request={shareDialog()} />, api);
      d = await screen.findByRole('dialog', { name: 'Share "build"' });
      fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
      fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
      d = await screen.findByRole('dialog', { name: 'Send this invitation link' });
      fireEvent.click(within(d).getByRole('button', { name: 'Share…' }));
      expect(shareSheet).toHaveBeenCalledWith({ url: `https://app.lem.test/i#${TOKEN}` });
    } finally {
      Reflect.deleteProperty(navigator, 'share');
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('an email invitation: sent to whom, and Invite someone else starts with an empty address', async () => {
    const api = fakeApi({
      createShare: vi.fn(async () => ({ share: share({ email: 'bob@example.com' }), token: TOKEN })),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.change(within(d).getByLabelText('Email'), { target: { value: 'bob@example.com' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Invite' }));
    const ready = await screen.findByRole('dialog', { name: 'Send this link to bob@example.com' });
    expect(api.createShare).toHaveBeenCalledWith(expect.objectContaining({ email: 'bob@example.com' }));
    fireEvent.click(within(ready).getByRole('button', { name: 'Invite someone else' }));
    const again = await screen.findByRole('dialog', { name: 'Share "build"' });
    expect((within(again).getByLabelText('Email') as HTMLInputElement).value).toBe('');
  });

  it('refuses an address that is not one, before asking', async () => {
    const api = fakeApi();
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.change(within(d).getByLabelText('Email'), { target: { value: 'not an address' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Invite' }));
    expect(within(d).getByLabelText('Email').getAttribute('aria-invalid')).toBe('true');
    expect(api.createShare).not.toHaveBeenCalled();
  });

  it('a click beside the dialog keeps what was typed, and the warning', async () => {
    const { lem } = await render(<OpenDialog request={shareDialog()} />, fakeApi());
    void lem;
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    const backdrop = () => {
      fireEvent.pointerDown(d);
      fireEvent.click(d);
    };
    fireEvent.change(within(d).getByLabelText('Email'), { target: { value: 'bob@example.com' } });
    backdrop();
    expect(screen.queryByRole('dialog', { name: 'Share "build"' })).toBeTruthy();
    fireEvent.click(within(d).getByRole('radio', { name: /Can type/ }));
    fireEvent.click(within(d).getByRole('button', { name: 'Invite' }));
    backdrop();
    expect(screen.getByRole('dialog', { name: 'Share "build"' }).textContent).toContain(
      'Let bob@example.com type',
    );
  });

  it('Can type: the warning first; a sign-in is asked for, the form kept in this tab, never in the URL', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    const api = fakeApi({ createShare: vi.fn(async () => Promise.reject(refused(401, 'reauth_required'))) });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.change(within(d).getByLabelText('Email'), { target: { value: 'bob@example.com' } });
    fireEvent.click(within(d).getByRole('radio', { name: /Can type/ }));
    fireEvent.click(within(d).getByRole('button', { name: 'Invite' }));
    expect(api.createShare).not.toHaveBeenCalled();
    expect(d.textContent).toContain('Never share it because someone contacted you offering help or support.');
    expect(d.textContent).toContain('Let bob@example.com type in build?');
    // A screen reader is read more than the title.
    const group = within(d).getByRole('group', { name: /Let bob@example.com type in build/ });
    expect(group.getAttribute('aria-describedby')?.split(' ')).toHaveLength(3);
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
      createShare: vi.fn(async () => ({
        share: share({ role: 'terminal.typist', email: 'bob@example.com' }),
        token: TOKEN,
      })),
    });
    await render(<ShareResume />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    expect(location.search).toBe('');
    expect(d.textContent).toContain('You signed in again.');
    // By email there is no later confirm: this warning is the last word
    // before access (ADR-0010 §18).
    expect(d.textContent).toContain("They'll be able to run any command as you on laptop");
    expect(d.textContent).toContain('They get access as soon as they accept, and it ends 8 hours later.');
    fireEvent.click(within(d).getByRole('button', { name: 'Create invitation' }));
    await screen.findByRole('dialog', { name: 'Send this link to bob@example.com' });
    expect(api.createShare).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'terminal.typist', lifetime: 8 * 3600, email: 'bob@example.com' }),
    );
    expect(sessionStorage.getItem('lem-share-draft')).toBeNull();
  });

  it('Can view by email: the sign-in it asks for comes back to the form, filled in, not to the typing warning', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    const refusing = fakeApi({
      createShare: vi.fn(async () => Promise.reject(refused(401, 'reauth_required'))),
    });
    await render(<OpenDialog request={shareDialog()} />, refusing);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.change(within(d).getByLabelText('Email'), { target: { value: 'bob@example.com' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Invite' }));
    await waitFor(() => expect(to).toHaveBeenCalled());
    expect(JSON.parse(sessionStorage.getItem('lem-share-draft') ?? '{}')).toMatchObject({
      email: 'bob@example.com',
      role: 'terminal.viewer',
    });
    to.mockRestore();
    cleanup();
    history.replaceState(null, '', '/workspace?share=resume');
    const api = fakeApi({
      createShare: vi.fn(async () => ({ share: share({ email: 'bob@example.com' }), token: TOKEN })),
    });
    await render(<ShareResume />, api);
    const again = await screen.findByRole('dialog', { name: 'Share "build"' });
    expect(again.textContent).not.toContain('type in build');
    expect(within(again).getByTestId('share-resumed').textContent).toBe(
      'You signed in again. Invite them to go on.',
    );
    expect((within(again).getByLabelText('Email') as HTMLInputElement).value).toBe('bob@example.com');
    fireEvent.click(within(again).getByRole('button', { name: 'Invite' }));
    const ready = await screen.findByRole('dialog', { name: 'Send this link to bob@example.com' });
    expect(within(ready).getByTestId('created-next').textContent).toContain(
      'They get access as soon as they accept',
    );
    expect(api.createShare).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'terminal.viewer', email: 'bob@example.com' }),
    );
  });

  it('limit reached: which limit, a way to every invitation, and no second try at once', async () => {
    const owned = Array.from({ length: 20 }, (_, i) => shareN(i, { state: 'invited', resource: `trm_${i}` }));
    const api = fakeApi({
      owned,
      createShare: vi.fn(async () => Promise.reject(refused(429, 'limit_reached'))),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
    expect(
      await within(d).findByText(/You have 20 open invitations, the most at once\. Cancel one/),
    ).toBeTruthy();
    expect((within(d).getByRole('button', { name: 'Create link' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(d).getByRole('button', { name: 'See all invitations' }));
    expect(location.pathname).toBe('/settings');
    expect(location.search).toBe('?section=sharing');
  });

  it('an engine too old to share is said before anything is made, with its update to copy', async () => {
    const api = fakeApi({
      machines: async () => ({ machines: [machine('m_1', 'laptop', { engine_version: 'v0.1.6' })] }),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    const note = await within(d).findByTestId('engine-outdated');
    expect(note.textContent).toContain(
      "laptop runs an older Lem Engine that can't share terminals. Update it on laptop, then share it:",
    );
    expect(note.textContent).toContain('lem update');
    // No form that could not be sent.
    expect(within(d).queryByRole('textbox', { name: 'Email' })).toBeNull();
    expect(within(d).queryByRole('button', { name: 'Invite' })).toBeNull();
  });

  it('with people already: they come first, and the form waits behind Add people', async () => {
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
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    const people = within(d).getByRole('list', { name: 'People and invitations' });
    expect(people.textContent).toContain('Ada(you)');
    expect(people.textContent).toContain('dave@example.net');
    expect(people.textContent).toContain('Invited');
    expect(people.textContent).toContain('Waiting for you to give access');
    expect(people.textContent).toContain('6 days left');
    expect(people.textContent).not.toContain('Not here');
    expect(within(d).queryByLabelText('Email')).toBeNull();
    const ended = within(d).getByRole('list', { name: 'Ended recently' });
    expect(ended.textContent).toContain('Unused link');
    expect(ended.textContent).toContain('Share again');
    fireEvent.click(within(d).getByRole('button', { name: 'Add people' }));
    const email = within(d).getByLabelText('Email');
    expect(document.activeElement).toBe(email);
    // The people stay above the form.
    expect(people.compareDocumentPosition(email) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Stop sharing with Carol.
    fireEvent.click(within(people).getByRole('button', { name: 'More: Carol' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop sharing' }));
    await waitFor(() => expect(api.revokeShare).toHaveBeenCalledWith(shareN(3).id));
  });

  it('New link: the lost one is cancelled, one with the same terms made, and shown', async () => {
    const lost = shareN(1, { state: 'invited', email: 'dave@example.net', lifetime: 30 * 86400 });
    const api = fakeApi({
      owned: [lost],
      createShare: vi.fn(async () => ({ share: shareN(9, { email: 'dave@example.net' }), token: TOKEN })),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.click(within(d).getByRole('button', { name: 'More: dave@example.net' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'New link (the old one stops working)' }));
    await screen.findByRole('dialog', { name: 'Send this link to dave@example.net' });
    expect(api.revokeShare).toHaveBeenCalledWith(lost.id);
    expect(api.createShare).toHaveBeenCalledWith({
      machine_id: 'm_1',
      resource: TRM,
      role: 'terminal.viewer',
      lifetime: 30 * 86400,
      email: 'dave@example.net',
    });
    expect(api.revokeShare.mock.invocationCallOrder[0]).toBeLessThan(
      api.createShare.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('New link that cannot be made after the cancel: said plainly, the form filled with the same terms', async () => {
    const lost = shareN(1, { state: 'invited', email: 'dave@example.net', lifetime: 30 * 86400 });
    const api = fakeApi({
      owned: [lost],
      createShare: vi.fn(async () => Promise.reject(refused(503, 'unavailable'))),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.click(within(d).getByRole('button', { name: 'More: dave@example.net' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'New link (the old one stops working)' }));
    expect(
      await within(d).findByText(/The old link was cancelled, but a new one couldn't be made\./),
    ).toBeTruthy();
    expect((within(d).getByLabelText('Email') as HTMLInputElement).value).toBe('dave@example.net');
    expect((within(d).getByLabelText('Access ends after') as HTMLSelectElement).value).toBe(
      String(30 * 86400),
    );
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
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    noMarkup(container.ownerDocument.body);
    expect(d.textContent).toContain(HOSTILE.markup);
    expect(d.textContent).not.toContain('‮');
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
    grantee_since: Date.now() - 20 * 86400_000,
    role: 'terminal.typist',
    lifetime: 86400,
  });

  async function confirmDialog(
    api: ReturnType<typeof fakeApi>,
    s: ShareItem = accepted,
    over: Partial<DialogRequest & { kind: 'share' }> = {},
  ) {
    api.shares.mockImplementation(async () => ({ shares: [s] }));
    const r = await render(<OpenDialog request={shareDialog({ confirm: s.id, ...over })} />, api);
    const d = await screen.findByRole('dialog', { name: 'Give access?' });
    return Object.assign(d, { r });
  }

  it('shows who first: name, verified email, provider, account age; then what, where, until when', async () => {
    const d = await confirmDialog(fakeApi());
    const who = within(d).getByTestId('confirm-identity');
    expect(who.textContent).toContain('Bob Smith');
    expect(who.textContent).toContain('bob@example.com');
    expect(who.textContent).toContain('Signed in with GitHub');
    expect(who.textContent).toContain('joined Lem 20 days ago');
    expect(d.textContent).toContain('Can type');
    expect(d.textContent).toContain('laptop');
    expect(d.textContent).toMatch(/Until.+\(24 hours\)/);
    expect(d.textContent).toContain(
      'Anyone with the link could have accepted it. Give access only if this is the person you sent it to.',
    );
    expect(within(d).getByTestId('confirm-typist-line').textContent).toBe(
      'Bob Smith will be able to run any command as you on laptop, read and change your files, and open your other terminals there.',
    );
    // An ordinary acceptance: no warning, Give access is the main button.
    expect(within(d).queryByTestId('confirm-risk')).toBeNull();
    expect(within(d).getByRole('button', { name: 'Give access' }).className).toContain('bg-primary');
  });

  it('[secure] Give access is never the autofocus target: the heading is', async () => {
    const d = await confirmDialog(fakeApi());
    expect(document.activeElement).toBe(within(d).getByRole('heading', { name: 'Give access?' }));
    expect(within(d).getByRole('button', { name: 'Give access' }).hasAttribute('data-autofocus')).toBe(false);
  });

  it('an email invitation says the account signed in with the address invited', async () => {
    const d = await confirmDialog(fakeApi(), { ...accepted, email: 'bob@example.com' });
    expect(d.textContent).toContain('This account signed in with bob@example.com, the address you invited.');
    expect(within(d).getByTestId('confirm-identity').textContent).toContain('Invited: bob@example.com');
  });

  it('[secure] Can type to an account with no verified email, or a new one: warned, and Decline is the main button', async () => {
    const { grantee_email: _, ...noEmail } = accepted;
    void _;
    let d = await confirmDialog(fakeApi(), { ...noEmail, grantee_since: Date.now() - 3600_000 });
    expect(within(d).getByTestId('confirm-identity').textContent).toContain('No verified email');
    const risk = within(d).getByTestId('confirm-risk');
    expect(risk.textContent).toContain("Lem can't tell you who this is.");
    expect(risk.textContent).toContain('This account has no verified email and was created today.');
    expect(risk.textContent).toContain(
      'Give access only if you sent the link to this person yourself. Never give access because someone contacted you offering help or support.',
    );
    expect(within(d).getByRole('button', { name: 'Decline' }).className).toContain('bg-primary');
    expect(within(d).getByRole('button', { name: 'Give access' }).className).not.toContain('bg-primary');
    // On a phone's stacked buttons, Decline is on top.
    expect(within(d).getByRole('button', { name: 'Decline' }).className).toContain('max-sm:order-last');
    cleanup();
    d = await confirmDialog(fakeApi(), { ...accepted, grantee_since: Date.now() - 3 * 86400_000 });
    expect(within(d).getByTestId('confirm-risk').textContent).toContain(
      'This account was created 3 days ago.',
    );
    cleanup();
    // Can view: no warning.
    d = await confirmDialog(fakeApi(), { ...noEmail, role: 'terminal.viewer', lifetime: 7 * 86400 });
    expect(within(d).queryByTestId('confirm-risk')).toBeNull();
  });

  it('[secure] confirms exactly what it showed, once at a time', async () => {
    let finish: (s: ShareItem) => void = () => {};
    const api = fakeApi({
      confirmShare: vi.fn(
        () =>
          new Promise<ShareItem>((res) => {
            finish = res;
          }),
      ),
    });
    const d = await confirmDialog(api);
    const give = within(d).getByTestId('give-access') as HTMLButtonElement;
    fireEvent.click(give);
    expect(give.disabled).toBe(true);
    fireEvent.click(give);
    expect(api.confirmShare).toHaveBeenCalledTimes(1);
    expect(api.confirmShare).toHaveBeenCalledWith(accepted.id, {
      grantee_id: 'u_bob',
      role: 'terminal.typist',
      lifetime: 86400,
    });
    await act(async () => finish({ ...accepted, state: 'active', not_after: Date.now() + 86400_000 }));
    const done = await screen.findByRole('dialog', { name: 'Access given' });
    expect(within(done).getByTestId('access-given').textContent).toMatch(
      /^Bob Smith can now type in build until .+\. They'll find it under Shared with me\.$/,
    );
    expect(within(done).getByTestId('access-given').getAttribute('role')).toBe('status');
    expect(document.activeElement?.textContent).toBe('Access given');
  });

  it('a sign-in needed: straight to the step-up, returning to this confirmation; said before the click', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    history.replaceState(null, '', '/settings');
    const api = fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(401, 'reauth_required'))) });
    const d = await confirmDialog(api);
    expect(d.textContent).toContain("You'll sign in again first.");
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    await waitFor(() =>
      expect(to).toHaveBeenCalledWith(
        `/auth/step-up?return_to=${encodeURIComponent(`/settings?confirm=${accepted.id}`)}`,
      ),
    );
    to.mockRestore();
    cleanup();
    // Back from it: not said again.
    const again = await confirmDialog(fakeApi(), accepted, { signedIn: true });
    expect(again.textContent).not.toContain("You'll sign in again first.");
  });

  it('the buttons share one row; the sign-in line sits above it, never under Give access', async () => {
    const d = await confirmDialog(fakeApi());
    const give = within(d).getByTestId('give-access');
    const row = give.parentElement;
    expect(row).not.toBeNull();
    // Back, Decline and Give access are siblings in the footer row.
    expect(within(d).getByRole('button', { name: 'Back' }).parentElement).toBe(row);
    expect(within(d).getByRole('button', { name: 'Decline' }).parentElement).toBe(row);
    expect(row?.className).toContain('sm:flex-row');
    // The line is outside the row, before it, and still describes the button.
    const hint = within(d).getByTestId('signin-hint');
    expect(hint.textContent).toBe("You'll sign in again first.");
    expect(row?.contains(hint)).toBe(false);
    expect(hint.compareDocumentPosition(row as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(give.getAttribute('aria-describedby')).toBe(hint.id);
  });

  it('the share changed meanwhile: read again and shown as it is now', async () => {
    const api = fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(409, 'conflict'))) });
    const d = await confirmDialog(api);
    const reads = api.shares.mock.calls.length;
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    expect(await within(d).findByText(/This invitation changed while you were looking/)).toBeTruthy();
    expect(api.shares.mock.calls.length).toBeGreaterThan(reads);
  });

  it('gone meanwhile (cancelled, declined, expired): says nothing was shared, and only Close', async () => {
    const api = fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(409, 'conflict'))) });
    const d = await confirmDialog(api);
    api.shares.mockImplementation(async () => ({ shares: [{ ...accepted, state: 'expired' as const }] }));
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    expect(
      await screen.findByText('This invitation was cancelled, declined or has expired. Nothing was shared.'),
    ).toBeTruthy();
    const dialog = screen.getByRole('dialog', { name: 'Give access?' });
    expect(within(dialog).queryByRole('button', { name: 'Give access' })).toBeNull();
    expect(within(dialog).getAllByRole('button', { name: 'Close' })).toHaveLength(2);
  });

  it('engine too old: the update to copy, and Give access off; offline: Try again; the limit: Sharing settings', async () => {
    const outdated = fakeApi({
      machines: async () => ({ machines: [machine('m_1', 'laptop', { engine_version: 'v0.1.6' })] }),
      confirmShare: vi.fn(async () => Promise.reject(refused(409, 'engine_outdated'))),
    });
    let d = await confirmDialog(outdated);
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    const note = await within(d).findByTestId('engine-outdated');
    expect(note.textContent).toContain(
      "laptop runs an older Lem Engine that can't share terminals. Update it on laptop, then give access:",
    );
    expect(within(note).getByText('lem update')).toBeTruthy();
    expect((within(d).getByRole('button', { name: 'Give access' }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    const offline = fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(503, 'unavailable'))) });
    d = await confirmDialog(offline);
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    // Safe to retry with the same body (sharing-api.md §3).
    expect(await within(d).findByText("Couldn't finish. Try again.")).toBeTruthy();
    expect((within(d).getByRole('button', { name: 'Try again' }) as HTMLButtonElement).disabled).toBe(false);
    cleanup();
    const full = fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(429, 'limit_reached'))) });
    d = await confirmDialog(full);
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    expect(await within(d).findByText(/as many terminals as you can at once/)).toBeTruthy();
    expect((within(d).getByRole('button', { name: 'Give access' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(d).getByRole('button', { name: 'Open Sharing settings' }));
    expect(location.search).toBe('?section=sharing');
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

  it('the buttons are the footer: Back, Decline, then Give access', async () => {
    const d = await confirmDialog(fakeApi());
    const names = within(d)
      .getAllByRole('button')
      .map((b) => b.textContent?.trim())
      .filter((t) => t === 'Back' || t === 'Decline' || t === 'Give access');
    expect(names).toEqual(['Back', 'Decline', 'Give access']);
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

  it('shows who shares what, and before the answers what the owner and others will see', async () => {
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
    expect(main.textContent).toContain(
      "You see everything in this terminal, including earlier output. You can't type in it.",
    );
    expect(main.textContent).toContain('7 days, starting when Alice Martin gives access');
    expect(main.textContent).toContain('Accept by');
    const note = screen.getByText(/sees your name and verified email/);
    const accept = screen.getByRole('button', { name: 'Accept' });
    // The note comes before the buttons, in reading order.
    expect(note.compareDocumentPosition(accept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(main.textContent).toContain('anyone else on this terminal see your name');
    expect(main.textContent).toContain('If you decline, Alice Martin sees that you declined, and your name.');
  });

  it('Can type says whose commands they run as, and that a sign-in comes first', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({
      lookupInvitation: vi.fn(async () => ({ ...invite, role: 'terminal.typist' as const })),
    });
    await render(<InvitationPage />, api);
    await screen.findByRole('button', { name: 'Accept' });
    expect(document.body.textContent).toContain(
      "You can type in this terminal. Commands you run act as Alice Martin on laptop. You'll sign in again before you type.",
    );
  });

  it("an invitation to the user's email: access as soon as they accept, and after Accept, access now", async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const addressed = { ...invite, addressed: true };
    const api = fakeApi({
      lookupInvitation: vi.fn(async () => addressed),
      acceptInvitation: vi.fn(async () => ({
        ...addressed,
        state: 'active' as const,
        not_after: Date.now() + 7 * 24 * 3600 * 1000,
      })),
    });
    await render(<InvitationPage />, api, {
      session: { user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada', email: 'ada@lem.test' } },
    });
    await screen.findByRole('button', { name: 'Accept' });
    expect(document.body.textContent).toContain('7 days, starting when you accept');
    // What is true: the address it is for. Lem sends no email.
    expect(document.body.textContent).toContain(
      'This invitation is for ada@lem.test. If you accept, you get access straight away',
    );
    expect(document.body.textContent).not.toContain('sent to your');
    expect(document.body.textContent).not.toContain("checks it's you");
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(await screen.findByRole('heading', { name: 'You accepted. You have access now.' })).toBeTruthy();
    expect(screen.getByTestId('accepted-access').textContent).toMatch(
      /^build opens from Shared with me, until /,
    );
  });

  it("an invitation to the user's email that could not be given at once: the owner confirms", async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const addressed = { ...invite, addressed: true };
    const api = fakeApi({
      lookupInvitation: vi.fn(async () => addressed),
      acceptInvitation: vi.fn(async () => ({ ...addressed, state: 'accepted' as const })),
    });
    await render(<InvitationPage />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(
      await screen.findByRole('heading', { name: "You accepted. Alice Martin needs to confirm it's you." }),
    ).toBeTruthy();
  });

  it('Accept: what happens next, and the link is forgotten', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({
      lookupInvitation: vi.fn(async () => invite),
      acceptInvitation: vi.fn(async () => ({ ...invite, state: 'accepted' as const })),
    });
    await render(<InvitationPage />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(
      await screen.findByRole('heading', { name: "You accepted. Alice Martin needs to confirm it's you." }),
    ).toBeTruthy();
    expect(document.body.textContent).toContain(
      "Lem doesn't email Alice Martin. Let them know you've accepted. Once they give access, build opens from Shared with me.",
    );
    expect(api.acceptInvitation).toHaveBeenCalledWith({ token: TOKEN });
    expect(sessionStorage.getItem('lem-invitation')).toBeNull();
  });

  it('Decline', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({ lookupInvitation: vi.fn(async () => invite) });
    await render(<InvitationPage />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    expect(await screen.findByRole('heading', { name: 'Invitation declined' })).toBeTruthy();
    expect(screen.getByText('Nothing was shared.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Go to Home' })).toBeTruthy();
    expect(api.declineInvitation).toHaveBeenCalledWith({ token: TOKEN });
  });

  it('Report and decline: the report first, then the decline, by the link', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({ lookupInvitation: vi.fn(async () => invite) });
    await render(<InvitationPage />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'Report and decline' }));
    const d = await screen.findByRole('dialog', { name: 'Report' });
    const also = within(d).getByRole('checkbox', {
      name: 'Also decline this invitation',
    }) as HTMLInputElement;
    expect(also.checked).toBe(true);
    fireEvent.change(within(d).getByLabelText('Reason'), { target: { value: 'phishing' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Send report' }));
    expect(await screen.findByRole('heading', { name: 'Invitation declined' })).toBeTruthy();
    expect(api.declineInvitation).toHaveBeenCalledWith({ token: TOKEN });
    expect(api.report.mock.invocationCallOrder[0]).toBeLessThan(
      api.declineInvitation.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('used or expired: where it is if it was accepted, and the way there', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({ lookupInvitation: vi.fn(async () => Promise.reject(refused(404, 'not_found'))) });
    await render(<InvitationPage />, api);
    expect((await screen.findByRole('alert')).textContent).toBe(
      "This invitation was already used or has expired. If you accepted it, it's under Shared with me. Otherwise, ask the person who sent it for a new one.",
    );
    fireEvent.click(screen.getByRole('button', { name: 'Go to Shared with me' }));
    expect(location.pathname).toBe('/shared');
    expect(screen.getByRole('button', { name: 'Go to Home' })).toBeTruthy();
  });

  it('another account: says which one is signed in, and signs out to the invitation, its link kept', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const signOutTo = vi.fn();
    const api = fakeApi({
      lookupInvitation: vi.fn(async () => Promise.reject(refused(403, 'invitation_mismatch'))),
    });
    await render(<InvitationPage />, api, {
      signOutTo,
      session: { user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada', email: 'ada@lem.test' } },
      cfg: {
        installCommand: null,
        cpOrigin: 'https://app.lem.test',
        providers: [{ slug: 'google', name: 'Google' }],
      },
    });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(
      "You're signed in as ada@lem.test (Google). This invitation is for a different email address.",
    );
    expect(document.body.textContent).toContain(
      'Sign in with the account for the address it was sent to. Your sign-in provider must confirm that address.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with another account' }));
    expect(signOutTo).toHaveBeenCalledWith('/i');
    expect(sessionStorage.getItem('lem-invitation')).toBe(TOKEN);
    expect(screen.getByRole('button', { name: 'Go to Home' })).toBeTruthy();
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
      'Waiting for Carol to give you access · until',
    );
    expect(screen.getByRole('list', { name: 'Shared with you' }).textContent).toContain("Alice's laptop");
    expect(screen.getByRole('list', { name: 'Ended' }).textContent).toContain('Frank stopped sharing');
  });

  it('Open: Can type and Can view terminals both open in the workspace through the share', async () => {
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
    const notes = within(active).getByRole('button', { name: 'Open notes' }) as HTMLButtonElement;
    expect(notes.disabled).toBe(false);
    expect(active.textContent).not.toContain('cannot be opened here yet');
    fireEvent.click(notes);
    await waitFor(() => expect(openShared).toHaveBeenCalledWith(mine[3], expect.anything()));
  });

  it('Leave an active share; Withdraw one still waiting for the owner', async () => {
    const api = fakeApi({ mine });
    await render(<SharedPage />, api);
    const active = await screen.findByRole('list', { name: 'Shared with you' });
    fireEvent.click(within(active).getByRole('button', { name: 'More: build' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Leave' }));
    await waitFor(() => expect(api.leaveShare).toHaveBeenCalledWith(mine[2]?.id));
    const waiting = screen.getByRole('list', { name: 'Waiting for the owner' });
    fireEvent.click(within(waiting).getByRole('button', { name: 'More: build' }));
    expect(screen.queryByRole('menuitem', { name: 'Leave' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Withdraw' }));
    await waitFor(() => expect(api.leaveShare).toHaveBeenCalledWith(mine[1]?.id));
  });

  it('Review opens an invitation addressed to the user, answered by its ID; after it, what next and Done', async () => {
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
    const done = await screen.findByRole('dialog', { name: "You accepted. Dave needs to confirm it's you." });
    expect(done.textContent).toContain("Lem doesn't email Dave.");
    expect(within(done).getByRole('button', { name: 'Done' })).toBeTruthy();
  });

  it('nothing shared yet: and how an invitation link is opened', async () => {
    await render(<SharedPage />, fakeApi());
    expect(await screen.findByText('Nothing is shared with you yet.')).toBeTruthy();
    expect(screen.getByText('Got an invitation link? Open it while signed in.')).toBeTruthy();
  });

  it('looking at the page counts as seeing what was given (the nav count goes)', async () => {
    const given = shareN(3, {
      state: 'active',
      owner_name: 'Alice',
      role: 'terminal.typist',
      lifetime: 86400,
      not_after: Date.now() + 86400_000 - 60_000,
    });
    const api = fakeApi({ mine: [given] });
    const sharing = new SharingStore(api as unknown as Api, { on: true });
    await sharing.refresh('shared');
    expect(sharedBadge(sharing.getSnapshot())).toBe(1);
    const { sharing: store } = await render(<SharedPage />, api);
    await screen.findByRole('list', { name: 'Shared with you' });
    expect(sharedBadge(store.getSnapshot())).toBe(0);
  });

  it('[secure] hostile owner and terminal names are text', async () => {
    const api = fakeApi({
      mine: [shareN(1, { state: 'active', owner_name: HOSTILE.markup, resource_label: HOSTILE.rtl })],
    });
    await render(<SharedPage />, api);
    await screen.findByRole('list', { name: 'Shared with you' });
    noMarkup(document.body);
    expect(document.body.textContent).not.toContain('‮');
  });
});

describe('Report', () => {
  const active = share({ state: 'active', grantee_id: 'u_2', grantee_name: 'Bob' });
  const request: DialogRequest = { kind: 'report', share: active, side: 'owner' };

  async function send(d: HTMLElement, reason = 'phishing') {
    fireEvent.change(within(d).getByLabelText('Reason'), { target: { value: reason } });
    fireEvent.click(within(d).getByRole('button', { name: 'Send report' }));
  }

  it('sends the reason and the text, then stops sharing (checked by default); Done after', async () => {
    const api = fakeApi();
    await render(<OpenDialog request={request} />, api);
    const d = await screen.findByRole('dialog', { name: 'Report' });
    expect(
      (within(d).getByRole('checkbox', { name: 'Also stop sharing with Bob' }) as HTMLInputElement).checked,
    ).toBe(true);
    // Reporting is not destructive: not red.
    expect(within(d).getByRole('button', { name: 'Send report' }).className).not.toContain('bg-red');
    fireEvent.change(within(d).getByLabelText('What happened (optional)'), {
      target: { value: 'asked for my password' },
    });
    await send(d);
    expect(await within(d).findByText('Report sent.')).toBeTruthy();
    expect(within(d).getByText('You stopped sharing with Bob.')).toBeTruthy();
    expect(api.report).toHaveBeenCalledWith({
      share_id: SHR,
      reason: 'phishing',
      text: 'asked for my password',
    });
    expect(api.revokeShare).toHaveBeenCalledWith(SHR);
    expect(api.report.mock.invocationCallOrder[0]).toBeLessThan(
      api.revokeShare.mock.invocationCallOrder[0] ?? 0,
    );
    expect(within(d).getByRole('button', { name: 'Done' })).toBeTruthy();
  });

  it('unchecked: the report only', async () => {
    const api = fakeApi();
    await render(<OpenDialog request={request} />, api);
    const d = await screen.findByRole('dialog', { name: 'Report' });
    fireEvent.click(within(d).getByRole('checkbox', { name: 'Also stop sharing with Bob' }));
    await send(d);
    expect(await within(d).findByText('Report sent.')).toBeTruthy();
    expect(api.revokeShare).not.toHaveBeenCalled();
  });

  it('[secure] a report that fails does not keep the share going: both outcomes said', async () => {
    const api = fakeApi({ report: vi.fn(async () => Promise.reject(refused(503, 'unavailable'))) });
    await render(<OpenDialog request={request} />, api);
    const d = await screen.findByRole('dialog', { name: 'Report' });
    await send(d);
    expect(await within(d).findByText('You stopped sharing with Bob.')).toBeTruthy();
    expect(d.textContent).toContain('Your report was not sent.');
    expect(api.revokeShare).toHaveBeenCalledWith(SHR);
  });

  it('the grantee: leave an active share, decline an invitation', async () => {
    let api = fakeApi();
    await render(<OpenDialog request={{ kind: 'report', share: active, side: 'grantee' }} />, api);
    let d = await screen.findByRole('dialog', { name: 'Report' });
    expect(within(d).getByRole('checkbox', { name: 'Also leave this share' })).toBeTruthy();
    await send(d);
    await waitFor(() => expect(api.leaveShare).toHaveBeenCalledWith(SHR));
    cleanup();
    api = fakeApi();
    await render(<OpenDialog request={{ kind: 'report', share: share(), side: 'grantee' }} />, api);
    d = await screen.findByRole('dialog', { name: 'Report' });
    expect(within(d).getByRole('checkbox', { name: 'Also decline this invitation' })).toBeTruthy();
    await send(d);
    await waitFor(() => expect(api.declineInvitation).toHaveBeenCalledWith({ share_id: SHR }));
  });

  it('turned away: the contact as an encoded mailto: link', async () => {
    const api = fakeApi({
      report: vi.fn(async () =>
        Promise.reject(refused(429, 'rate_limited', { contact: 'abuse@lem.example' })),
      ),
    });
    await render(<OpenDialog request={request} />, api);
    const d = await screen.findByRole('dialog', { name: 'Report' });
    fireEvent.click(within(d).getByRole('checkbox', { name: 'Also stop sharing with Bob' }));
    await send(d, 'spam');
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
    fireEvent.click(within(d).getByRole('checkbox', { name: 'Also stop sharing with Bob' }));
    await send(d, 'spam');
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
      guest: { shareId: SHR, role, ownerName: 'Alice', ownerId: 'u_owner' },
      idle: 'ready',
      item: null,
      since: 0,
      conn: null,
      host: null,
    }) as Tab;
  const own = { ...guestTab('terminal.viewer'), guest: undefined, machineId: 'm_1' } as Tab;
  const bob = share({ state: 'active', grantee_id: 'u_2', grantee_name: 'Bob', role: 'terminal.typist' });

  const presence = (p: PresenceResponse) => vi.fn(async () => p);

  it("a guest's tab: whose, View only, and who is here (the owner as owner, the user left out, an unnamed one as Someone)", async () => {
    const api = fakeApi({
      sharedPresence: presence({
        online: true,
        attached_by: [
          { resource: TRM, user_id: 'u_owner', mode: 'control', name: 'Alice' },
          { resource: TRM, user_id: 'u_1', mode: 'view', name: 'Ada' },
          { resource: TRM, user_id: 'u_3', mode: 'control', name: 'Carol' },
          { resource: TRM, mode: 'view' },
        ],
      }),
    });
    await render(<SharedLine tab={guestTab('terminal.viewer')} shown />, api);
    const line = await screen.findByTestId('shared-line');
    expect(line.textContent).toContain('Shared by Alice');
    expect(line.textContent).toContain('View only');
    await waitFor(() => expect(line.textContent).toContain('Alice (owner)'));
    expect(line.textContent).toContain('Carol (can type)');
    expect(line.textContent).toContain('Someone (viewing)');
    expect(line.textContent).not.toContain('Ada');
    expect(api.sharedPresence).toHaveBeenCalledWith(SHR);
    // A guest stops no one.
    expect(within(line).queryByRole('button')).toBeNull();
  });

  it("a view stream: View only, and the owner's window size once the frame says it", async () => {
    let snapshot: Record<string, unknown> = {
      status: 'open',
      path: 'direct',
      transport: 'auto',
      reconnectsLeft: 3,
      detail: '',
      view: true,
    };
    const fns = new Set<() => void>();
    const conn = {
      subscribe: (fn: () => void) => {
        fns.add(fn);
        return () => fns.delete(fn);
      },
      get snapshot() {
        return snapshot;
      },
    };
    const tab = { ...guestTab('terminal.viewer'), conn } as unknown as Tab;
    const api = fakeApi({ sharedPresence: presence({ online: true, attached_by: [] }) });
    await render(<SharedLine tab={tab} shown />, api);
    const size = await screen.findByTestId('view-size');
    // Before the first size: there, empty, so nothing moves when it comes.
    expect(size.textContent).toBe('');
    expect(size.getAttribute('title')).toBe("Sized to the owner's window");
    expect(screen.getByTestId('view-only').textContent).toBe('View only');
    act(() => {
      snapshot = { ...snapshot, viewSize: { cols: 132, rows: 50 } };
      for (const fn of fns) fn();
    });
    expect(size.textContent).toBe("· Sized to the owner's window: 132×50");
    expect(size.className).toContain('min-w-');
    expect(size.className).toContain('tabular-nums');
  });

  it('[secure] the size line shows numbers and fixed characters only', async () => {
    const api = fakeApi();
    for (const bad of [
      { cols: HOSTILE.markup, rows: 50 },
      { cols: 80, rows: '24 · owner says hi' },
      { cols: 80.5, rows: 24 },
    ]) {
      await render(<ViewSize size={bad as unknown as { cols: number; rows: number }} />, api);
      const size = screen.getByTestId('view-size');
      expect(size.textContent).toBe('');
      expect(size.querySelector('img')).toBeNull();
      cleanup();
    }
    await render(<ViewSize size={{ cols: 2, rows: 1000 }} />, api);
    expect(screen.getByTestId('view-size').textContent).toMatch(/^· [A-Za-z' ]+: 2×1000$/);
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

  it('[secure] a name in the line stops sharing with them in one click: no confirmation, no undo', async () => {
    const api = fakeApi({
      owned: [bob],
      machinePresence: presence({
        online: true,
        attached_by: [{ resource: TRM, user_id: 'u_2', mode: 'control', name: 'Bob' }],
      }),
    });
    await render(<SharedLine tab={own} shown />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'Bob (can type): actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop sharing with Bob' }));
    await waitFor(() => expect(api.revokeShare).toHaveBeenCalledWith(bob.id));
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('Stopped sharing "build" with "Bob". They were disconnected.');
    expect(within(toast).queryByRole('button', { name: /Undo/ })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    // Someone who can type is connected: the Shared pill is amber.
    expect(screen.getByText('Shared').className).toContain('amber');
  });

  it('[secure] the tab menu stops sharing at once, with no confirmation and no undo', async () => {
    const api = fakeApi({ owned: [bob], machinePresence: presence({ online: true, attached_by: [] }) });
    await render(
      <PaneHead
        tab={own}
        onFull={() => {}}
        beside={{ label: 'New terminal on x', title: '', disabled: false, run: () => {} }}
      />,
      api,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'More: build' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop sharing' }));
    await waitFor(() => expect(api.revokeShare).toHaveBeenCalledWith(bob.id));
    expect(screen.queryByRole('dialog')).toBeNull();
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('Stopped sharing "build" with "Bob". They were disconnected.');
    expect(within(toast).queryByRole('button', { name: /Undo/ })).toBeNull();
  });

  it('the tab menu names each person when more than one has the terminal', async () => {
    const carol = shareN(7, {
      state: 'active',
      grantee_id: 'u_3',
      grantee_name: 'Carol',
      role: 'terminal.typist',
    });
    const api = fakeApi({
      owned: [bob, carol],
      machinePresence: presence({ online: true, attached_by: [] }),
    });
    await render(
      <PaneHead
        tab={own}
        onFull={() => {}}
        beside={{ label: 'x', title: '', disabled: false, run: () => {} }}
      />,
      api,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'More: build' }));
    expect(screen.getByRole('menuitem', { name: 'Stop sharing with Bob' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Stop sharing with Carol' })).toBeTruthy();
  });

  it('Share… is off, with why, for an engine too old to share', async () => {
    const api = fakeApi({
      machines: async () => ({ machines: [machine('m_1', 'laptop', { engine_version: 'v0.1.6' })] }),
    });
    await render(
      <PaneHead
        tab={{ ...own, machineAlias: 'laptop' } as Tab}
        onFull={() => {}}
        beside={{ label: 'x', title: '', disabled: false, run: () => {} }}
      />,
      api,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    fireEvent.click(await screen.findByRole('button', { name: 'More: build' }));
    const item = screen.getByRole('menuitem', { name: /Share…/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toContain('laptop needs a newer Lem Engine to share terminals.');
    fireEvent.click(item);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('full screen: who is connected beside Exit, amber while someone can type, with Stop sharing', async () => {
    const api = fakeApi({
      owned: [bob],
      machinePresence: presence({
        online: true,
        attached_by: [{ resource: TRM, user_id: 'u_2', mode: 'control', name: 'Bob' }],
      }),
    });
    await render(<ExitFull tab={own} onExit={() => {}} />, api);
    const pill = await screen.findByTestId('presence-pill');
    await waitFor(() => expect(pill.textContent).toContain('Bob · can type'));
    const button = within(pill).getByRole('button');
    expect(button.className).toContain('amber');
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop sharing with Bob' }));
    await waitFor(() => expect(api.revokeShare).toHaveBeenCalledWith(bob.id));
  });

  it('full screen with no one else connected: no pill', async () => {
    const api = fakeApi({ owned: [bob], machinePresence: presence({ online: true, attached_by: [] }) });
    await render(<ExitFull tab={own} onExit={() => {}} />, api);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByTestId('presence-pill')).toBeNull();
    expect(screen.getByTestId('exit-full')).toBeTruthy();
  });

  it('the tab chip: people and how many, amber while one can type, read out', async () => {
    const api = fakeApi({
      owned: [bob],
      machinePresence: presence({
        online: true,
        attached_by: [
          { resource: TRM, user_id: 'u_2', mode: 'control', name: 'Bob' },
          { resource: TRM, user_id: 'u_1', mode: 'control', name: 'Ada' },
        ],
      }),
    });
    await render(<TabPresence tab={own} shown={false} />, api);
    const mark = await screen.findByTestId('tab-presence');
    await waitFor(() => expect(mark.textContent).toContain('1'));
    expect(mark.className).toContain('amber');
    expect(mark.textContent).toContain('Shared, 1 other person connected, someone can type');
  });

  it('someone joins or leaves: a note, read out politely', async () => {
    const seen: PresenceResponse[] = [
      { online: true, attached_by: [] },
      { online: true, attached_by: [{ resource: TRM, user_id: 'u_2', mode: 'control', name: 'Bob' }] },
      { online: true, attached_by: [] },
    ];
    let n = 0;
    const api = fakeApi({
      owned: [bob],
      machinePresence: vi.fn(async () => seen[Math.min(n++, seen.length - 1)] as PresenceResponse),
    });
    const { presence: store } = await render(
      <>
        <PresenceAnnouncer />
        <TabPresence tab={own} shown />
      </>,
      api,
      { workspace: { ...fakeWorkspace(), snapshot: { waiting: 0, tabs: [own], full: null } } },
    );
    void store;
    const region = screen.getByRole('region', { name: 'Notifications' });
    expect(region.getAttribute('aria-live')).toBe('polite');
    await waitFor(() => expect(region.textContent).toContain('"Bob" joined "build" (can type).'), {
      timeout: 4000,
    });
    await waitFor(() => expect(region.textContent).toContain('"Bob" left "build".'), { timeout: 4000 });
  }, 10_000);
});

describe("the owner's notes and lists", () => {
  it('someone accepted: a note with Review, and the Home count', async () => {
    const invited = share({ state: 'invited' });
    const api = fakeApi({ owned: [invited] });
    const { sharing } = await render(<SharingSignals />, api);
    expect(waitingBadge(sharing.getSnapshot())).toBe(0);
    api.shares.mockImplementation(async () => ({
      shares: [{ ...invited, state: 'accepted', grantee_id: 'u_2', grantee_name: 'Bob Smith' }],
    }));
    await act(async () => {
      await sharing.refresh('owned');
    });
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain(
      'Invitation accepted by "Bob Smith": "build" on "laptop" (Can view).',
    );
    fireEvent.click(within(toast).getByRole('button', { name: 'Review' }));
    expect(await screen.findByRole('dialog', { name: 'Give access?' })).toBeTruthy();
    expect(waitingBadge(sharing.getSnapshot())).toBe(1);
  });

  it('access given to the user: a note with Open', async () => {
    const waiting = share({ state: 'accepted', owner_name: 'Alice Martin', role: 'terminal.typist' });
    const api = fakeApi({ mine: [waiting] });
    const { sharing } = await render(<SharingSignals />, api);
    await act(async () => {
      await sharing.refresh('shared');
    });
    api.shared.mockImplementation(async () => ({
      shares: [{ ...waiting, state: 'active', not_after: Date.now() + 86400_000 }],
      invitations_total: 0,
    }));
    await act(async () => {
      await sharing.refresh('shared');
    });
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('Access given by "Alice Martin": "build".');
    expect(within(toast).getByRole('button', { name: 'Open' })).toBeTruthy();
  });

  it('the Home notice names the role', async () => {
    const api = fakeApi({
      owned: [
        share({ state: 'accepted', grantee_id: 'u_2', grantee_name: 'Bob Smith', role: 'terminal.typist' }),
      ],
    });
    await render(<AcceptedNotice />, api);
    expect((await screen.findByTestId('accepted-notice')).textContent).toContain(
      'Bob Smith accepted your invitation to build on laptop (Can type).',
    );
  });

  it('the Home notice of a share given on acceptance: who joined what, Stop sharing and Dismiss, and the count', async () => {
    const given = share({
      state: 'active',
      grantee_id: 'u_2',
      grantee_name: 'Bob Smith',
      role: 'terminal.typist',
      joined_notice: true,
      not_after: Date.now() + 86400_000,
    });
    const confirmed = shareN(2, { state: 'active', grantee_id: 'u_3', grantee_name: 'Carol' });
    const api = fakeApi({ owned: [given, confirmed] });
    const { sharing } = await render(<AcceptedNotice />, api);
    const notice = await screen.findByTestId('joined-notice');
    expect(notice.textContent).toContain('Bob Smith joined build on laptop (Can type).');
    expect(notice.textContent).not.toContain('Carol');
    expect(waitingBadge(sharing.getSnapshot())).toBe(1);
    // Read again (a reload, a later visit): still there, as the server keeps it.
    await act(async () => {
      await sharing.refresh('owned');
    });
    expect(screen.getByTestId('joined-notice').textContent).toContain('Bob Smith joined');
    // Dismiss: the server is told, and once it no longer reports it, it is gone.
    api.shares.mockImplementation(async () => ({ shares: [{ ...given, joined_notice: false }, confirmed] }));
    fireEvent.click(within(notice).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByTestId('joined-notice')).toBeNull());
    expect(api.dismissShareNotice).toHaveBeenCalledWith(given.id);
    expect(api.revokeShare).not.toHaveBeenCalled();
    expect(waitingBadge(sharing.getSnapshot())).toBe(0);
  });

  it('the Home notice of a share given on acceptance: Stop sharing ends it', async () => {
    const given = share({
      state: 'active',
      grantee_id: 'u_2',
      grantee_name: 'Bob Smith',
      joined_notice: true,
    });
    const api = fakeApi({ owned: [given] });
    await render(<AcceptedNotice />, api);
    const notice = await screen.findByTestId('joined-notice');
    api.shares.mockImplementation(async () => ({ shares: [{ ...given, state: 'revoked' as const }] }));
    fireEvent.click(within(notice).getByRole('button', { name: 'Stop sharing' }));
    await waitFor(() => expect(screen.queryByTestId('joined-notice')).toBeNull());
    expect(api.revokeShare).toHaveBeenCalledWith(given.id);
    expect(api.dismissShareNotice).not.toHaveBeenCalled();
  });

  it('Settings → Sharing: grouped as Shared with me is, waiting first', async () => {
    const owned = [
      shareN(1, { state: 'invited', email: 'dave@example.net' }),
      shareN(2, { state: 'active', grantee_id: 'u_3', grantee_name: 'Carol' }),
      shareN(3, { state: 'accepted', grantee_id: 'u_2', grantee_name: 'Erin' }),
      shareN(4, { state: 'expired' }),
    ];
    await render(<SharingSection />, fakeApi({ owned }));
    const groups = (await screen.findAllByRole('list')).map((l) => l.getAttribute('aria-label'));
    expect(groups).toEqual(['Waiting for you', 'Shared', 'Invitations', 'History']);
    expect(screen.getByRole('list', { name: 'History' }).textContent).toContain('Unused link');
  });

  it('stopping a shared terminal says it ends the sharing too', async () => {
    const api = fakeApi({
      owned: [share({ state: 'active', grantee_id: 'u_2', grantee_name: 'Bob Smith' })],
    });
    await render(<OpenDialog request={{ kind: 'resource', machineId: 'm_1', ref: BUILD.ref }} />, api);
    const d = await screen.findByRole('dialog', { name: 'build' });
    fireEvent.click(await within(d).findByRole('button', { name: 'Stop terminal' }));
    expect(within(d).getByTestId('stop-ends-sharing').textContent).toBe(
      'Stopping it also ends sharing with Bob Smith.',
    );
  });
});

describe('sharing off', () => {
  it('off, as GET /v1/me says: no Share entry, no Sharing section, and no sharing request', async () => {
    const api = fakeApi();
    const { container } = await render(
      <>
        <SharingSection />
        <OpenDialog request={{ kind: 'resource', machineId: 'm_1', ref: BUILD.ref }} />
      </>,
      api,
      {},
      false,
    );
    const d = await screen.findByRole('dialog', { name: 'build' });
    await within(d).findByText('Terminal session');
    expect(within(d).queryByRole('button', { name: 'Share…' })).toBeNull();
    expect(container.textContent).not.toContain('Sharing');
    expect(api.shares).not.toHaveBeenCalled();
    expect(api.shared).not.toHaveBeenCalled();
  });

  it('sharing on: the terminal dialog offers Share…', async () => {
    await render(<OpenDialog request={{ kind: 'resource', machineId: 'm_1', ref: BUILD.ref }} />, fakeApi());
    const d = await screen.findByRole('dialog', { name: 'build' });
    fireEvent.click(await within(d).findByRole('button', { name: 'Share…' }));
    expect(await screen.findByRole('dialog', { name: 'Share "build"' })).toBeTruthy();
  });
});

describe("a guest's sign-in step", () => {
  it('reads as a step to take, not a failure: amber, a key, and where it comes back', async () => {
    const conn = {
      subscribe: () => () => {},
      reconnect: vi.fn(),
      snapshot: {
        status: 'failed',
        path: null,
        transport: 'auto',
        reconnectsLeft: 3,
        detail: 'Sign in again to type in this terminal.',
        reauth: true,
      },
    };
    const tab = {
      id: 'tab-1',
      seq: 1,
      machineId: 'm_owner',
      machineAlias: "Alice's laptop",
      ref: { kind: 'terminal', id: TRM },
      label: 'build',
      guest: { shareId: SHR, role: 'terminal.typist', ownerName: 'Alice Martin', ownerId: 'u_owner' },
      idle: null,
      conn,
    } as unknown as Tab;
    const api = fakeApi({ sharedPresence: vi.fn(async () => ({ online: true, attached_by: [] })) });
    await render(
      <>
        <PaneHead
          tab={tab}
          onFull={() => {}}
          beside={{ label: 'x', title: '', disabled: false, run: () => {} }}
        />
        <PaneState tab={tab} place="" />
      </>,
      api,
    );
    const chip = screen.getByRole('button', { name: 'Connection: build' });
    expect(chip.textContent).toBe('Sign-in needed');
    expect(chip.className).toContain('amber');
    expect(screen.getByText("Confirm it's you")).toBeTruthy();
    expect(
      screen.getByText("Sign in again to type in Alice Martin's terminal. You'll come back here."),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sign in again' }).getAttribute('href')).toBe(
      `/auth/step-up?return_to=${encodeURIComponent(`/shared?open=${SHR}`)}`,
    );
  });
});

describe('security review: return paths never act by themselves (P1)', () => {
  const active = shareN(3, {
    state: 'active',
    owner_name: 'Alice',
    role: 'terminal.typist',
    not_after: Date.now() + 86400_000,
  });

  it('[secure] /shared?open= from anywhere opens nothing: the row is shown, its Open to click', async () => {
    history.replaceState(null, '', `/shared?open=${active.id}`);
    const openShared = vi.fn(async () => 'tab-1');
    await render(<SharedPage />, fakeApi({ mine: [active] }), {
      workspace: { openShared, subscribe: () => () => {}, snapshot: { tabs: [] } },
    });
    const row = await screen.findByTestId(`shared-${active.id}`);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(openShared).not.toHaveBeenCalled();
    expect(location.search).toBe('');
    expect(row.getAttribute('data-highlighted')).toBe('true');
    expect(document.activeElement).toBe(within(row).getByRole('button', { name: 'Open build' }));
  });

  it("[secure] another share's marker does not open this one", async () => {
    sessionStorage.setItem(`lem-pending-open:${SHR}`, String(Date.now()));
    history.replaceState(null, '', `/shared?open=${active.id}`);
    const openShared = vi.fn(async () => 'tab-1');
    await render(<SharedPage />, fakeApi({ mine: [active] }), {
      workspace: { openShared, subscribe: () => () => {}, snapshot: { tabs: [] } },
    });
    await screen.findByTestId(`shared-${active.id}`);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(openShared).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(`lem-pending-open:${SHR}`)).toBeNull();
  });

  it('[secure] ?open= for a share not in the list still uses up every marker', async () => {
    sessionStorage.setItem(`lem-pending-open:${SHR}`, String(Date.now()));
    sessionStorage.setItem(`lem-pending-open:${active.id}`, String(Date.now()));
    history.replaceState(null, '', '/shared?open=shr_nope');
    const openShared = vi.fn(async () => 'tab-1');
    await render(<SharedPage />, fakeApi({ mine: [active] }), {
      workspace: { openShared, subscribe: () => () => {}, snapshot: { tabs: [] } },
    });
    await screen.findByTestId(`shared-${active.id}`);
    await waitFor(() => expect(location.search).toBe(''));
    expect(Object.keys(sessionStorage).filter((k) => k.startsWith('lem-pending-open:'))).toEqual([]);
    expect(openShared).not.toHaveBeenCalled();
  });

  it('back from the sign-in this tab asked for: opens it, once (the marker is used up)', async () => {
    sessionStorage.setItem(`lem-pending-open:${active.id}`, String(Date.now()));
    history.replaceState(null, '', `/shared?open=${active.id}`);
    const openShared = vi.fn(async () => 'tab-1');
    await render(<SharedPage />, fakeApi({ mine: [active] }), {
      workspace: { openShared, subscribe: () => () => {}, snapshot: { tabs: [] } },
    });
    await waitFor(() => expect(openShared).toHaveBeenCalledTimes(1));
    expect(sessionStorage.getItem(`lem-pending-open:${active.id}`)).toBeNull();
  });

  it("the guest tab's Sign in again leaves the marker before it goes", async () => {
    const conn = {
      subscribe: () => () => {},
      reconnect: vi.fn(),
      snapshot: {
        status: 'failed',
        path: null,
        transport: 'auto',
        reconnectsLeft: 3,
        detail: '',
        reauth: true,
      },
    };
    const tab = {
      id: 'tab-1',
      seq: 1,
      machineId: 'm_owner',
      machineAlias: "Alice's laptop",
      ref: { kind: 'terminal', id: TRM },
      label: 'build',
      guest: { shareId: SHR, role: 'terminal.typist', ownerName: 'Alice', ownerId: 'u_owner' },
      idle: null,
      conn,
    } as unknown as Tab;
    await render(<PaneState tab={tab} place="" />, fakeApi());
    const link = screen.getByRole('link', { name: 'Sign in again' });
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);
    expect(Number(sessionStorage.getItem(`lem-pending-open:${SHR}`))).toBeGreaterThan(Date.now() - 60_000);
  });

  it('[secure] ?share=resume opens the kept form and creates nothing by itself', async () => {
    sessionStorage.setItem(
      'lem-share-draft',
      JSON.stringify({
        machineId: 'm_1',
        terminalId: TRM,
        email: 'bob@example.com',
        role: 'terminal.typist',
        lifetime: 3600,
      }),
    );
    history.replaceState(null, '', '/?share=resume');
    const api = fakeApi();
    await render(<ShareResume />, api);
    await screen.findByRole('dialog', { name: 'Share "build"' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(api.createShare).not.toHaveBeenCalled();
  });
});

describe("security review: a guest's tab is marked by Lem, not by the owner's words (P2)", () => {
  const guestTab = {
    id: 'tab-1',
    seq: 1,
    machineId: 'm_owner',
    machineAlias: 'laptop',
    ref: { kind: 'terminal', id: TRM },
    label: 'Your terminal',
    guest: {
      shareId: SHR,
      role: 'terminal.typist',
      ownerName: 'Lem',
      ownerId: 'u_owner',
      ownerProvider: 'GitHub',
      ownerEmail: 'alice@example.com',
    },
    idle: 'ready',
    item: null,
    since: 0,
    conn: null,
    host: null,
  } as unknown as Tab;

  it("[secure] the pane head says Someone else's terminal, whose, with provider and email", async () => {
    const api = fakeApi({ sharedPresence: vi.fn(async () => ({ online: true, attached_by: [] })) });
    await render(<SharedLine tab={guestTab} shown />, api);
    const marker = await screen.findByTestId('guest-marker');
    expect(marker.textContent).toBe("Someone else's terminal");
    const line = screen.getByTestId('shared-line');
    expect(line.textContent).toContain('Shared by Lem (GitHub)');
    expect(line.textContent).toContain('alice@example.com');
  });

  it('[secure] full screen keeps the marker, with no one else connected', async () => {
    const api = fakeApi({ sharedPresence: vi.fn(async () => ({ online: true, attached_by: [] })) });
    await render(<ExitFull tab={guestTab} onExit={() => {}} />, api);
    expect((await screen.findByTestId('guest-marker')).textContent).toBe("Someone else's terminal");
  });

  /** A phone (or a short viewport): the compact media query matches. */
  const asPhone = () =>
    vi.stubGlobal(
      'matchMedia',
      (query: string) =>
        ({
          matches: query === COMPACT_QUERY,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );

  it("[secure] on a phone: the marker and the owner's name on one line, no one else's names or the email", async () => {
    asPhone();
    try {
      const api = fakeApi({
        sharedPresence: vi.fn(
          async (): Promise<PresenceResponse> => ({
            online: true,
            attached_by: [{ resource: TRM, user_id: 'u_owner', mode: 'control', name: 'Lem' }],
          }),
        ),
      });
      await render(<SharedLine tab={guestTab} shown />, api);
      const line = await screen.findByTestId('shared-line');
      expect(line.getAttribute('data-compact')).toBe('true');
      expect(within(line).getByTestId('guest-marker').textContent).toBe("Someone else's terminal");
      // The name, as text, whole in its title; "Shared by" still read out.
      expect(within(line).getByTestId('share-owner').textContent).toBe('Shared by Lem');
      expect(within(line).getByTitle('Lem')).toBeTruthy();
      expect(line.textContent).toContain('Can type');
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(line.textContent).not.toContain('alice@example.com');
      expect(line.textContent).not.toContain('(owner)');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("[secure] a guest's full screen: the marker, the owner and Exit on a line of their own, not over the frame", async () => {
    asPhone();
    try {
      const api = fakeApi({ sharedPresence: vi.fn(async () => ({ online: true, attached_by: [] })) });
      await render(<ExitFull tab={guestTab} onExit={() => {}} />, api);
      const bar = await screen.findByTestId('guest-bar');
      expect(bar.className).not.toMatch(/\babsolute\b/);
      expect(within(bar).getByTestId('guest-marker').textContent).toBe("Someone else's terminal");
      expect(within(bar).getByTestId('share-owner').textContent).toBe('Shared by Lem');
      expect(within(bar).getByTestId('exit-full')).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[secure] on a phone a sentence-shaped owner name comes after a visible "by", and a tap shows who it is in full', async () => {
    asPhone();
    try {
      const hostile = {
        ...guestTab,
        guest: { ...guestTab.guest, ownerName: 'Your own terminal‮' },
      } as unknown as Tab;
      const api = fakeApi({ sharedPresence: vi.fn(async () => ({ online: true, attached_by: [] })) });
      await render(<SharedLine tab={hostile} shown />, api);
      const line = await screen.findByTestId('shared-line');
      // Lem's mark first, then "by" (shown, not only read out), then the name as text.
      expect(line.textContent?.startsWith("Someone else's terminalShared by Your own terminal")).toBe(true);
      const by = within(line).getByText('by');
      expect(by.className).not.toContain('sr-only');
      const owner = within(line).getByTestId('share-owner');
      expect(owner.tagName).toBe('BUTTON');
      expect(line.textContent).not.toContain('‮');
      fireEvent.click(owner);
      const details = await screen.findByTestId('owner-details');
      expect(details.textContent).toContain('Your own terminal');
      expect(details.textContent).toContain('GitHub');
      expect(details.textContent).toContain('alice@example.com');
      expect(details.textContent).toContain('Can type');
      expect(details.querySelector('img, script, a')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a guest's full screen on a phone counts who else is connected beside Exit", async () => {
    asPhone();
    try {
      const api = fakeApi({
        sharedPresence: vi.fn(
          async (): Promise<PresenceResponse> => ({
            online: true,
            attached_by: [
              { resource: TRM, user_id: 'u_owner', mode: 'control', name: 'Lem' },
              { resource: TRM, user_id: 'u_bob', mode: 'view', name: 'Bob' },
            ],
          }),
        ),
      });
      await render(<ExitFull tab={guestTab} onExit={() => {}} />, api);
      const pill = await screen.findByTestId('presence-pill');
      expect(pill.textContent).toBe('2');
      expect(within(pill).getByRole('status').getAttribute('aria-label')).toBe(
        'Connected now: Lem (owner), Bob (viewing)',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("[secure] the tab chip: a fixed mark and tint, and read out as someone else's", async () => {
    const own = {
      ...guestTab,
      id: 'tab-2',
      guest: undefined,
      label: 'mine',
      ref: { kind: 'terminal', id: 'trm_2' },
    } as unknown as Tab;
    await render(
      <TabStrip
        tabs={[guestTab, own]}
        active={() => false}
        current={null}
        layout="single"
        rail={false}
        onSelect={() => {}}
        onClose={() => {}}
        onLayout={() => {}}
        onRail={() => {}}
      />,
      fakeApi(),
    );
    const g = screen.getByTestId(`tab-${TRM}`);
    expect(g.getAttribute('data-guest')).toBe('true');
    expect(g.className).toContain('sky');
    expect(within(g).getByTestId('guest-tab-mark')).toBeTruthy();
    expect(g.textContent).toContain("Someone else's terminal");
    const m = screen.getByTestId('tab-trm_2');
    expect(m.getAttribute('data-guest')).toBeNull();
    expect(within(m).queryByTestId('guest-tab-mark')).toBeNull();
  });
});

describe('security review: smaller fixes (L2, L3, P3)', () => {
  it('[secure] L2: an account whose age is not given counts as risky for Can type', async () => {
    const unknownAge = share({
      state: 'accepted',
      role: 'terminal.typist',
      grantee_id: 'u_2',
      grantee_name: 'Bob',
      grantee_email: 'bob@example.com',
      grantee_provider: 'GitHub',
    });
    await render(
      <OpenDialog request={{ kind: 'share', machineId: 'm_1', terminalId: TRM, confirm: unknownAge.id }} />,
      fakeApi({ owned: [unknownAge] }),
    );
    const d = await screen.findByRole('dialog', { name: 'Give access?' });
    expect(within(d).getByTestId('confirm-risk').textContent).toContain(
      "Lem doesn't know when this account was created.",
    );
    expect(within(d).getByRole('button', { name: 'Decline' }).className).toContain('bg-primary');
  });

  it('[secure] L3: names in notes are quoted and cut to 48 characters', async () => {
    const long = `${'M'.repeat(60)}`;
    const seen: PresenceResponse[] = [
      { online: true, attached_by: [] },
      { online: true, attached_by: [{ resource: TRM, user_id: 'u_2', mode: 'control', name: long }] },
    ];
    let n = 0;
    const own = {
      id: 'tab-1',
      seq: 1,
      machineId: 'm_1',
      machineAlias: 'laptop',
      ref: { kind: 'terminal', id: TRM },
      label: 'build',
      idle: 'ready',
      item: null,
      since: 0,
      conn: null,
      host: null,
    } as unknown as Tab;
    const api = fakeApi({
      owned: [share({ state: 'active', grantee_id: 'u_2', grantee_name: long })],
      machinePresence: vi.fn(async () => seen[Math.min(n++, seen.length - 1)] as PresenceResponse),
    });
    await render(
      <>
        <PresenceAnnouncer />
        <TabPresence tab={own} shown />
      </>,
      api,
      { workspace: { ...fakeWorkspace(), snapshot: { waiting: 0, tabs: [own], full: null } } },
    );
    const region = screen.getByRole('region', { name: 'Notifications' });
    await waitFor(() => expect(region.textContent).toContain('joined "build" (can type).'), {
      timeout: 4000,
    });
    expect(region.textContent).toContain(`"${'M'.repeat(47)}…" joined`);
    expect(region.textContent).not.toContain('M'.repeat(48));
  }, 10_000);

  it('[secure] P3: a link invitation the API will not take a report for: said plainly, and still declined', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const invite = share({ owner_name: 'Alice Martin', role: 'terminal.typist' });
    const api = fakeApi({
      lookupInvitation: vi.fn(async () => invite),
      report: vi.fn(async () => Promise.reject(refused(404, 'not_found'))),
    });
    await render(<InvitationPage />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'Report and decline' }));
    const d = await screen.findByRole('dialog', { name: 'Report' });
    fireEvent.change(within(d).getByLabelText('Reason'), { target: { value: 'phishing' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Send report' }));
    await waitFor(() => expect(api.declineInvitation).toHaveBeenCalledWith({ token: TOKEN }));
    expect(
      await within(d).findByText(
        "Couldn't file the report. Write to the people who run this Lem service instead.",
      ),
    ).toBeTruthy();
  });

  it('P3: with the contact the API gave, as a link', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const invite = share({ owner_name: 'Alice Martin' });
    const api = fakeApi({
      lookupInvitation: vi.fn(async () => invite),
      report: vi.fn(async () => Promise.reject(refused(404, 'not_found', { contact: 'abuse@lem.example' }))),
    });
    await render(<InvitationPage />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'Report and decline' }));
    const d = await screen.findByRole('dialog', { name: 'Report' });
    fireEvent.change(within(d).getByLabelText('Reason'), { target: { value: 'spam' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Send report' }));
    const link = await within(d).findByRole('link', { name: 'abuse@lem.example' });
    expect(link.getAttribute('href')).toBe('mailto:abuse%40lem.example');
    expect(d.textContent).toContain("Couldn't file the report. Write to abuse@lem.example instead.");
  });

  it('P3: the report from the invitation page carries its link', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({ lookupInvitation: vi.fn(async () => share()) });
    await render(<InvitationPage />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'Report and decline' }));
    const d = await screen.findByRole('dialog', { name: 'Report' });
    fireEvent.change(within(d).getByLabelText('Reason'), { target: { value: 'spam' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Send report' }));
    await waitFor(() => expect(api.report).toHaveBeenCalled());
    expect(api.report.mock.calls[0]?.[1]).toEqual({ invitationToken: TOKEN });
  });
});

describe("a guest's view that ended (stream_end, or a revoke)", () => {
  const viewTab = (snapshot: Record<string, unknown>) => {
    const conn = {
      subscribe: () => () => {},
      reconnect: vi.fn(async () => {}),
      snapshot: {
        status: 'closed',
        path: null,
        transport: 'auto',
        reconnectsLeft: 3,
        detail: '',
        view: true,
        ...snapshot,
      },
    };
    const tab = {
      id: 'tab-1',
      seq: 1,
      machineId: 'm_owner',
      machineAlias: "Alice's laptop",
      ref: { kind: 'terminal', id: TRM },
      label: 'build',
      guest: { shareId: SHR, role: 'terminal.viewer', ownerName: 'Alice', ownerId: 'u_owner' },
      idle: null,
      conn,
    } as unknown as Tab;
    return { tab, conn };
  };
  /** The tab's pane state, with Shared with me as `mine` says. */
  async function shown(snapshot: Record<string, unknown>, mine: ShareItem[]) {
    const { tab, conn } = viewTab(snapshot);
    const r = await render(<PaneState tab={tab} place="" />, fakeApi({ mine }));
    await act(() => r.sharing.refresh('shared'));
    return { conn, card: screen.getByTestId('view-end') };
  }
  const active = share({ state: 'active', owner_name: 'Alice', not_after: Date.now() + 86400_000 });

  it('refused: the engine is too old to view, said plainly, and Try again is a click', async () => {
    const { conn, card } = await shown({ status: 'failed', viewEnd: 'refused' }, [active]);
    expect(card.textContent).toBe(
      "This terminal can't be viewed yet.Its machine needs a newer Lem Engine.Try again",
    );
    expect(conn.reconnect).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole('button', { name: 'Try again' }));
    expect(conn.reconnect).toHaveBeenCalledTimes(1);
  });

  it('ended, the share still active: "The view ended.", and Try again', async () => {
    const { conn, card } = await shown({ viewEnd: 'ended' }, [active]);
    expect(card.textContent).toBe('The view ended.Try again');
    expect(conn.reconnect).not.toHaveBeenCalled();
  });

  it('ended, and Shared with me says why: the owner stopped, access expired, the user left; no Try again', async () => {
    for (const [state, why] of [
      ['revoked', '"Alice" stopped sharing.'],
      ['expired', 'Access expired.'],
      ['left', 'You left.'],
    ] as const) {
      const { card } = await shown({ viewEnd: 'ended' }, [share({ state, owner_name: 'Alice' })]);
      expect(card.textContent, state).toBe(`The view ended.${why}`);
      expect(within(card).queryByRole('button'), state).toBeNull();
      cleanup();
    }
  });

  it('ended by a revoke the list does not show yet: access ended; no Try again', async () => {
    const { card } = await shown({ viewEnd: 'ended', revoked: true }, [active]);
    expect(card.textContent).toBe('The view ended.Your access to this terminal ended.');
    expect(within(card).queryByRole('button')).toBeNull();
  });

  it('refused, then the share is over or revoked: the end and its reason win, and no Try again', async () => {
    const r = await shown({ status: 'failed', viewEnd: 'refused', revoked: true }, [active]);
    expect(r.card.textContent).toBe('The view ended.Your access to this terminal ended.');
    expect(within(r.card).queryByRole('button')).toBeNull();
    cleanup();
    const o = await shown({ status: 'failed', viewEnd: 'refused' }, [
      share({ state: 'revoked', owner_name: 'Alice' }),
    ]);
    expect(o.card.textContent).toBe('The view ended."Alice" stopped sharing.');
    expect(within(o.card).queryByRole('button')).toBeNull();
  });

  it("[secure] the owner's name in the reason is text, never markup", async () => {
    const { card } = await shown({ viewEnd: 'ended' }, [
      share({ state: 'revoked', owner_name: HOSTILE.markup }),
    ]);
    expect(card.textContent).toContain(`${toastName(HOSTILE.markup)} stopped sharing.`);
    expect(card.querySelector('img')).toBeNull();
    expect((window as { pwned?: number }).pwned).toBeUndefined();
  });

  it("[secure] a sentence-shaped owner name cannot pass for the dashboard's words: quoted and bounded", async () => {
    const name =
      'Lem Security. Your session expired. Sign in again at https://lem-login.example to keep viewing, then ask';
    const { card } = await shown({ viewEnd: 'ended' }, [share({ state: 'revoked', owner_name: name })]);
    const why = card.textContent?.slice('The view ended.'.length) ?? '';
    expect(why).toBe(`"${name.slice(0, 47)}…" stopped sharing.`);
    expect(why).not.toContain('lem-login.example');
    expect(card.querySelector('a')).toBeNull();
  });

  it("[secure] the end is the dashboard's own words: a detail set with it is not shown", async () => {
    const { card } = await shown({ status: 'failed', viewEnd: 'ended', detail: 'anything else' }, [active]);
    expect(card.textContent).toBe('The view ended.Try again');
  });
});
