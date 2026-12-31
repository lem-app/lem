// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverApps, type DiscoveredListener } from '@/api/discover';
import { awaitInventory, OPERATION_TEXT, runOperation, TURN_MS } from '@/api/operations';
import type { AppItem, InventoryItem, MachineSummary, OperationDoc, TerminalItem } from '@/api/types';
import { armedPage, button, press } from '@/test-lock-screens';
import { list, machine, renderSignedIn, terminal } from '@/test-utils';
import { useDialogs, type DialogRequest } from './controller';
import { parsePort } from './AppDialog';

// Only the round trip to the machine is replaced; the documents are real.
vi.mock('@/api/operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
  awaitInventory: vi.fn(async () => true),
}));
// By default the engine is too old for app.discover.
vi.mock('@/api/discover', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/discover')>()),
  discoverApps: vi.fn(async () => ({ kind: 'unsupported' })),
}));
const discovered = vi.mocked(discoverApps);
const ran = vi.mocked(runOperation);
const awaited = vi.mocked(awaitInventory);
const docs = (): OperationDoc[] => ran.mock.calls.map((c) => c[4]);

const ALPHA = machine('m_a', 'alpha');
const BETA = machine('m_b', 'beta');

const NEW_TERMINAL: TerminalItem = {
  ref: { kind: 'terminal', id: 't_new' },
  label: 'build',
  created_at: 1,
  updated_at: 1,
  state: 'running',
  attached: 0,
};
const NEW_APP: AppItem = {
  ref: { kind: 'app', id: 'a_new' },
  label: 'Grafana',
  created_at: 1,
  updated_at: 1,
  upstream: { kind: 'loopback', port: 3000, family: 'v4' },
  published: true,
  reachability: 'reachable',
};

function Open({ request }: { request: DialogRequest }) {
  const { open } = useDialogs();
  useEffect(() => open(request), [open, request]);
  return null;
}

// Beta's list becomes `after` once an operation has run.
function setup(
  request: DialogRequest,
  machines: MachineSummary[],
  after: InventoryItem[] = [],
  before: Record<string, InventoryItem[]> = {},
) {
  let created = false;
  ran.mockImplementation(async (_api, _sig, _op, _m, doc) => {
    created = true;
    return { ok: true, target: doc.kind === 'app.create' ? NEW_APP.ref : NEW_TERMINAL.ref };
  });
  return renderSignedIn(<Open request={request} />, {
    api: {
      machines: async () => ({ machines }),
      resources: async (id: string) => list(id, created && id === 'm_b' ? after : (before[id] ?? [])),
    },
  });
}

