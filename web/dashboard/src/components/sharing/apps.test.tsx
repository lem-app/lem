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

// Sharing an app (ADR-0013 §11) against a mocked API: the owner's Share
// dialog, its gate and engine checks, giving access, a held app and
// Continue sharing; the guest's Shared with me and Workspace tab; names a
// hostile party picks.

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { ProblemCode, ShareItem } from '@/api/types';
import type { DialogRequest } from '@/components/dialogs/controller';
import { ExitFull, PaneState } from '@/components/workspace/Panes';
import { PresenceStore } from '@/lib/presence-store';
import { SharingStore } from '@/lib/share-store';
import { ToastStore } from '@/lib/toasts';
import { leavePage } from '@/lib/sharing';
import type { Tab } from '@/runtime/workspace';
import { app, list, machine, OpenDialog, renderSignedIn, terminal, TestPaneHeader } from '@/test-utils';
import { HOSTILE, SHR, share, shareN, TRM } from '@/test-sharing';
import { ShareResume } from './OwnerSharing';
import { SharedLine } from './Presence';
import { SharedPage } from './SharedPage';

const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VX';
const GRAFANA = app(APP, 'grafana', 3000);
const LAPTOP = machine('m_1', 'laptop');

const refused = (status: number, code: ProblemCode) =>
  new ProblemError({ type: 'about:blank', title: 'Refused', status, code });

type Fn<K extends keyof Api> = Api[K];
type Fake = {
  [
    K in
      | 'shares'
      | 'shared'
      | 'createShare'
      | 'confirmShare'
      | 'repinShare'
      | 'sharedPresence'
      | 'machinePresence'
  ]: Mock<Fn<K>>;
} & Pick<Api, 'machines' | 'resources'>;

function fakeApi(over: Partial<Api> & { owned?: ShareItem[]; mine?: ShareItem[] } = {}): Fake {
  const { owned = [], mine = [], ...rest } = over;
  const fake: Fake = {
    machines: async () => ({ machines: [LAPTOP] }),
    resources: async (id: string) => list(id, [GRAFANA, terminal(TRM, 'build')]),
    shares: vi.fn<Fn<'shares'>>(async () => ({ shares: owned })),
    shared: vi.fn<Fn<'shared'>>(async () => ({ shares: mine, invitations_total: 0 })),
    createShare: vi.fn<Fn<'createShare'>>(),
    confirmShare: vi.fn<Fn<'confirmShare'>>(),
    repinShare: vi.fn<Fn<'repinShare'>>(),
    sharedPresence: vi.fn<Fn<'sharedPresence'>>(async () => ({ online: true, attached_by: [] })),
    machinePresence: vi.fn<Fn<'machinePresence'>>(async () => ({ online: true, attached_by: [] })),
  };
  return Object.assign(fake, rest);
}

/** Rendered signed in, sharing on; apps shared unless `apps` is false (me.app_sharing). */
async function render(ui: React.ReactNode, api: Fake, apps = true) {
  const sharing = new SharingStore(api as unknown as Api, { on: true, apps });
  await sharing.refresh('owned');
  await sharing.refresh('shared');
  const presence = new PresenceStore(api as unknown as Api, 'u_1');
  const toasts = new ToastStore();
  const r = renderSignedIn(ui, { api: api as unknown as Partial<Api>, sharing, presence, toasts });
  await act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });
  return { ...r, sharing };
}

const shareDialog = (over: Partial<DialogRequest & { kind: 'share' }> = {}): DialogRequest => ({
  kind: 'share',
  machineId: 'm_1',
  resourceId: APP,
  ...over,
});

/** An app share, the owner's (u_1) unless said. */
const appShare = (over: Partial<ShareItem> = {}): ShareItem =>
  share({ resource: APP, resource_label: 'grafana', role: 'app.user', ...over });

function noMarkup(root: HTMLElement) {
  expect(root.querySelector('img')).toBeNull();
  expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
}

beforeEach(() => {
  history.replaceState(null, '', '/');
  sessionStorage.clear();
});
afterEach(cleanup);

