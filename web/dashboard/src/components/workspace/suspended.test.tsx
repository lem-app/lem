// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceView } from '@/components/WorkspaceView';
import type { DashboardConfig } from '@/lib/config';
import { RELAY_CAP } from '@/runtime/caps';
import { Workspaces } from '@/runtime/workspace';
import { list, renderSignedIn } from '@/test-utils';
import { ALPHA, BUILD, CFG, SHELL, fake, open, term } from '@/test-workspace';
import { WorkspaceList } from './WorkspaceList';

// What the workspace gave each connection, by resource: the test speaks for the connection.
const given = vi.hoisted(() => new Map<string, { relay?: () => void }>());

vi.mock('@/runtime/connection', async () => {
  const { FakeConn } = await import('@/test-fake-conn');
  class Conn extends FakeConn {
    usesRelay = false;
    constructor(d: ConstructorParameters<typeof FakeConn>[0] & { relay?: () => void }) {
      super(d);
      given.set(d.resource.ref.id, d);
    }
  }
  return { ResourceConnection: Conn, RESTARTED_TEXT: 'This pane stopped and was restarted' };
});
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

function setup() {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
    panes: true,
  });
  renderSignedIn(
    <>
      <WorkspaceList mount="sidebar" />
      <WorkspaceView visible />
    </>,
    {
      api: {
        machines: async () => ({ machines: [ALPHA] }),
        resources: async (id: string) => list(id, [SHELL, BUILD]),
      },
      lem: { workspace: ws },
    },
  );
  return ws;
}

const card = () => screen.getByTestId('pane-suspended');
const entries = () => [...document.querySelectorAll('[data-ws-entry]')] as HTMLElement[];

beforeEach(() => {
  localStorage.clear();
  given.clear();
  history.replaceState(null, '', '/workspace');
});
afterEach(cleanup);

describe('A suspended pane', () => {
  it('Stopped offers Reload and Suspend; suspended, the pane says so in fixed words with Resume alone, and holds no connection', async () => {
    const ws = setup();
    const t = await open(ws, SHELL);
    act(() => fake(t).set({ status: 'stopped', path: null, detail: 'This pane stopped responding' }));
    const stopped = screen.getByText('This pane stopped responding').closest('div')
      ?.parentElement as HTMLElement;
    expect(
      within(stopped)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Reload', 'Suspend']);

    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));
    expect(fake(t).close).toHaveBeenCalledWith('user');
    expect(ws.snapshot.tabs.find((x) => x.id === t.id)).toMatchObject({ conn: null, host: null });
    const said = within(card()).getByRole('status');
    expect([...said.children].map((p) => p.textContent)).toEqual([
      'Suspended',
      'Suspended to save connections',
    ]);
    // One control, a label only; the words are no part of it.
    expect(
      within(card())
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Resume']);
    expect(said.closest('button')).toBeNull();
    expect(card().getAttribute('data-why')).toBe('asked');
    expect(screen.getByRole('button', { name: 'Connection: shell' }).textContent).toContain('Suspended');

    await act(async () => {
      fireEvent.click(within(card()).getByRole('button', { name: 'Resume' }));
    });
    expect(screen.queryByTestId('pane-suspended')).toBeNull();
    const now = ws.snapshot.tabs.find((x) => x.id === t.id);
    expect(now?.idle).toBeNull();
    expect(now?.conn, 'a connection of its own, not the old one again').not.toBe(t.conn);
  });

  it('the workspace list says Suspended beside the name of a workspace that has one, as words and in its name for a screen reader', async () => {
    const ws = setup();
    const t = await open(ws, SHELL);
    act(() => void ws.newWorkspace());
    await open(ws, BUILD);
    expect(document.querySelector('[data-testid="workspace-suspended"]')).toBeNull();
    act(() => ws.suspend(t.id));
    const [first, second] = entries();
    const mark = within(first as HTMLElement).getByTestId('workspace-suspended');
    expect(mark.textContent).toBe('Suspended');
    expect(mark.tagName).toBe('SPAN');
    // Words on the name's row: no border, no fill, nothing of a control's or a pill's look.
    expect(mark.className).not.toMatch(/\b(border|rounded|bg-|shadow|underline)/);
    expect(
      within(first as HTMLElement)
        .getAllByRole('button')[0]
        ?.getAttribute('aria-label'),
    ).toContain(', Suspended');
    expect(within(second as HTMLElement).queryByTestId('workspace-suspended')).toBeNull();
  });

  it('suspended for the relay: Relay limit reached, why, and Resume, also when shown', async () => {
    const ws = setup();
    const away = await open(ws, SHELL);
    Object.assign(fake(away), { usesRelay: true });
    act(() => void ws.newWorkspace());
    const terms = Array.from({ length: RELAY_CAP }, (_, i) => term(`trm_r${i}`, `r${i}`));
    for (const item of terms) Object.assign(fake(await open(ws, item)), { usesRelay: true });
    // One relayed pane too many, and the last one says it is about to ask the relay.
    act(() => given.get(terms[RELAY_CAP - 1]?.ref.id ?? '')?.relay?.());
    expect(fake(away).close).toHaveBeenCalledWith('user');
    expect(within(entries()[0] as HTMLElement).getByTestId('workspace-suspended').textContent).toBe(
      'Suspended',
    );

    await act(async () => {
      ws.switchTo(ws.snapshot.tiles?.workspaces[0]?.id ?? '');
    });
    expect(card().getAttribute('data-why')).toBe('relay');
    expect([...within(card()).getByRole('status').children].map((p) => p.textContent)).toEqual([
      'Relay limit reached',
      'Other panes are using the relay',
    ]);
    expect(
      within(card())
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Resume']);
    expect(screen.getByRole('button', { name: 'Connection: shell' }).textContent).toContain(
      'Relay limit reached',
    );
    expect(ws.snapshot.tabs.find((x) => x.id === away.id)?.idle, 'shown, it connected by itself').toBe(
      'ready',
    );
  });
});
