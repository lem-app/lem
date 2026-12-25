// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOperation } from '@/api/operations';
import type { AgentId, MachineSummary, OperationDoc } from '@/api/types';
import { encodeOperation } from '@/api/wire';
import { FakeSessions, aMachine, aSession, aTerminal, listed } from '@/runtime/test-sessions';
import { agentKey } from '@/runtime/persist';
import { AGENT_WAIT_MS, type AgentSession } from '@/runtime/sessions';
import { FULL_NOTICE } from '@/runtime/workspace';
import { fakeWorkspace, list, OpenDialog, renderSignedIn } from '@/test-utils';

vi.mock('@/api/operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
  awaitInventory: vi.fn(async () => true),
}));
const ran = vi.mocked(runOperation);
const docs = () => ran.mock.calls.map((c) => c[4] as Extract<OperationDoc, { kind: 'terminal.create' }>);

const ALPHA = aMachine('alpha');
const STUDIO = aMachine('studio');
const NEW = aTerminal('new', { label: 'shell' });

async function setup(
  sessions: AgentSession[] = [],
  machines: MachineSummary[] = [ALPHA, STUDIO],
  full = false,
  agents: AgentId[] | null = ['claude-code'],
) {
  let made = false;
  ran.mockImplementation(async () => {
    made = true;
    return { ok: true, target: NEW.ref };
  });
  const startAgent = vi.fn();
  const nameAgent = vi.fn();
  const workspace = {
    ...fakeWorkspace(),
    full: () => full,
    snapshot: {
      waiting: 0,
      tabs: machines.map((m) => ({ machineId: m.machine_id, ref: NEW.ref, host: { startAgent, nameAgent } })),
      full: null,
      tiles: null,
    },
  };
  const machinesSay = (alphas: AgentId[] | null) =>
    machines.map((m): Parameters<FakeSessions['set']>[0][number] => [
      m,
      listed(...sessions.filter((s) => s.machine === m)),
      m === ALPHA ? (alphas ?? undefined) : ['claude-code'],
    ]);
  const source = new FakeSessions(machinesSay(agents));
  const say = (alphas: AgentId[]) => act(async () => source.set(machinesSay(alphas)));
  renderSignedIn(<OpenDialog request={{ kind: 'session' }} />, {
    api: {
      machines: async () => ({ machines }),
      resources: async (id: string) => list(id, made ? [NEW] : [aTerminal('old', { label: 'shell' })]),
    },
    lem: { workspace } as never,
    sessions: source,
  });
  const dialog = await screen.findByRole('dialog', { name: 'New session' });
  const message = await within(dialog).findByLabelText<HTMLTextAreaElement>('Message');
  const folder = within(dialog).getByLabelText<HTMLSelectElement>('Folder');
  const button = (name: string) => within(dialog).getByRole<HTMLButtonElement>('button', { name });
  const write = (text: string) => fireEvent.change(message, { target: { value: text } });
  const pick = (value: string) => fireEvent.change(folder, { target: { value } });
  const path = (value: string) =>
    fireEvent.change(within(dialog).getByLabelText('Folder path'), { target: { value } });
  const press = (name: string) => act(async () => void fireEvent.click(button(name)));
  return { dialog, message, folder, button, write, pick, path, press, say, startAgent, nameAgent, workspace };
}

beforeEach(() => {
  ran.mockReset();
  localStorage.clear();
  history.replaceState(null, '', '/');
});
afterEach(cleanup);