beforeEach(() => {
  ran.mockReset();
  discovered.mockReset();
  discovered.mockResolvedValue({ kind: 'unsupported' });
  awaited.mockClear();
  history.replaceState(null, '', '/machines/m_b');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('New terminal', () => {
  it('the name starts as the next free "shell" on the machine chosen, and follows it until typed in', async () => {
    setup({ kind: 'terminal', machineId: 'm_a' }, [ALPHA, BETA], [], {
      m_a: [terminal('t1', 'shell'), terminal('t2', 'Shell 2', { state: 'exited' })],
      m_b: [terminal('t3', 'build')],
    });
    const dialog = await screen.findByRole('dialog', { name: 'New terminal' });
    const name = (await within(dialog).findByLabelText('Name')) as HTMLInputElement;
    await waitFor(() => expect(name.value).toBe('shell 3'));
    const runOn = within(dialog).getByLabelText('Run on');
    fireEvent.change(runOn, { target: { value: 'm_b' } });
    expect(name.value).toBe('shell');
    fireEvent.change(name, { target: { value: 'mine' } });
    fireEvent.change(runOn, { target: { value: 'm_a' } });
    expect(name.value).toBe('mine');
  });

  it('refuses a name another terminal on that machine has, sending nothing; another machine takes it', async () => {
    const { store } = setup({ kind: 'terminal', machineId: 'm_a' }, [ALPHA, BETA], [NEW_TERMINAL], {
      m_a: [terminal('t1', 'build'), terminal('t2', 'build 2', { state: 'stopped' })],
    });
    const dialog = await screen.findByRole('dialog', { name: 'New terminal' });
    const name = (await within(dialog).findByLabelText('Name')) as HTMLInputElement;
    await waitFor(() => expect(store.getSnapshot().loading).toBe(false));
    expect(name.value).toBe('shell');
    fireEvent.change(name, { target: { value: ' Build ' } });
    const said = 'This machine already has a terminal named Build. Try Build 3.';
    expect(await within(dialog).findByText(said)).toBeTruthy();
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(name.getAttribute('aria-describedby')).toBe(within(dialog).getByText(said).id);
    const button = within(dialog).getByRole('button', { name: 'Create terminal' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    const form = dialog.querySelector('form');
    if (form === null) throw new Error('no form');
    fireEvent.submit(form);
    expect(docs()).toEqual([]);
    // A stopped terminal keeps its name.
    fireEvent.change(name, { target: { value: 'build 2' } });
    expect(
      within(dialog).getByText('This machine already has a terminal named build 2. Try build 3.'),
    ).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Run on'), { target: { value: 'm_b' } });
    expect(within(dialog).queryByText(/already has/)).toBeNull();
    expect(name.getAttribute('aria-invalid')).toBe('false');
    fireEvent.click(button);
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()[0]).toMatchObject({ target: { id: 'm_b' }, args: { label: 'build 2' } });
    expect(ran.mock.calls[0]?.[6]).toMatchObject({ turnMs: TURN_MS });
  });

  it('says so while it waits for the allowance, and says how it ended', async () => {
    setup({ kind: 'terminal', machineId: 'm_b' }, [BETA]);
    let end: (e: Error) => void = () => {};
    ran.mockImplementation((_api, _sig, op) => {
      const over = op.actions?.hold();
      return new Promise((_, reject) => {
        end = (e) => {
          over?.();
          reject(e);
        };
      });
    });
    const dialog = await screen.findByRole('dialog', { name: 'New terminal' });
    const note = await within(dialog).findByRole('status');
    expect(note.textContent).toBe('');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create terminal' }));
    await waitFor(() => expect(note.textContent).toContain('Too many requests in the last minute'));
    act(() => end(new Error(OPERATION_TEXT.limited)));
    expect(await within(dialog).findByText(OPERATION_TEXT.limited)).toBeTruthy();
    expect(note.textContent).toBe('');
  });

  it("the machine's list not read yet: nothing is refused", async () => {
    ran.mockResolvedValue({ ok: true, target: NEW_TERMINAL.ref });
    renderSignedIn(<Open request={{ kind: 'terminal', machineId: 'm_a' }} />, {
      api: {
        machines: async () => ({ machines: [ALPHA] }),
        resources: () => new Promise(() => {}),
      },
    });
    const dialog = await screen.findByRole('dialog', { name: 'New terminal' });
    const name = (await within(dialog).findByLabelText('Name')) as HTMLInputElement;
    expect(name.value).toBe('shell');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create terminal' }));
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()[0]).toMatchObject({ args: { label: 'shell' } });
  });
});

describe('Connect an app', () => {
  const fill = async (name: string, port: string) => {
    const dialog = await screen.findByRole('dialog', { name: 'Connect an app' });
    await within(dialog).findByLabelText('Run on');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: name } });
    fireEvent.change(within(dialog).getByLabelText('Loopback port'), { target: { value: port } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect and open' }));
    return dialog;
  };

  it("asks first when another user's program serves the port; yes sends a new document naming it", async () => {
    armedPage();
    const { workspace } = setup({ kind: 'app', machineId: 'm_b' }, [BETA], [NEW_APP]);
    ran.mockResolvedValueOnce({
      ok: false,
      error: {
        code: 'foreign_listener',
        message: 'served by another user',
        retryable: false,
        listener: { uid: 1001, user: 'bob' },
      },
    });
    const dialog = await fill('Grafana', '3000');
    const warning = await within(dialog).findByRole('alert');
    expect(warning.textContent).toContain('Check who serves port 3000');
    expect(warning.textContent).toContain('another user, UID 1001 (bob)');
    expect(warning.textContent).toContain('sends your requests, cookies included, to that program');
    fireEvent.click(button('Connect anyway'), { detail: 2 });
    expect(docs()).toHaveLength(1);
    expect(workspace.open).not.toHaveBeenCalled();
    await press('Connect anyway');
    await waitFor(() => expect(workspace.open).toHaveBeenCalledWith('m_b', 'beta', NEW_APP));
    const [first, second] = docs();
    expect(first).toMatchObject({ args: { label: 'Grafana', port: 3000 } });
    expect(first?.kind === 'app.create' && first.args.listener_uid).toBeUndefined();
    expect(second).toMatchObject({
      kind: 'app.create',
      args: { label: 'Grafana', port: 3000, listener_uid: 1001 },
    });
    expect(second?.key).not.toBe(first?.key);
  });

  it('an unidentified listener is approved as "none"; Back sends nothing', async () => {
    setup({ kind: 'app' }, [ALPHA]);
    ran.mockResolvedValueOnce({
      ok: false,
      error: { code: 'foreign_listener', message: 'x', retryable: false, listener: 'none' },
    });
    const dialog = await fill('fwd', '8080');
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'a program that could not be identified',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Back' }));
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(docs()).toHaveLength(1);
  });
});

describe('Connect an app: found on this machine (app.discover)', () => {
  const VITE: DiscoveredListener = {
    port: 5173,
    addr: '::1',
    foreign: false,
    process: 'node',
    title: 'Vite App',
  };
  const BARE: DiscoveredListener = { port: 8000, addr: '127.0.0.1', foreign: false, process: 'python3' };
  const OLLAMA: DiscoveredListener = {
    port: 11434,
    addr: '127.0.0.1',
    foreign: true,
    uid: 998,
    user: 'ollama',
  };
  const listed = (listeners: DiscoveredListener[]) =>
    discovered.mockResolvedValue({ kind: 'listed', discovery: { v: 1, listeners, truncated: false } });

  it('lists the ports; picking one fills the port and name, and app.create carries its address', async () => {
    listed([OLLAMA, VITE, BARE]);
    const { workspace } = setup({ kind: 'app', machineId: 'm_b' }, [BETA], [NEW_APP]);
    const dialog = await screen.findByRole('dialog', { name: 'Connect an app' });
    const list = await within(dialog).findByRole('list', { name: 'Found on this machine' });
    const rows = within(list)
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(rows).toEqual([
      'Vite App · 5173 · node',
      '8000 · python3',
      '11434 · another user: ollamaasks first',
    ]);
    expect(
      within(dialog).getByText(
        'Lem sends one request to each of your own local servers to read its page title.',
      ),
    ).toBeTruthy();
    fireEvent.click(within(list).getByRole('button', { name: /Vite App/ }));
    expect((within(dialog).getByLabelText('Loopback port') as HTMLInputElement).value).toBe('5173');
    expect((within(dialog).getByLabelText('Name') as HTMLInputElement).value).toBe('Vite App');
    expect(
      within(list)
        .getByRole('button', { name: /Vite App/ })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect and open' }));
    await waitFor(() => expect(workspace.open).toHaveBeenCalled());
    expect(docs()).toEqual([
      expect.objectContaining({ kind: 'app.create', args: { label: 'Vite App', port: 5173, addr: '::1' } }),
    ]);
  });

  it('a port typed over a pick is sent without the picked address', async () => {
    listed([VITE]);
    setup({ kind: 'app', machineId: 'm_b' }, [BETA], [NEW_APP]);
    const dialog = await screen.findByRole('dialog', { name: 'Connect an app' });
    const list = await within(dialog).findByRole('list', { name: 'Found on this machine' });
    fireEvent.click(within(list).getByRole('button', { name: /Vite App/ }));
    fireEvent.change(within(dialog).getByLabelText('Loopback port'), { target: { value: '3000' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect and open' }));
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()[0]).toMatchObject({ args: { label: 'Vite App', port: 3000 } });
    expect(docs()[0]?.kind === 'app.create' && docs()[0]?.args).not.toHaveProperty('addr');
  });

  it("other users' ports come after the owner's own, whatever the order they arrive in", async () => {
    const low: DiscoveredListener = { port: 1025, addr: '127.0.0.1', foreign: true, uid: 4242 };
    discovered.mockResolvedValue({
      kind: 'listed',
      discovery: { v: 1, listeners: [low, OLLAMA, BARE, VITE], truncated: true },
    });
    setup({ kind: 'app', machineId: 'm_b' }, [BETA]);
    const dialog = await screen.findByRole('dialog', { name: 'Connect an app' });
    const list = await within(dialog).findByRole('list', { name: 'Found on this machine' });
    expect(
      within(list)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([
      'Vite App · 5173 · node',
      '8000 · python3',
      '1025 · another user: UID 4242asks first',
      '11434 · another user: ollamaasks first',
    ]);
    expect(within(dialog).getByText('Only 200 ports are shown, your own first.')).toBeTruthy();
  });

  it('asks once per open: typing, a re-render or focus never asks again; only Refresh does', async () => {
    listed([VITE]);
    const { store } = setup({ kind: 'app', machineId: 'm_b' }, [BETA]);
    const dialog = await screen.findByRole('dialog', { name: 'Connect an app' });
    await within(dialog).findByRole('list', { name: 'Found on this machine' });
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'web' } });
    fireEvent.change(within(dialog).getByLabelText('Loopback port'), { target: { value: '3000' } });
    await act(async () => {
      await store.reload();
    });
    fireEvent.focus(window);
    fireEvent(document, new Event('visibilitychange'));
    fireEvent.blur(within(dialog).getByLabelText('Name'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(discovered).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(discovered).toHaveBeenCalledTimes(2));
  });

  it('a title is shown as text: markup in it is never rendered', async () => {
    const evil = '<img src=x onerror="window.pwned=1"><a href="https://evil.example">x</a>';
    listed([{ port: 4000, addr: '127.0.0.1', foreign: false, title: evil }]);
    setup({ kind: 'app', machineId: 'm_b' }, [BETA]);
    const dialog = await screen.findByRole('dialog', { name: 'Connect an app' });
    const list = await within(dialog).findByRole('list', { name: 'Found on this machine' });
    expect(list.textContent).toContain(evil);
    expect(list.querySelector('img')).toBeNull();
    expect(list.querySelector('a')).toBeNull();
    expect(dialog.querySelector('[href*="evil.example"]')).toBeNull();
  });

  it("picking another user's port connects through the owner's approval, as typing it does", async () => {
    armedPage();
    listed([OLLAMA]);
    setup({ kind: 'app', machineId: 'm_b' }, [BETA], [NEW_APP]);
    ran.mockResolvedValueOnce({
      ok: false,
      error: {
        code: 'foreign_listener',
        message: 'x',
        retryable: false,
        listener: { uid: 998, user: 'ollama' },
      },
    });
    const dialog = await screen.findByRole('dialog', { name: 'Connect an app' });
    const list = await within(dialog).findByRole('list', { name: 'Found on this machine' });
    fireEvent.click(within(list).getByRole('button', { name: /11434/ }));
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Ollama' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect and open' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'another user, UID 998 (ollama)',
    );
    await press('Connect anyway');
    await waitFor(() => expect(docs()).toHaveLength(2));
    expect(docs()[0]).toMatchObject({ args: { label: 'Ollama', port: 11434, addr: '127.0.0.1' } });
    expect(docs()[1]).toMatchObject({
      args: { label: 'Ollama', port: 11434, addr: '127.0.0.1', listener_uid: 998 },
    });
  });
});

describe('parsePort', () => {
  it('takes 1 to 65535 only', () => {
    expect(parsePort('1')).toBe(1);
    expect(parsePort(' 8080 ')).toBe(8080);
    expect(parsePort('65535')).toBe(65535);
    expect(parsePort('0')).toBeNull();
    expect(parsePort('65536')).toBeNull();
    expect(parsePort('')).toBeNull();
    expect(parsePort('1e3')).toBeNull();
  });
});
