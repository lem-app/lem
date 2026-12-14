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

// Sharing an app against a mocked API: the owner's Share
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
  it('the app share notice (not its other-user line, which needs the pin in the inventory): Can use alone, and what it hands over always above Invite', async () => {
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

  it('a hostile app or machine name is text, never markup', async () => {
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

describe('The guest: an app shared with the user', () => {
  const active = appShare({
    state: 'active',
    owner_id: 'u_owner',
    owner_name: 'Alice',
    grantee_id: 'u_1',
    upstream: { port: 3000, family: 'v4' },
    not_after: Date.now() + 86400_000,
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

  it("the pane says Shared with you, whose, and Can use; it offers nothing of the owner's", async () => {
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
        `${owners} on a guest's pane`,
      ).toBe(false);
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
