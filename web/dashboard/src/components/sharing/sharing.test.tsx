// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { PresenceResponse, ProblemCode, ShareItem } from '@/api/types';
import { ActivitySources } from '@/components/dialogs/ActivityDialog';
import type { DialogRequest } from '@/components/dialogs/controller';
import { HomePage } from '@/components/pages/HomePage';
import { AccountMenu } from '@/components/shell/AccountMenu';
import { PaneState } from '@/components/workspace/Panes';
import { PresenceStore } from '@/lib/presence-store';
import { sharedBadge, SharingStore } from '@/lib/share-store';
import { ToastStore } from '@/lib/toasts';
import { useInventory } from '@/lib/inventory';
import { leavePage, toastName } from '@/lib/sharing';
import { COMPACT_QUERY } from '@/lib/viewport';
import { placeholder } from '@/machine/names';
import type { Tab } from '@/runtime/workspace';
import {
  fakeClock,
  fakeWorkspace,
  list,
  machine,
  OpenDialog,
  renderSignedIn,
  terminal,
  TestPaneHeader,
} from '@/test-utils';
import { HOSTILE, SHR, share, shareN, TOKEN, TRM } from '@/test-sharing';
import { InvitationPage } from './Invitation';
import { ShareResume, SharingSection } from './OwnerSharing';
import { PresenceAnnouncer, SharedLine, ViewSize } from './Presence';
import { SharedPage } from './SharedPage';

const refused = (status: number, code: ProblemCode, extra: { contact?: string } = {}) =>
  new ProblemError({ type: 'about:blank', title: 'Refused', status, code, ...extra });

const BUILD = terminal(TRM, 'build');
const LAPTOP = machine('m_1', 'laptop');

type Fn<K extends keyof Api> = Api[K];
type Fake = {
  [
    K in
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
      | 'report'
  ]: Mock<Fn<K>>;
} & Pick<Api, 'machines' | 'resources'>;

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
  const sharing = new SharingStore(api as unknown as Api, { on });
  await sharing.refresh('owned');
  const presence = new PresenceStore(api as unknown as Api, 'u_1');
  const toasts = new ToastStore();
  const r = renderSignedIn(ui, { api: api as unknown as Partial<Api>, sharing, presence, toasts, lem });
  // The first poll's answer lands a task later, on whichever clock the test runs.
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((res) => setTimeout(res, 0));
  });
  return { ...r, sharing, presence, toasts };
}

const shareDialog = (over: Partial<DialogRequest & { kind: 'share' }> = {}): DialogRequest => ({
  kind: 'share',
  machineId: 'm_1',
  resourceId: TRM,
  ...over,
});

function noMarkup(root: HTMLElement) {
  expect(root.querySelector('img')).toBeNull();
  expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
}

