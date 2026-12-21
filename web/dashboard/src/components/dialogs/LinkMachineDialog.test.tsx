// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import {
  decodeBase64Url,
  encodeBase64Url,
  encodeStr16,
  humanFingerprint,
} from '@lem/runtime/lem-protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import type { LinkHello } from '@/api/types';
import { ascii, concat, sha256 } from '@/device/codec';
import { Device } from '@/device/device';
import { linkKeys, seal } from '@/device/link';
import { MemoryDeviceStore } from '@/device/store';
import { fakeWorkspace, OpenDialog, renderSignedIn } from '@/test-utils';

afterEach(cleanup);

// What a machine running the shown line sends: its key, id and version, and its own name, under
// the line's secret.
async function machineHello(
  command: string,
  hostname: string,
): Promise<{ hello: LinkHello; pub: Uint8Array }> {
  const token = decodeBase64Url(command.replace('lem approve lem1_', ''));
  const rid = token.slice(0, 16);
  const k = await linkKeys(rid, token.slice(16));
  const pub = new Uint8Array(32).fill(0x5a);
  const keys = concat([pub, encodeStr16('m_1'), Uint8Array.of(0, 0, 0, 1)]);
  const sealed = await seal(
    k,
    'responder',
    rid,
    new TextEncoder().encode(JSON.stringify({ hostname, km: 'A'.repeat(43) })),
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      k.mac,
      concat([ascii('lem-link-v1 responder'), rid, encodeStr16('machine'), keys, await sha256(sealed)]),
    ),
  );
  return {
    hello: {
      kind: 'machine',
      keys: encodeBase64Url(keys),
      mac: encodeBase64Url(mac),
      sealed: encodeBase64Url(sealed),
    },
    pub,
  };
}

describe('LinkMachineDialog', () => {
  it('shows the line and this browser, then the machine by its own name; closing retries its panes', async () => {
    const store = new MemoryDeviceStore();
    const device = new Device('u_1', store, { suffix: 'u.lem.test', locks: null, name: 'Firefox on Linux' });
    let hello: LinkHello | null = null;
    const replies: string[] = [];
    const api: Partial<Api> = {
      openLink: vi.fn(async () => {}),
      linkHello: vi.fn(async () => hello),
      replyLink: vi.fn(async (_rid: string, mac: string) => {
        replies.push(mac);
      }),
    };
    const workspace = { ...fakeWorkspace(), device, linked: vi.fn() };
    renderSignedIn(<OpenDialog request={{ kind: 'link-machine', machineId: 'm_1' }} />, {
      api,
      lem: { workspace } as never,
    });
    expect(await screen.findByRole('heading', { name: 'Link this machine' })).toBeTruthy();
    const line = await screen.findByText(/^lem approve lem1_/);
    const id = await device.identity();
    await waitFor(() =>
      expect(screen.getByTestId('this-browser').textContent).toBe(
        `This browser: Firefox on Linux · ${id.fingerprint}`,
      ),
    );
    expect(screen.getByRole('button', { name: 'Copy command' })).toBeTruthy();
    // The terminal asks nothing: the fingerprint is only shown, to compare with what it prints.
    expect(screen.queryByText(/type this browser's fingerprint/)).toBeNull();
    expect(screen.getAllByText(id.fingerprint)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Copy fingerprint' })).toBeNull();
    const made = await machineHello(line.textContent ?? '', 'build<b>box</b>');
    hello = made.hello;
    await waitFor(() => expect(replies).toHaveLength(1), { timeout: 3000 });
    // The machine's own name, as text.
    expect(await screen.findByText('build<b>box</b>')).toBeTruthy();
    expect(screen.getByText(/The terminal shows the browser it linked/)).toBeTruthy();
    expect(screen.getByTestId('this-browser').textContent).toBe(
      `This browser: Firefox on Linux · ${id.fingerprint}`,
    );
    expect(await device.pin('m_1')).toEqual({
      pub: encodeBase64Url(made.pub),
      key_version: 1,
      hostname: 'build<b>box</b>',
      km: 'A'.repeat(43),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(workspace.linked).toHaveBeenCalledWith('m_1');
  });

  it('the line run on another machine: nothing pinned, no reply, and it says so', async () => {
    const store = new MemoryDeviceStore();
    const device = new Device('u_1', store, { suffix: 'u.lem.test', locks: null, name: 'Firefox on Linux' });
    let hello: LinkHello | null = null;
    const replyLink = vi.fn(async () => {});
    const api: Partial<Api> = {
      openLink: vi.fn(async () => {}),
      linkHello: vi.fn(async () => hello),
      replyLink,
    };
    const workspace = { ...fakeWorkspace(), device, linked: vi.fn() };
    renderSignedIn(<OpenDialog request={{ kind: 'link-machine', machineId: 'm_2' }} />, {
      api,
      lem: { workspace } as never,
    });
    const line = await screen.findByText(/^lem approve lem1_/);
    hello = (await machineHello(line.textContent ?? '', 'other-box')).hello;
    expect(await screen.findByText(/run on another machine/, undefined, { timeout: 3000 })).toBeTruthy();
    expect(replyLink).not.toHaveBeenCalled();
    expect(await device.pin('m_1')).toBeNull();
    expect(store.pinned.size).toBe(0);
  });

  it('a machine whose key is changing: both keys shown, nothing pinned or sent until the person replaces it', async () => {
    const store = new MemoryDeviceStore();
    const device = new Device('u_1', store, { suffix: 'u.lem.test', locks: null, name: 'Firefox on Linux' });
    const old = { pub: encodeBase64Url(new Uint8Array(32).fill(7)), key_version: 1, hostname: 'old-box' };
    await device.setPin('m_1', old);
    let hello: LinkHello | null = null;
    const replyLink = vi.fn(async () => {});
    const api: Partial<Api> = {
      openLink: vi.fn(async () => {}),
      linkHello: vi.fn(async () => hello),
      replyLink,
    };
    const workspace = { ...fakeWorkspace(), device, linked: vi.fn() };
    renderSignedIn(<OpenDialog request={{ kind: 'link-machine', machineId: 'm_1' }} />, {
      api,
      lem: { workspace } as never,
    });
    const line = await screen.findByText(/^lem approve lem1_/);
    const made = await machineHello(line.textContent ?? '', 'new-box');
    hello = made.hello;
    const shown = await screen.findByTestId('link-change', undefined, { timeout: 3000 });
    expect(shown.textContent).toContain("This machine's key is changing.");
    expect(shown.textContent).toContain(`old-box: ${await humanFingerprint(new Uint8Array(32).fill(7))}`);
    expect(shown.textContent).toContain(`new-box: ${await humanFingerprint(made.pub)}`);
    expect(replyLink).not.toHaveBeenCalled();
    expect(await device.pin('m_1')).toEqual(old);
    fireEvent.click(screen.getByRole('button', { name: 'Replace the key' }));
    await waitFor(() => expect(replyLink).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(await device.pin('m_1')).toEqual({
      pub: encodeBase64Url(made.pub),
      key_version: 1,
      hostname: 'new-box',
      km: 'A'.repeat(43),
    });
  });
});