describe('New session', () => {
  it('makes a terminal in the folder and hands its frame the message, which is in neither', async () => {
    const d = await setup([aSession(ALPHA, 'one', { folder: '/home/u/web', title: 'Fix $(id)' })]);
    expect(d.button('Send').disabled).toBe(true);
    d.write('  Fix the login\r\n$(touch /tmp/x)\u0007 ');
    await d.press('Send');
    expect(docs()).toHaveLength(1);
    expect(docs()[0]?.args).toEqual({ label: 'shell 2', cols: 80, rows: 24, cwd: '/home/u/web' });
    expect(d.workspace.open).toHaveBeenCalledWith(ALPHA.machine_id, 'alpha', NEW);
    await waitFor(() =>
      expect(d.startAgent.mock.calls).toEqual([['claude-code', 'start', 'Fix the login\n$(touch /tmp/x)']]),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Resume takes no message, and starts in the same folder', async () => {
    const d = await setup([aSession(ALPHA, 'one', { folder: '/srv/api' })]);
    d.write('words');
    expect(d.button('Resume').disabled).toBe(true);
    d.write('');
    await d.press('Resume');
    expect(docs()[0]?.args.cwd).toBe('/srv/api');
    await waitFor(() => expect(d.startAgent.mock.calls).toEqual([['claude-code', 'resume', '']]));
  });

  it('offers the folders of the chosen machine’s sessions, the latest first, and home', async () => {
    const d = await setup([
      aSession(ALPHA, 'a', { folder: '/home/u/web/', since: 1 }),
      aSession(ALPHA, 'b', { folder: '/srv/api', since: 3 }),
      aSession(ALPHA, 'c', { folder: '/home/u/web', since: 2 }),
      aSession(ALPHA, 'd', { folder: `…${'/x'.repeat(200)}`, since: 9 }),
      aSession(ALPHA, 'e', { folder: '', since: 9 }),
      aSession(STUDIO, 'f', { folder: '/srv/studio', since: 9 }),
    ]);
    const offered = () => [...d.folder.options].map((o) => o.value);
    expect(offered()).toEqual(['/srv/api', '/home/u/web', 'home', 'other']);
    expect(d.folder.value).toBe('/srv/api');
    d.pick('/home/u/web');
    fireEvent.change(within(d.dialog).getByLabelText('Machine'), { target: { value: STUDIO.machine_id } });
    expect(offered()).toEqual(['/srv/studio', 'home', 'other']);
    expect(d.folder.value).toBe('/srv/studio');
    d.pick('home');
    d.write('hello');
    await d.press('Send');
    expect(docs()[0]).toMatchObject({ target: { id: STUDIO.machine_id } });
    expect(docs()[0]?.args).not.toHaveProperty('cwd');
  });

  // A path is only ever terminal.create's cwd, exactly as written, or it is refused.
  it.each(['/srv/$(touch x)', '/srv/`id`', '/srv/a b && id', "/srv/it's | id", '/srv/-rf', '/srv/--resume'])(
    'the folder %s goes to the machine as it is, and nowhere else',
    async (folder) => {
      const d = await setup();
      d.pick('other');
      d.path(folder);
      d.write('hello');
      await d.press('Send');
      expect(docs()[0]?.args).toEqual({ label: 'shell 2', cols: 80, rows: 24, cwd: folder });
      const doc = docs()[0];
      if (doc === undefined) throw new Error('nothing was sent');
      expect(() => encodeOperation(doc, Date.now())).not.toThrow();
      expect(JSON.stringify(d.startAgent.mock.calls)).toBe('[["claude-code","start","hello"]]');
    },
  );

  it.each([
    '/srv/a;id',
    '/srv/a\u0007id',
    '/srv/a\u202eid',
    '/srv/#a',
    '-rf',
    '--resume',
    '~/web',
    'web',
    '$(id)',
  ])('the folder %j is refused, and nothing is made', async (folder) => {
    const d = await setup();
    d.pick('other');
    d.path(folder);
    d.write('hello');
    expect(d.button('Send').disabled).toBe(true);
    expect(d.button('Resume').disabled).toBe(true);
    fireEvent.keyDown(d.message, { key: 'Enter' });
    expect(ran).not.toHaveBeenCalled();
    expect(within(d.dialog).getByLabelText('Folder path').getAttribute('aria-invalid')).toBe('true');
  });

  it('a session’s folder that no path can be, or that may not be the whole path, is not offered', async () => {
    const d = await setup([
      aSession(ALPHA, 'a', { folder: '/srv/a;id' }),
      aSession(ALPHA, 'b', { folder: '/srv/a\nid' }),
      aSession(ALPHA, 'c', { folder: '-rf' }),
      aSession(ALPHA, 'd', { folder: '$(id)' }),
      aSession(ALPHA, 'e', { folder: '/srv/a b' }),
    ]);
    expect([...d.folder.options].map((o) => o.value)).toEqual(['home', 'other']);
  });

  it('Enter sends; Shift+Enter, and one that ends a composition, do not', async () => {
    const d = await setup();
    d.write('hello');
    fireEvent.keyDown(d.message, { key: 'Enter', shiftKey: true });
    expect(ran).not.toHaveBeenCalled();
    // The Enter that ends a composition, as Chromium and Firefox say it, and Safari.
    fireEvent.keyDown(d.message, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(d.message, { key: 'Enter', keyCode: 229 });
    expect(ran).not.toHaveBeenCalled();
    await act(async () => void fireEvent.keyDown(d.message, { key: 'Enter' }));
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('what the machine refuses is said, with the message still there', async () => {
    const d = await setup();
    ran.mockResolvedValue({
      ok: false,
      error: { code: 'invalid_argument', message: "cwd is not owned by the engine's user", retryable: false },
    });
    d.pick('other');
    d.path('/nowhere');
    d.write('hello');
    await d.press('Send');
    expect(
      await within(d.dialog).findByText("This folder can't be used. It has to be one of your own on alpha."),
    ).toBeTruthy();
    expect(d.dialog.textContent).not.toContain('cwd');
    expect(d.message.value).toBe('hello');
    expect(d.startAgent).not.toHaveBeenCalled();
  });

  it('with no room for a pane, or too long a message, or too old a machine, nothing is made', async () => {
    const d = await setup([], [ALPHA], true);
    d.write('hello');
    await d.press('Send');
    expect(within(d.dialog).getByText(FULL_NOTICE)).toBeTruthy();
    d.write('é'.repeat(16_385));
    expect(d.button('Send').disabled).toBe(true);
    cleanup();
    const old = await setup([], [aMachine('old', { engine_version: 'v0.2.4' })]);
    old.write('hello');
    expect(old.button('Send').disabled).toBe(true);
    expect(within(old.dialog).getByText('old needs Lem Engine v0.3.0 or newer.')).toBeTruthy();
    expect(ran).not.toHaveBeenCalled();
  });

  const picker = (dialog: HTMLElement) => within(dialog).queryByLabelText<HTMLSelectElement>('Agent');

  it('one agent: there is nothing to pick, and that one starts', async () => {
    for (const [agents, agent, short] of [
      [['claude-code'], 'claude-code', 'Claude'],
      [['opencode'], 'opencode', 'OpenCode'],
    ] as const) {
      const d = await setup([], [ALPHA], false, [...agents]);
      expect(picker(d.dialog)).toBeNull();
      expect(d.message.placeholder).toBe(`Message ${short}`);
      d.write('hello');
      await d.press('Send');
      await waitFor(() => expect(d.startAgent.mock.calls).toEqual([[agent, 'start', 'hello']]));
      cleanup();
    }
  });

  it('of several, the one last used on this device is picked, else Claude Code; the terminal is named the same', async () => {
    const both: AgentId[] = ['claude-code', 'opencode'];
    const first = await setup([], [ALPHA, STUDIO], false, both);
    const pick = () => picker(first.dialog) as HTMLSelectElement;
    expect([...pick().options].map((o) => [o.value, o.text])).toEqual([
      ['claude-code', 'Claude Code'],
      ['opencode', 'OpenCode'],
    ]);
    expect(pick().value).toBe('claude-code');
    fireEvent.change(pick(), { target: { value: 'opencode' } });
    expect(first.message.placeholder).toBe('Message OpenCode');
    const machine = within(first.dialog).getByLabelText('Machine');
    fireEvent.change(machine, { target: { value: STUDIO.machine_id } });
    expect(picker(first.dialog)).toBeNull();
    expect(first.message.placeholder).toBe('Message Claude');
    fireEvent.change(machine, { target: { value: ALPHA.machine_id } });
    expect(pick().value).toBe('opencode');
    await first.press('Resume');
    await waitFor(() => expect(first.startAgent.mock.calls).toEqual([['opencode', 'resume', '']]));
    expect(docs()[0]?.args).toEqual({ label: 'shell 2', cols: 80, rows: 24 });
    cleanup();
    const second = await setup([], [ALPHA], false, both);
    expect(picker(second.dialog)?.value).toBe('opencode');
  });

  const last = () => localStorage.getItem(agentKey('u_1'));
  const remembers = (agent: AgentId) => localStorage.setItem(agentKey('u_1'), agent);

  it('a machine that has not said which it has: all are offered, and none is started before it does', async () => {
    remembers('opencode');
    const d = await setup([], [ALPHA], false, null);
    expect([...(picker(d.dialog)?.options ?? [])].map((o) => o.value)).toEqual(['claude-code', 'opencode']);
    expect(picker(d.dialog)?.value).toBe('opencode');
    d.write('hello');
    await d.press('Send');
    await waitFor(() => expect(d.workspace.open).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(d.startAgent.mock.calls).toEqual([[null, 'start', 'hello']]);
    expect(d.nameAgent).not.toHaveBeenCalled();
    await d.say(['claude-code', 'opencode']);
    expect(d.nameAgent.mock.calls).toEqual([['opencode']]);
    expect(d.startAgent).toHaveBeenCalledTimes(1);
    expect(last()).toBe('opencode');
  });

  it.each([
    [null, ['opencode'], 'opencode'],
    ['opencode', ['claude-code'], 'claude-code'],
  ] as const)('with %j last used, a machine that then says %j starts that', async (was, says, agent) => {
    if (was !== null) remembers(was);
    const d = await setup([], [ALPHA], false, null);
    await d.press('Resume');
    await d.say([...says]);
    await waitFor(() => expect(d.nameAgent.mock.calls).toEqual([[agent]]));
    expect(d.startAgent.mock.calls).toEqual([[null, 'resume', '']]);
    expect(last()).toBe(was);
  });

  it.each([
    [null, 'claude-code'],
    ['opencode', 'opencode'],
  ] as const)('with %j last used, a machine that never says starts %s after a while', async (was, agent) => {
    if (was !== null) remembers(was);
    const d = await setup([], [ALPHA], false, null);
    vi.useFakeTimers();
    try {
      await d.press('Resume');
      await act(async () => void (await vi.advanceTimersByTimeAsync(AGENT_WAIT_MS - 1)));
      expect(d.startAgent.mock.calls).toEqual([[null, 'resume', '']]);
      expect(d.nameAgent).not.toHaveBeenCalled();
      await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
      expect(d.nameAgent.mock.calls).toEqual([[agent]]);
      const other = agent === 'opencode' ? 'claude-code' : 'opencode';
      await d.say([other]);
      expect(d.nameAgent.mock.calls).toEqual([[agent], [other]]);
      await d.say([agent]);
      expect(d.nameAgent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('what the machine says while the dialog is open is what is offered', async () => {
    const d = await setup([], [ALPHA], false, null);
    expect(picker(d.dialog)).not.toBeNull();
    await d.say(['opencode']);
    expect(picker(d.dialog)).toBeNull();
    expect(d.message.placeholder).toBe('Message OpenCode');
  });

  it('one picked before the machine has said starts at once, and is the one last used', async () => {
    const d = await setup([], [ALPHA], false, null);
    fireEvent.change(picker(d.dialog) as HTMLSelectElement, { target: { value: 'opencode' } });
    await d.press('Resume');
    await waitFor(() => expect(d.startAgent.mock.calls).toEqual([['opencode', 'resume', '']]));
    expect(last()).toBe('opencode');
  });

  it('a machine with one agent leaves the one last used as it was', async () => {
    remembers('opencode');
    const d = await setup([], [ALPHA], false, ['claude-code']);
    await d.press('Resume');
    await waitFor(() => expect(d.startAgent.mock.calls).toEqual([['claude-code', 'resume', '']]));
    expect(last()).toBe('opencode');
  });

  it('is not there with the Agent view off', async () => {
    await act(async () => {
      renderSignedIn(<OpenDialog request={{ kind: 'session' }} />, {
        api: { machines: async () => ({ machines: [ALPHA] }), resources: async (id: string) => list(id, []) },
      });
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