beforeEach(() => {
  history.replaceState(null, '', '/');
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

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
    expect(d.textContent).toContain('Starts when they accept.');
    expect(d.textContent).toContain("You'll confirm it's you before it's sent.");
    expect(d.textContent).not.toContain("You'll confirm it's you again");
    fireEvent.click(type);
    expect(life.selectedOptions[0]?.textContent).toBe('24 hours');
    expect([...life.options].map((o) => o.textContent).at(-1)).toBe('30 days');
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    expect(d.textContent).toContain('Starts when you give access.');
    expect(d.textContent).toContain("You'll confirm it's you again when you give access.");
    // Nothing made yet: closed, not done.
    expect(within(d).getAllByRole('button', { name: 'Close' })).toHaveLength(2);
    expect(within(d).queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('invite by email is the default, and an empty address invites no one (no link by omission)', async () => {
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
      shared_name: 'build',
    });
    expect((within(ready).getByLabelText('Invitation link') as HTMLInputElement).value).toBe(
      `https://app.lem.test/i/${created.id}#${TOKEN}`,
    );
    expect(ready.textContent).toContain(
      "Lem doesn't send it for you, and you can't see this link again after you close this. It works once, until",
    );
    expect(ready.textContent).toContain(
      "When they accept, you'll see it on Home. You check it's them, then give access.",
    );
    expect(within(ready).getByRole('button', { name: 'Copy link' }).className).toContain('bg-primary');
    expect(within(ready).getByRole('button', { name: 'Done' }).className).not.toContain('bg-primary');
    // The button that had the focus is gone, so the step's heading takes it.
    expect(document.activeElement?.textContent).toBe('Send this invitation link');
  });

  it('the guests see the name in its field: the terminal’s own unless it was changed', async () => {
    const api = fakeApi({ createShare: vi.fn(async () => ({ share: share(), token: TOKEN })) });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    const name = within(d).getByLabelText('Name they see') as HTMLInputElement;
    expect(name.value).toBe('build');
    fireEvent.change(name, { target: { value: ' for Bob ' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
    await screen.findByRole('dialog', { name: 'Send this invitation link' });
    expect(api.createShare.mock.calls[0]?.[0].shared_name).toBe('for Bob');
  });

  it('a name this browser does not know is asked for: no placeholder and no share without one goes out', async () => {
    const unknown = terminal(TRM, placeholder('terminal', TRM));
    const api = fakeApi({ resources: async (id: string) => list(id, [unknown]) });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: /^Share / });
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    const name = within(d).getByLabelText('Name they see') as HTMLInputElement;
    const create = within(d).getByRole('button', { name: 'Create link' }) as HTMLButtonElement;
    expect(name.value).toBe('');
    expect(create.disabled).toBe(true);
    for (const value of ['  ', 'é'.repeat(33)]) {
      fireEvent.change(name, { target: { value } });
      expect(create.disabled, value).toBe(true);
      fireEvent.submit(create.closest('form') as HTMLFormElement);
    }
    expect(api.createShare).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: 'build' } });
    expect(create.disabled).toBe(false);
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
        resourceId: TRM,
        email: 'bob@example.com',
        role: 'terminal.typist',
        lifetime: 8 * 3600,
        name: 'the build',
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
    // before access.
    expect(d.textContent).toContain("They'll be able to run any command as you on laptop");
    expect(d.textContent).toContain('They get access as soon as they accept, and it ends 8 hours later.');
    fireEvent.click(within(d).getByRole('button', { name: 'Create invitation' }));
    await screen.findByRole('dialog', { name: 'Send this link to bob@example.com' });
    expect(api.createShare).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'terminal.typist',
        lifetime: 8 * 3600,
        email: 'bob@example.com',
        shared_name: 'the build',
      }),
    );
    expect(sessionStorage.getItem('lem-share-draft')).toBeNull();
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
      shared_name: 'build',
    });
    expect(api.revokeShare.mock.invocationCallOrder[0]).toBeLessThan(
      api.createShare.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('New link for a share whose name is not told: the form, never a name the owner did not see go', async () => {
    const lost = shareN(1, { state: 'invited', email: 'dave@example.net' });
    delete lost.resource_label;
    const api = fakeApi({
      owned: [lost],
      createShare: vi.fn(async () => ({ share: shareN(9, { email: 'dave@example.net' }), token: TOKEN })),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.click(within(d).getByRole('button', { name: 'More: dave@example.net' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'New link (the old one stops working)' }));
    const name = (await within(d).findByLabelText('Name they see')) as HTMLInputElement;
    await waitFor(() => expect(name.disabled).toBe(false));
    expect(api.revokeShare).toHaveBeenCalledWith(lost.id);
    expect(api.createShare).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: 'for Dave' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Invite' }));
    await screen.findByRole('dialog', { name: 'Send this link to dave@example.net' });
    expect(api.createShare.mock.calls.map(([x]) => x.shared_name)).toEqual(['for Dave']);
  });

  it('Can type: the name sent is the one in the form when it was submitted, whatever the list says later', async () => {
    let called = 'build';
    const api = fakeApi({
      resources: async (id: string) => list(id, [terminal(TRM, called)]),
      createShare: vi.fn(async () => ({ share: share(), token: TOKEN })),
    });
    const Reread = () => <button onClick={useInventory().reload}>Reread</button>;
    await render(
      <>
        <Reread />
        <OpenDialog request={shareDialog()} />
      </>,
      api,
    );
    const d = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.change(within(d).getByLabelText('Email'), { target: { value: 'bob@example.com' } });
    fireEvent.click(within(d).getByRole('radio', { name: /Can type/ }));
    fireEvent.click(within(d).getByRole('button', { name: 'Invite' }));
    called = 'earlier';
    fireEvent.click(screen.getByText('Reread'));
    await waitFor(() => expect(d.textContent).toContain('earlier'));
    fireEvent.click(within(d).getByRole('button', { name: "Continue and confirm it's you" }));
    await waitFor(() => expect(api.createShare).toHaveBeenCalled());
    expect(api.createShare.mock.calls[0]?.[0].shared_name).toBe('build');
  });

  it('hostile names are text: no markup, no bidi override, long ones cut with a title', async () => {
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
    expect(within(d).queryByTestId('confirm-risk')).toBeNull();
    expect(within(d).getByRole('button', { name: 'Give access' }).className).toContain('bg-primary');
  });

  it('Give access is never the autofocus target: the heading is', async () => {
    const d = await confirmDialog(fakeApi());
    expect(document.activeElement).toBe(within(d).getByRole('heading', { name: 'Give access?' }));
    expect(within(d).getByRole('button', { name: 'Give access' }).hasAttribute('data-autofocus')).toBe(false);
  });

  it('Can type to an account with no verified email, or a new one: warned, and Decline is the main button', async () => {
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
    d = await confirmDialog(fakeApi(), { ...noEmail, role: 'terminal.viewer', lifetime: 7 * 86400 });
    expect(within(d).queryByTestId('confirm-risk')).toBeNull();
  });

  it('confirms exactly what it showed, once at a time', async () => {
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
    const again = await confirmDialog(fakeApi(), accepted, { signedIn: true });
    expect(again.textContent).not.toContain("You'll sign in again first.");
  });

  it('the share changed meanwhile: read again and shown as it is now', async () => {
    const api = fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(409, 'conflict'))) });
    const d = await confirmDialog(api);
    const reads = api.shares.mock.calls.length;
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    expect(await within(d).findByText(/This invitation changed while you were looking/)).toBeTruthy();
    expect(api.shares.mock.calls.length).toBeGreaterThan(reads);
  });

  it('coming back with ?confirm= opens the confirmation and gives nothing by itself', async () => {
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

  it.each([
    ['James', "Terminal build on James's machine", 'act as James on their machine.'],
    ['Unnamed account', "Terminal build on the owner's machine", 'act as Unnamed account on their machine.'],
  ])("without the machine's name, whose it is (owner %j)", async (owner_name, what, act) => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({
      lookupInvitation: vi.fn(async () => ({
        ...invite,
        owner_name,
        role: 'terminal.typist' as const,
        machine_alias: undefined,
      })),
    });
    await render(<InvitationPage />, api);
    await screen.findByRole('button', { name: 'Accept' });
    expect(screen.getByText('What').nextElementSibling?.textContent).toBe(what);
    expect(document.body.textContent).toContain(act);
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

  it('a hostile owner name is text', async () => {
    sessionStorage.setItem('lem-invitation', TOKEN);
    const api = fakeApi({ lookupInvitation: vi.fn(async () => share({ owner_name: HOSTILE.markup })) });
    await render(<InvitationPage />, api);
    await screen.findByRole('button', { name: 'Accept' });
    noMarkup(document.body);
    expect(document.body.textContent).toContain(HOSTILE.markup);
  });
});

describe('Shared with me', () => {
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

  it("without the machine's name, a row says whose it is", async () => {
    const mine = [
      shareN(1, { state: 'active', owner_name: 'James', machine_alias: undefined }),
      shareN(2, { state: 'active', owner_name: 'Unnamed account', machine_alias: undefined }),
    ];
    await render(<SharedPage />, fakeApi({ mine }));
    await screen.findByRole('list', { name: 'Shared with you' });
    const row = (n: number) => screen.getByTestId(`shared-${shareN(n).id}`).textContent;
    expect(row(1)).toContain("buildJames's machine");
    expect(row(2)).toContain("buildthe owner's machine");
  });

  it('hostile owner and terminal names are text', async () => {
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

  it('a report that fails does not keep the share going: both outcomes said', async () => {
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

  it('a contact that is no plain address is shown as text, never a link', async () => {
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
    expect(within(line).queryByRole('button')).toBeNull();
  });

  it('the size line shows numbers and fixed characters only', async () => {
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

  it("the guest's pane offers nothing of the owner's: no rename, details, share or stop sharing in its More", async () => {
    const api = fakeApi({ sharedPresence: presence({ online: true, attached_by: [] }) });
    await render(<TestPaneHeader tab={guestTab('terminal.typist')} />, api);
    await screen.findByTestId('shared-line');
    expect(screen.getByText('Can type')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'More: build' }));
    const items = within(screen.getByRole('menu', { name: 'More: build' }))
      .getAllByRole('menuitem')
      .map((e) => e.textContent ?? '');
    expect(items).toContain('Close pane');
    for (const owners of ['Rename…', 'Details', 'Share…', 'Stop sharing'])
      expect(
        items.some((t) => t.startsWith(owners)),
        `${owners} on a guest's pane`,
      ).toBe(false);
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

  it('the tab menu stops sharing at once, with no confirmation and no undo', async () => {
    const api = fakeApi({ owned: [bob], machinePresence: presence({ online: true, attached_by: [] }) });
    await render(<TestPaneHeader tab={own} />, api);
    fireEvent.click(await screen.findByRole('button', { name: 'More: build' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop sharing' }));
    await waitFor(() => expect(api.revokeShare).toHaveBeenCalledWith(bob.id));
    expect(screen.queryByRole('dialog')).toBeNull();
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('Stopped sharing "build" with "Bob". They were disconnected.');
    expect(within(toast).queryByRole('button', { name: /Undo/ })).toBeNull();
  });

  it('someone joins or leaves: a note, read out politely', async () => {
    // Polls are PRESENCE_POLL_MS apart; a fake clock makes them cost no real time.
    fakeClock();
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
        <SharedLine tab={own} shown />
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
  });
});

describe('what the owner is told: Activity and the avatar, never a notice on Home', () => {
  let users = 0;
  const as = () => ({
    session: { user: { id: `u_owner_${++users}`, issuer: 'https://id.example', name: 'Ada' }, notices: [] },
  });
  const shell = (
    <>
      <HomePage />
      <ActivitySources />
      <AccountMenu />
    </>
  );
  const openActivity = () => {
    fireEvent.click(screen.getByRole('button', { name: /^Account menu/ }));
    fireEvent.click(
      within(screen.getByRole('menu', { name: 'Account' })).getByRole('menuitem', { name: /^Activity/ }),
    );
    return screen.getByRole('dialog', { name: 'Activity' });
  };
  const sessions = vi.fn(async () => ({ provider: 'GitHub', sessions: [] }));

  beforeEach(() => localStorage.clear());

  it('an acceptance and a join: none on Home; in Activity, Review gives or declines, and Stop sharing is one menu away', async () => {
    const waiting = share({
      state: 'accepted',
      grantee_id: 'u_2',
      grantee_name: 'Bob Smith',
      created_at: Date.now(),
    });
    const given = shareN(2, {
      state: 'active',
      grantee_id: 'u_3',
      grantee_name: 'Carol',
      joined_notice: true,
      lifetime: 86400,
      not_after: Date.now() + 86400_000 - 60_000,
    });
    const api = fakeApi({ owned: [waiting, given], sessions });
    await render(shell, api, as());
    await screen.findByRole('heading', { name: 'Your environment' });
    expect(document.body.textContent).not.toContain('accepted your invitation');
    expect(document.body.textContent).not.toContain('Carol');
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
    expect(screen.getByTestId('account-dot')).toBeTruthy();

    let d = openActivity();
    const needs = within(d).getByRole('list', { name: 'Needs you' });
    expect(needs.textContent).toContain('Bob Smith accepted your invitation to build');
    fireEvent.click(within(needs).getByRole('button', { name: 'Review' }));
    const confirm = await screen.findByRole('dialog', { name: 'Give access?' });
    expect(within(confirm).getByRole('button', { name: 'Give access' })).toBeTruthy();
    expect(within(confirm).getByRole('button', { name: 'Decline' })).toBeTruthy();
    fireEvent.click(within(confirm).getAllByRole('button', { name: 'Close' })[0] as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Give access?' })).toBeNull());

    d = openActivity();
    const recent = await within(d).findByRole('list', { name: 'Recent' });
    fireEvent.click(within(recent).getByRole('button', { name: /Carol now has access to build on laptop/ }));
    const people = await screen.findByRole('dialog', { name: 'Share "build"' });
    fireEvent.click(await within(people).findByRole('button', { name: 'More: Carol' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop sharing' }));
    await waitFor(() => expect(api.revokeShare).toHaveBeenCalledWith(given.id));
  });

  it('a join is new until Activity is opened, and stays seen after a reload', async () => {
    const invited = share({ state: 'invited', email: 'bob@example.com' });
    const api = fakeApi({ owned: [invited], sessions });
    const keep = { on: true, storage: localStorage, key: 'lem-shared-seen:owner' };
    const sharing = new SharingStore(api as unknown as Api, keep);
    await sharing.refresh('owned');
    const lem = as();
    renderSignedIn(shell, { api: api as unknown as Partial<Api>, sharing, lem: lem as never });
    await screen.findByRole('heading', { name: 'Your environment' });
    expect(screen.queryByTestId('account-dot')).toBeNull();
    // It joins after this page loaded.
    await new Promise((r) => setTimeout(r, 20));
    const joinedNow = {
      ...invited,
      state: 'active' as const,
      grantee_id: 'u_2',
      grantee_name: 'Bob Smith',
      joined_notice: true,
      not_after: Date.now() - 5 + invited.lifetime * 1000,
    };
    api.shares.mockImplementation(async () => ({ shares: [joinedNow] }));
    await act(async () => {
      await sharing.refresh('owned');
    });
    await waitFor(() => expect(screen.getByTestId('account-dot')).toBeTruthy());
    expect(document.body.textContent).not.toContain('Bob Smith');

    const d = openActivity();
    expect(within(d).getByRole('list', { name: 'Recent' }).textContent).toContain('Bob Smith now has access');
    fireEvent.click(within(d).getAllByRole('button', { name: 'Close' })[0] as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Activity' })).toBeNull());
    expect(screen.queryByTestId('account-dot')).toBeNull();

    // A reload: a new page, the same browser.
    cleanup();
    const again = new SharingStore(api as unknown as Api, keep);
    await again.refresh('owned');
    renderSignedIn(shell, { api: api as unknown as Partial<Api>, sharing: again, lem: as() as never });
    await screen.findByRole('heading', { name: 'Your environment' });
    expect(screen.queryByTestId('account-dot')).toBeNull();
    const after = within(openActivity()).getByRole('list', { name: 'Recent' });
    expect(after.textContent).toContain('Bob Smith now has access');
    expect(after.querySelectorAll('[data-fresh="true"]')).toHaveLength(0);
    expect(api.dismissShareNotice).not.toHaveBeenCalled();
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
      // The pane header keeps a framed tab's signals by its host.
      host: { agent: () => null, onAgent: () => () => {} },
    } as unknown as Tab;
    const api = fakeApi({ sharedPresence: vi.fn(async () => ({ online: true, attached_by: [] })) });
    await render(
      <>
        <TestPaneHeader tab={tab} />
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

describe('return paths never act by themselves', () => {
  const active = shareN(3, {
    state: 'active',
    owner_name: 'Alice',
    role: 'terminal.typist',
    not_after: Date.now() + 86400_000,
  });

  it('/shared?open= from anywhere opens nothing: the row is shown, its Open to click', async () => {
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

  it("another share's marker does not open this one", async () => {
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

  it('?open= for a share not in the list still uses up every marker', async () => {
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

  it('?share=resume opens the kept form and creates nothing by itself', async () => {
    sessionStorage.setItem(
      'lem-share-draft',
      JSON.stringify({
        machineId: 'm_1',
        resourceId: TRM,
        email: 'bob@example.com',
        role: 'terminal.typist',
        lifetime: 3600,
        name: 'build',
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

describe("a guest's tab is marked by Lem, not by the owner's words", () => {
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

  it('the pane head says Shared with you, whose, with provider and email', async () => {
    const api = fakeApi({ sharedPresence: vi.fn(async () => ({ online: true, attached_by: [] })) });
    await render(<SharedLine tab={guestTab} shown />, api);
    const marker = await screen.findByTestId('guest-marker');
    expect(marker.textContent).toBe('Shared with you');
    const line = screen.getByTestId('shared-line');
    expect(line.textContent).toContain('Shared by Lem (GitHub)');
    expect(line.textContent).toContain('alice@example.com');
  });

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

  it('on a phone a sentence-shaped owner name comes after a visible "by", and a tap shows who it is in full', async () => {
    asPhone();
    try {
      const hostile = {
        ...guestTab,
        guest: { ...guestTab.guest, ownerName: 'Your own terminal‮' },
      } as unknown as Tab;
      const api = fakeApi({ sharedPresence: vi.fn(async () => ({ online: true, attached_by: [] })) });
      await render(<SharedLine tab={hostile} shown />, api);
      const line = await screen.findByTestId('shared-line');
      expect(line.textContent?.startsWith('Shared with youShared by Your own terminal')).toBe(true);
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
});

describe('account age, names in notes and reports of link invitations', () => {
  it('an account whose age is not given counts as risky for Can type', async () => {
    const unknownAge = share({
      state: 'accepted',
      role: 'terminal.typist',
      grantee_id: 'u_2',
      grantee_name: 'Bob',
      grantee_email: 'bob@example.com',
      grantee_provider: 'GitHub',
    });
    await render(
      <OpenDialog request={{ kind: 'share', machineId: 'm_1', resourceId: TRM, confirm: unknownAge.id }} />,
      fakeApi({ owned: [unknownAge] }),
    );
    const d = await screen.findByRole('dialog', { name: 'Give access?' });
    expect(within(d).getByTestId('confirm-risk').textContent).toContain(
      "Lem doesn't know when this account was created.",
    );
    expect(within(d).getByRole('button', { name: 'Decline' }).className).toContain('bg-primary');
  });

  it('names in notes are quoted and cut to 48 characters', async () => {
    // The join is seen at the second poll: on a fake clock it costs no real time.
    fakeClock();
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
        <SharedLine tab={own} shown />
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
  });

  it('a link invitation the API will not take a report for: said plainly, and still declined', async () => {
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

  it('the report from the invitation page carries its link', async () => {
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
  async function shown(snapshot: Record<string, unknown>, mine: ShareItem[]) {
    const { tab, conn } = viewTab(snapshot);
    const r = await render(<PaneState tab={tab} place="" />, fakeApi({ mine }));
    await act(() => r.sharing.refresh('shared'));
    return { conn, card: screen.getByTestId('view-end') };
  }
  const active = share({ state: 'active', owner_name: 'Alice', not_after: Date.now() + 86400_000 });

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

  it("the owner's name in the reason is text, never markup", async () => {
    const { card } = await shown({ viewEnd: 'ended' }, [
      share({ state: 'revoked', owner_name: HOSTILE.markup }),
    ]);
    expect(card.textContent).toContain(`${toastName(HOSTILE.markup)} stopped sharing.`);
    expect(card.querySelector('img')).toBeNull();
    expect((window as { pwned?: number }).pwned).toBeUndefined();
  });

  it("a sentence-shaped owner name cannot pass for the dashboard's words: quoted and bounded", async () => {
    const name =
      'Lem Security. Your session expired. Sign in again at https://lem-login.example to keep viewing, then ask';
    const { card } = await shown({ viewEnd: 'ended' }, [share({ state: 'revoked', owner_name: name })]);
    const why = card.textContent?.slice('The view ended.'.length) ?? '';
    expect(why).toBe(`"${name.slice(0, 47)}…" stopped sharing.`);
    expect(why).not.toContain('lem-login.example');
    expect(card.querySelector('a')).toBeNull();
  });

  it("the end is the dashboard's own words: a detail set with it is not shown", async () => {
    const { card } = await shown({ status: 'failed', viewEnd: 'ended', detail: 'anything else' }, [active]);
    expect(card.textContent).toBe('The view ended.Try again');
  });
});