describe('Share dialog: an app', () => {
  it('[secure] SA-16 (the notice; not its other-user line, which needs the pin in the inventory): Can use alone, and what it hands over always above Invite', async () => {
    await render(<OpenDialog request={shareDialog()} />, fakeApi());
    const d = await screen.findByRole('dialog', { name: 'Share "grafana"' });
    expect(d.textContent).toContain('App on laptop');
    // No role to pick: the text, not a radio.
    expect(within(d).queryByRole('radio', { name: /Can view|Can type|Can use/ })).toBeNull();
    expect(d.textContent).toContain('Can useCan use this app as you can from laptop.');
    const notice = within(d).getByTestId('app-share-notice');
    expect(notice.textContent).toContain(
      "People you share grafana with can use it as you can from laptop. The app sees their visits as yours, from laptop itself, and Lem can't limit what they do inside it:",
    );
    expect(notice.textContent).toContain(
      'if it has no sign-in of its own, or trusts visits from its own machine (many dev servers, notebooks and admin panels do), they get full use of it;',
    );
    expect(notice.textContent).toContain('some apps let visitors run commands or read files on laptop;');
    expect(notice.textContent).toContain(
      'everyone you share it with uses the same app and can see what it shows.',
    );
    expect(notice.textContent).toContain(
      'Never share it because someone contacted you offering help or support.',
    );
    expect(within(notice).getByTestId('app-share-pause').textContent).toBe(
      "If what serves port 3000 changes, their access pauses until you let it continue. Lem can't check this for an app run by another user or in a container.",
    );
    // Before Invite, by email and by link.
    const invite = within(d).getByRole('button', { name: 'Invite' });
    expect(notice.compareDocumentPosition(invite) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    expect(within(d).getByTestId('app-share-notice')).toBeTruthy();
    // 7 days by default, at most 90.
    const life = within(d).getByLabelText('Access ends after') as HTMLSelectElement;
    expect(life.selectedOptions[0]?.textContent).toBe('7 days');
    expect([...life.options].map((o) => o.textContent).at(-1)).toBe('90 days');
  });

  it('creates an app.user share for the app', async () => {
    const api = fakeApi({
      createShare: vi.fn(async () => ({ share: appShare(), token: 'A'.repeat(43) })),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "grafana"' });
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
    await screen.findByRole('dialog', { name: 'Send this invitation link' });
    expect(api.createShare).toHaveBeenCalledWith({
      machine_id: 'm_1',
      resource: APP,
      role: 'app.user',
      lifetime: 7 * 86400,
    });
  });

  it('[secure] a hostile app or machine name is text, never markup', async () => {
    const api = fakeApi({
      machines: async () => ({ machines: [machine('m_1', HOSTILE.markup)] }),
      resources: async (id: string) => list(id, [app(APP, HOSTILE.markup, 3000)]),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog');
    const notice = await within(d).findByTestId('app-share-notice');
    expect(notice.textContent).toContain(HOSTILE.markup);
    noMarkup(document.body);
  });

  it("where apps aren't shared (no me.app_sharing): says so, and nothing to send", async () => {
    await render(<OpenDialog request={shareDialog()} />, fakeApi(), false);
    const d = await screen.findByRole('dialog', { name: 'Share "grafana"' });
    expect(within(d).getByTestId('apps-unavailable').textContent).toBe(
      "Sharing apps isn't available on this Lem service.",
    );
    expect(within(d).queryByRole('button', { name: 'Invite' })).toBeNull();
    expect(within(d).queryByTestId('app-share-notice')).toBeNull();
  });

  it('an engine older than app sharing: its version, the one needed, and the update; no form', async () => {
    const api = fakeApi({
      machines: async () => ({ machines: [machine('m_1', 'laptop', { engine_version: 'v0.1.8' })] }),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "grafana"' });
    const note = await within(d).findByTestId('engine-outdated');
    expect(note.textContent).toContain(
      'laptop runs Lem Engine v0.1.8. Sharing apps needs v0.1.9 or later. Update it on laptop, then share it:',
    );
    expect(within(d).queryByRole('button', { name: 'Invite' })).toBeNull();
  });

  it('engine_outdated on create: said for apps', async () => {
    const api = fakeApi({ createShare: vi.fn(async () => Promise.reject(refused(409, 'engine_outdated'))) });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "grafana"' });
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
    expect(
      await within(d).findByText(/laptop runs an older Lem Engine that can't share apps\./),
    ).toBeTruthy();
  });

  it('the per-app limit names the app', async () => {
    const owned = Array.from({ length: 10 }, (_, i) =>
      appShare({ id: shareN(i + 1).id, state: 'active', grantee_id: `u_${i + 2}` }),
    );
    const api = fakeApi({
      owned,
      createShare: vi.fn(async () => Promise.reject(refused(429, 'limit_reached'))),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "grafana"' });
    fireEvent.click(within(d).getByRole('button', { name: /Add people/ }));
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
    expect(
      await within(d).findByText(/10 people have this app or are invited to it, the most for one app\./),
    ).toBeTruthy();
  });

  it('the people list: who is in a shared app sees who else is connected', async () => {
    const api = fakeApi({ owned: [appShare({ state: 'active', grantee_id: 'u_2', grantee_name: 'Bob' })] });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "grafana"' });
    expect(d.textContent).toContain('Everyone using a shared app sees who else is connected.');
    expect(d.textContent).toContain('Can use');
  });
});

describe('Give access to an app', () => {
  const accepted = appShare({
    state: 'accepted',
    grantee_id: 'u_bob',
    grantee_name: 'Bob Smith',
    grantee_email: 'bob@example.com',
    grantee_provider: 'GitHub',
    grantee_since: Date.now() - 20 * 86400_000,
  });

  async function confirmDialog(api: Fake) {
    api.shares.mockImplementation(async () => ({ shares: [accepted] }));
    await render(<OpenDialog request={shareDialog({ confirm: accepted.id, signedIn: true })} />, api);
    return screen.findByRole('dialog', { name: 'Give access?' });
  }

  it('says what it gives: use of the app, as the owner, seen by the app as the owner', async () => {
    const d = await confirmDialog(fakeApi());
    expect(within(d).getByTestId('confirm-app-line').textContent).toBe(
      'Bob Smith will be able to use grafana as you can from laptop. The app sees their visits as yours.',
    );
    expect(d.textContent).toContain('Appgrafana');
  });

  it('unavailable: offline, or the app not running', async () => {
    const d = await confirmDialog(
      fakeApi({ confirmShare: vi.fn(async () => Promise.reject(refused(503, 'unavailable'))) }),
    );
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    expect((await within(d).findByTestId('confirm-unavailable')).textContent).toBe(
      "Couldn't finish. laptop is offline, or the app isn't running. Start the app and try again.",
    );
  });

  it('engine_outdated: the update, for apps', async () => {
    const d = await confirmDialog(
      fakeApi({
        machines: async () => ({ machines: [machine('m_1', 'laptop', { engine_version: 'v0.1.7' })] }),
        confirmShare: vi.fn(async () => Promise.reject(refused(409, 'engine_outdated'))),
      }),
    );
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    expect((await within(d).findByTestId('engine-outdated')).textContent).toContain(
      'laptop runs Lem Engine v0.1.7. Sharing apps needs v0.1.9 or later. Update it on laptop, then give access:',
    );
  });
});

describe('A held app: Continue sharing', () => {
  // A share item without upstream: the dialog and the tab say the
  // inventory's port.
  const held = appShare({
    state: 'active',
    grantee_id: 'u_2',
    grantee_name: 'Bob',
    held: 'listener_changed',
  });
  const held2 = { ...held, id: shareN(7).id, grantee_id: 'u_3', grantee_name: 'Carol' };

  async function heldDialog(api: Fake) {
    api.shares.mockImplementation(async () => ({ shares: [held] }));
    await render(<OpenDialog request={shareDialog()} />, api);
    return screen.findByRole('dialog', { name: 'Share "grafana"' });
  }

  it('says why and offers Continue sharing; done, the list is read again', async () => {
    const api = fakeApi({ repinShare: vi.fn(async () => ({ ...held, held: undefined })) });
    const d = await heldDialog(api);
    expect(within(d).getByTestId('share-held').textContent).toBe(
      'Paused for guests: the program on port 3000 changed.',
    );
    const reads = api.shares.mock.calls.length;
    fireEvent.click(within(d).getByRole('button', { name: 'Continue sharing' }));
    await waitFor(() => expect(api.repinShare).toHaveBeenCalledWith(held.id));
    await waitFor(() => expect(api.shares.mock.calls.length).toBeGreaterThan(reads));
  });

  it('reauth_required: straight to the step-up, back to this share', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    history.replaceState(null, '', '/apps');
    const d = await heldDialog(
      fakeApi({ repinShare: vi.fn(async () => Promise.reject(refused(401, 'reauth_required'))) }),
    );
    fireEvent.click(within(d).getByRole('button', { name: 'Continue sharing' }));
    await waitFor(() =>
      expect(to).toHaveBeenCalledWith(
        `/auth/step-up?return_to=${encodeURIComponent(`/apps?repin=${held.id}`)}`,
      ),
    );
    to.mockRestore();
  });

  it.each([
    [409, 'engine_outdated', 'Update Lem Engine on laptop to share apps.'],
    [503, 'unavailable', "laptop is offline, or the app isn't running. Start the app and try again."],
    [409, 'conflict', 'Something changed while you were looking. Try again.'],
  ] as const)('%i %s: %s', async (status, code, text) => {
    const api = fakeApi({ repinShare: vi.fn(async () => Promise.reject(refused(status, code))) });
    const d = await heldDialog(api);
    const reads = api.shares.mock.calls.length;
    fireEvent.click(within(d).getByRole('button', { name: 'Continue sharing' }));
    expect((await within(d).findByTestId('repin-failed')).textContent).toBe(text);
    if (code === 'conflict') expect(api.shares.mock.calls.length).toBeGreaterThan(reads);
  });

  it('conflict, no longer held: nothing to say, and no button', async () => {
    const api = fakeApi({ repinShare: vi.fn(async () => Promise.reject(refused(409, 'conflict'))) });
    const d = await heldDialog(api);
    api.shares.mockImplementation(async () => ({ shares: [{ ...held, held: undefined }] }));
    fireEvent.click(within(d).getByRole('button', { name: 'Continue sharing' }));
    await waitFor(() => expect(within(d).queryByRole('button', { name: 'Continue sharing' })).toBeNull());
    expect(within(d).queryByTestId('repin-failed')).toBeNull();
  });

  it('back from the step-up (?repin=): the Share dialog again, for one more click; nothing continued by itself', async () => {
    history.replaceState(null, '', `/apps?repin=${held.id}`);
    const api = fakeApi({ owned: [held] });
    await render(<ShareResume />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "grafana"' });
    expect(within(d).getByRole('button', { name: 'Continue sharing' })).toBeTruthy();
    expect(api.repinShare).not.toHaveBeenCalled();
    expect(location.search).toBe('');
  });

  const ownTab = (item: unknown = GRAFANA) =>
    ({
      id: 'tab-1',
      seq: 1,
      machineId: 'm_1',
      machineAlias: 'laptop',
      ref: { kind: 'app', id: APP },
      label: 'grafana',
      idle: 'ready',
      item,
      since: 0,
      conn: null,
      host: null,
    }) as unknown as Tab;

  it("the owner's tab: the pause and Continue sharing under the pane head", async () => {
    await render(<SharedLine tab={ownTab()} shown />, fakeApi({ owned: [held] }));
    const owner = await screen.findByTestId('held-owner');
    expect(owner.textContent).toContain('Paused for guests: the program on port 3000 changed.');
    expect(within(owner).getByRole('button', { name: 'Continue sharing' })).toBeTruthy();
    cleanup();
    // No port known: said without one.
    await render(<SharedLine tab={ownTab(null)} shown />, fakeApi({ owned: [held] }));
    expect((await screen.findByTestId('held-owner')).textContent).toContain(
      'Paused for guests: the program serving this app changed.',
    );
  });

  it("several held: the step-up's return names the share that needed it, not one already continued", async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    history.replaceState(null, '', '/workspace');
    const repin = vi.fn(async (id: string) =>
      id === held.id ? { ...held, held: undefined } : Promise.reject(refused(401, 'reauth_required')),
    );
    await render(<SharedLine tab={ownTab()} shown />, fakeApi({ owned: [held, held2], repinShare: repin }));
    const owner = await screen.findByTestId('held-owner');
    fireEvent.click(within(owner).getByRole('button', { name: 'Continue sharing' }));
    await waitFor(() =>
      expect(to).toHaveBeenCalledWith(
        `/auth/step-up?return_to=${encodeURIComponent(`/workspace?repin=${held2.id}`)}`,
      ),
    );
    expect(repin.mock.calls.map((c) => c[0])).toEqual([held.id, held2.id]);
    to.mockRestore();
  });

  it('engine_outdated from an engine that already has app sharing: reconnect, not update', async () => {
    const api = fakeApi({
      machines: async () => ({ machines: [machine('m_1', 'laptop', { engine_version: 'v0.1.9' })] }),
      repinShare: vi.fn(async () => Promise.reject(refused(409, 'engine_outdated'))),
    });
    const d = await heldDialog(api);
    fireEvent.click(within(d).getByRole('button', { name: 'Continue sharing' }));
    expect((await within(d).findByTestId('repin-failed')).textContent).toBe(
      'laptop needs to reconnect before it can share apps. Try again in a moment.',
    );
  });
});

describe('An engine that has app sharing, refused for its session (S3-6)', () => {
  const V9 = async () => ({ machines: [machine('m_1', 'laptop', { engine_version: 'v0.1.9' })] });

  it('give access: reconnect, and Give access stays to try again', async () => {
    const accepted = appShare({ state: 'accepted', grantee_id: 'u_bob', grantee_name: 'Bob' });
    const api = fakeApi({
      machines: V9,
      owned: [accepted],
      confirmShare: vi.fn(async () => Promise.reject(refused(409, 'engine_outdated'))),
    });
    await render(<OpenDialog request={shareDialog({ confirm: accepted.id, signedIn: true })} />, api);
    const d = await screen.findByRole('dialog', { name: 'Give access?' });
    fireEvent.click(within(d).getByRole('button', { name: 'Give access' }));
    const note = await within(d).findByTestId('engine-outdated');
    expect(note.textContent).toBe(
      'laptop needs to reconnect before it can share apps. Try again in a moment.',
    );
    expect(within(note).queryByText('lem update')).toBeNull();
    expect(
      (within(d).getByRole('button', { name: /Give access|Try again/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('create: reconnect', async () => {
    const api = fakeApi({
      machines: V9,
      createShare: vi.fn(async () => Promise.reject(refused(409, 'engine_outdated'))),
    });
    await render(<OpenDialog request={shareDialog()} />, api);
    const d = await screen.findByRole('dialog', { name: 'Share "grafana"' });
    fireEvent.click(within(d).getByRole('radio', { name: 'Create a link' }));
    fireEvent.click(within(d).getByRole('button', { name: 'Create link' }));
    expect(
      await within(d).findByText(
        /laptop needs to reconnect before it can share apps\. Try again in a moment\./,
      ),
    ).toBeTruthy();
  });
});

describe('The invitation to an app (S2-1)', () => {
  it('by email: access straight away only if the app is running; otherwise the owner gives it', async () => {
    const invited = appShare({
      state: 'invited',
      addressed: true,
      owner_name: 'Alice',
      owner_id: 'u_owner',
      grantee_id: undefined,
    });
    await render(<OpenDialog request={{ kind: 'invitation', share: invited }} />, fakeApi());
    const d = await screen.findByRole('dialog', { name: 'Alice wants to share an app with you' });
    expect(within(d).getByTestId('invite-app-access').textContent).toBe(
      'You get access straight away if the app is running. Otherwise Alice gives it to you once it is.',
    );
    expect(d.textContent).toContain('If you accept, Alice sees your name and verified email.');
    expect(d.textContent).not.toContain('as soon as the app is running');
    expect(d.textContent).toContain('App grafana on Alice');
  });
});

describe('The guest: an app shared with the user', () => {
  const active = appShare({
    state: 'active',
    owner_id: 'u_owner',
    owner_name: 'Alice',
    grantee_id: 'u_1',
    upstream: { port: 3000, family: 'v4' },
    not_after: Date.now() + 86400_000,
  });

  it('Shared with me: Can use, its machine, Open', async () => {
    await render(<SharedPage />, fakeApi({ mine: [active] }));
    const row = await screen.findByTestId(`shared-${active.id}`);
    expect(row.textContent).toContain('grafana');
    expect(row.textContent).toContain("Alice's laptop");
    expect(row.textContent).toContain('Can use');
    expect((within(row).getByRole('button', { name: 'Open grafana' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('held: waiting for the owner', async () => {
    await render(<SharedPage />, fakeApi({ mine: [{ ...active, held: 'listener_changed' }] }));
    expect((await screen.findByTestId('shared-held')).textContent).toBe(
      'The app changed. Waiting for Alice to continue sharing.',
    );
  });

  it('without its port (gone from its machine): no Open', async () => {
    await render(<SharedPage />, fakeApi({ mine: [{ ...active, upstream: undefined }] }));
    const row = await screen.findByTestId(`shared-${active.id}`);
    expect((within(row).getByRole('button', { name: 'Open grafana' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(row.textContent).toContain("This app isn't on its machine right now.");
  });

  it('accepted, the owner yet to give access (or update their engine): waiting for them', async () => {
    await render(<SharedPage />, fakeApi({ mine: [{ ...active, state: 'accepted', upstream: undefined }] }));
    const row = await screen.findByTestId(`shared-${active.id}`);
    expect(row.textContent).toContain('Waiting for Alice to give you access');
  });

  it.each([
    ['resource_gone', 'The app no longer exists.'],
    ['lost_on_machine', 'Its machine was reset, or needs a newer Lem Engine.'],
  ] as const)('ended, %s: %s', async (reason, text) => {
    await render(<SharedPage />, fakeApi({ mine: [{ ...active, state: 'ended', end_reason: reason }] }));
    const row = await screen.findByTestId(`shared-${active.id}`);
    expect(row.textContent).toContain(text);
  });

  it('where apps are not shared, an app share is not listed', async () => {
    await render(<SharedPage />, fakeApi({ mine: [active] }), false);
    await waitFor(() => expect(screen.queryByTestId(`shared-${active.id}`)).toBeNull());
    expect(screen.getByText('Nothing is shared with you yet.')).toBeTruthy();
  });

  const guestTab = (over: Record<string, unknown> = {}) =>
    ({
      id: 'tab-1',
      seq: 1,
      machineId: 'm_owner',
      machineAlias: "Alice's laptop",
      ref: { kind: 'app', id: APP },
      label: 'grafana',
      guest: { shareId: active.id, role: 'app.user', ownerName: 'Alice', ownerId: 'u_owner' },
      idle: 'ready',
      item: null,
      since: 0,
      conn: null,
      host: null,
      ...over,
    }) as unknown as Tab;

  it("[secure] the pane says Shared with you, whose, and Can use; it offers nothing of the owner's", async () => {
    await render(<TestPaneHeader tab={guestTab()} />, fakeApi({ mine: [active] }));
    const line = await screen.findByTestId('shared-line');
    expect(within(line).getByTestId('guest-marker').textContent).toBe('Shared with you');
    expect(line.textContent).toContain('Shared by Alice');
    expect(within(line).getByTestId('can-use').textContent).toBe('Can use');
    fireEvent.click(screen.getByRole('button', { name: 'More: grafana' }));
    const items = within(screen.getByRole('menu', { name: 'More: grafana' }))
      .getAllByRole('menuitem')
      .map((e) => e.textContent ?? '');
    for (const owners of ['Rename…', 'Details', 'Share…', 'Stop sharing', 'Open grafana in another tab'])
      expect(
        items.some((t) => t.startsWith(owners)),
        `[secure] ${owners} on a guest's pane`,
      ).toBe(false);
  });

  it('held: the tab says who it waits for', async () => {
    await render(
      <SharedLine tab={guestTab()} shown />,
      fakeApi({ mine: [{ ...active, held: 'listener_changed' }] }),
    );
    expect((await screen.findByTestId('held-guest')).textContent).toBe(
      'The app changed. Waiting for Alice to continue sharing.',
    );
  });

  it('full screen keeps the guest line', async () => {
    await render(<ExitFull tab={guestTab()} onExit={() => {}} />, fakeApi({ mine: [active] }));
    const bar = await screen.findByTestId('guest-bar');
    expect(within(bar).getByTestId('guest-marker').textContent).toBe('Shared with you');
  });

  const closedConn = (detail: string) => {
    const snapshot = { status: 'closed', path: null, transport: 'auto', reconnectsLeft: 3, detail };
    return { subscribe: () => () => {}, snapshot, reconnect: vi.fn(async () => {}) };
  };

  it('ended: why, and Close tab (never Try again)', async () => {
    const over = { ...active, state: 'revoked' as const };
    const r = await render(
      <PaneState
        tab={guestTab({
          idle: null,
          conn: closedConn("You can't open this app right now. It may no longer be shared with you."),
        })}
        place=""
      />,
      fakeApi({ mine: [over] }),
    );
    const card = await screen.findByTestId('app-guest-state');
    expect(card.textContent).toContain('Access ended');
    expect(card.textContent).toContain('"Alice" stopped sharing.');
    expect(within(card).queryByRole('button', { name: 'Try again' })).toBeNull();
    const close = vi.fn();
    (r.workspace as unknown as { close: typeof close }).close = close;
    fireEvent.click(within(card).getByRole('button', { name: 'Close tab' }));
    expect(close).toHaveBeenCalledWith('tab-1');
  });

  it('expired: says so', async () => {
    await render(
      <PaneState
        tab={guestTab({ idle: null, conn: closedConn('Your access to this app ended.') })}
        place=""
      />,
      fakeApi({ mine: [{ ...active, state: 'expired' }] }),
    );
    expect((await screen.findByTestId('app-guest-state')).textContent).toContain('Access expired.');
  });

  it('offline: connects once back, nothing to click', async () => {
    await render(<PaneState tab={guestTab({ idle: 'offline' })} place="" />, fakeApi({ mine: [active] }));
    const card = await screen.findByTestId('app-guest-state');
    expect(card.textContent).toContain("Alice's laptop is offline. grafana connects once it is back.");
    expect(within(card).queryByRole('button')).toBeNull();
  });

  it('refused (limit reached, no longer shared): the words for an app, and Try again', async () => {
    await render(
      <PaneState
        tab={guestTab({
          idle: null,
          conn: closedConn('This app has as many people connected as its owner allows. Try again later.'),
        })}
        place=""
      />,
      fakeApi({ mine: [active] }),
    );
    const card = await screen.findByTestId('app-guest-state');
    expect(card.textContent).toContain(
      'This app has as many people connected as its owner allows. Try again later.',
    );
    expect(within(card).getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});

describe('The gate: no me.app_sharing, no app sharing anywhere', () => {
  it("the app's Details has no Share…; a terminal's still has", async () => {
    await render(
      <OpenDialog request={{ kind: 'resource', machineId: 'm_1', ref: { kind: 'app', id: APP } }} />,
      fakeApi(),
      false,
    );
    const d = await screen.findByRole('dialog');
    await within(d).findByRole('button', { name: /Delete app/ });
    expect(within(d).queryByRole('button', { name: /Share/ })).toBeNull();
    cleanup();
    await render(
      <OpenDialog request={{ kind: 'resource', machineId: 'm_1', ref: { kind: 'app', id: APP } }} />,
      fakeApi(),
    );
    const on = await screen.findByRole('dialog');
    expect(await within(on).findByRole('button', { name: /Share/ })).toBeTruthy();
  });

  it("the owner's app shares are left out of every list", async () => {
    const api = fakeApi({
      owned: [appShare({ state: 'active' }), share({ id: shareN(2).id, state: 'active' })],
    });
    const { sharing } = await render(<div />, api, false);
    const owned = sharing.getSnapshot().owned;
    expect(owned.state === 'ok' && owned.value.map((s) => s.resource)).toEqual([TRM]);
    expect(SHR).toBeTruthy();
  });
});
