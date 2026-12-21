// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import type { LinkHello, LinkReply } from '@/api/types';
import { Device } from '@/device/device';
import { JoinFlow, LinkFlow } from '@/device/link';
import { MemoryDeviceStore } from '@/device/store';
import { fakeWorkspace, OpenDialog, renderSignedIn } from '@/test-utils';
import { must } from '@/test-device';

afterEach(cleanup);

// The control plane's meeting point for one link: one hello and one reply.
function relay() {
  let hello: LinkHello | null = null;
  let reply: LinkReply | null = null;
  const api = {
    openLink: vi.fn(async () => {}),
    linkHello: vi.fn(async () => hello),
    replyLink: vi.fn(async (_: string, mac: string, sealed: string) => {
      reply = { mac, sealed };
    }),
    sendLinkHello: vi.fn(async (_: string, h: LinkHello) => {
      hello = h;
    }),
    linkReply: vi.fn(async () => {
      const r = reply;
      reply = null;
      return r;
    }),
  };
  return api;
}

const PIN = { pub: 'A'.repeat(43), key_version: 1, hostname: 'build-box', km: 'A'.repeat(43) };

describe('AddBrowserDialog', () => {
  it('shows a link, then the new browser by name and fingerprint; adds it only on the press', async () => {
    const api = relay();
    const store = new MemoryDeviceStore();
    const device = new Device('u_1', store, { suffix: 'u.lem.test', locks: null, name: 'Firefox on Linux' });
    await device.identity();
    await device.setPin('m_1', PIN);
    const workspace = { ...fakeWorkspace(), device, linked: vi.fn() };
    renderSignedIn(<OpenDialog request={{ kind: 'add-browser' }} />, {
      api: api as Partial<Api>,
      lem: { workspace } as never,
    });
    expect(await screen.findByRole('heading', { name: 'Add browser' })).toBeTruthy();
    const token = await screen.findByText(/^lem1_/);
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();

    const other = new Device('u_1', new MemoryDeviceStore(), {
      suffix: 'u.lem.test',
      locks: null,
      name: 'Safari on iPhone',
    });
    const join = new JoinFlow(api, other);
    void join.start(token.textContent ?? '');
    const shown = await screen.findByTestId('new-browser', undefined, { timeout: 4000 });
    const fp = (await other.identity()).fingerprint;
    expect(shown.textContent).toContain('Safari on iPhone');
    expect(shown.textContent).toContain(fp);
    expect(must(store.ids.get('u_1')).entries).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Add browser' }));
    expect(await screen.findByText('Added.')).toBeTruthy();
    expect(must(store.ids.get('u_1')).entries).toHaveLength(2);
    await waitFor(() => expect(join.snapshot.s).toBe('joined'), { timeout: 4000 });
    expect(await other.pin('m_1')).toEqual(PIN);
    join.stop();
  });
});

describe('JoinBrowserDialog', () => {
  it('takes a pasted link, shows this browser, and closes once added; the machines then connect', async () => {
    const api = relay();
    const trusted = new Device('u_1', new MemoryDeviceStore(), {
      suffix: 'u.lem.test',
      locks: null,
      name: 'Firefox on Linux',
    });
    await trusted.identity();
    await trusted.setPin('m_1', PIN);
    const shown = new LinkFlow(api, trusted, undefined, { kind: 'browser' });
    await shown.start();
    const w = shown.snapshot;
    if (w.s !== 'waiting') throw new Error(w.s);

    const store = new MemoryDeviceStore();
    const device = new Device('u_1', store, { suffix: 'u.lem.test', locks: null, name: 'Safari on iPhone' });
    const workspace = { ...fakeWorkspace(), device, linked: vi.fn() };
    renderSignedIn(<OpenDialog request={{ kind: 'join-browser', machineId: 'm_1' }} />, {
      api: api as Partial<Api>,
      lem: { workspace } as never,
    });
    expect(await screen.findByRole('heading', { name: 'Use another browser' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Link'), {
      target: { value: `https://lem.example/#add-browser=${w.token}` },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add this browser' }));
    const me = await screen.findByTestId('this-browser', undefined, { timeout: 4000 });
    expect(me.textContent).toContain((await device.identity()).fingerprint);
    await waitFor(() => expect(shown.snapshot.s).toBe('confirm'), { timeout: 4000 });
    await shown.confirm();
    await waitFor(() => expect(workspace.linked).toHaveBeenCalledWith('m_1'), { timeout: 4000 });
    expect(await device.pin('m_1')).toEqual(PIN);
    expect(must(store.ids.get('u_1')).entries).toHaveLength(2);
    shown.stop();
  });

  it('not a link: said so, nothing sent', async () => {
    const api = relay();
    const device = new Device('u_1', new MemoryDeviceStore(), {
      suffix: 'u.lem.test',
      locks: null,
      name: 'Safari on iPhone',
    });
    const workspace = { ...fakeWorkspace(), device, linked: vi.fn() };
    renderSignedIn(<OpenDialog request={{ kind: 'join-browser' }} />, {
      api: api as Partial<Api>,
      lem: { workspace } as never,
    });
    fireEvent.change(await screen.findByLabelText('Link'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add this browser' }));
    expect(await screen.findByText(/not a Lem link/)).toBeTruthy();
    expect(api.sendLinkHello).not.toHaveBeenCalled();
  });
});
