// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { LinkHello } from '@/api/types';
import { Device } from '@/device/device';
import { MemoryDeviceStore } from '@/device/store';
import { deviceVectors, fromHex } from '@/test-device';
import { fakeWorkspace, machine, renderSignedIn } from '@/test-utils';
import { AddPage, ADD_TEXT } from './AddPage';

const E = deviceVectors.link.enrolling_machine;
const VALUE = E.link.split('#k=')[1] ?? '';
const b64 = (h: string) => encodeBase64Url(fromHex(h));
const HELLO: LinkHello = {
  kind: 'machine',
  keys: b64(E.keys_hex),
  mac: b64(E.hello_mac_hex),
  sealed: b64(E.hello_sealed_hex),
};

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

function page(
  opts: { claim?: ProblemError; machines?: ReturnType<typeof machine>[]; stored?: boolean } = {},
) {
  if (opts.stored !== false) sessionStorage.setItem('lem.add', VALUE);
  const device = new Device('u_1', new MemoryDeviceStore(), {
    suffix: 'u.lem.test',
    locks: null,
    name: 'Firefox on Linux',
  });
  const claimLink = vi.fn(async (_rid: string, _tenant: string, alias: string) => {
    if (opts.claim !== undefined) throw opts.claim;
    return { machine_id: 'm_new', key_version: 1, alias };
  });
  const replyLink = vi.fn(async () => {});
  const linkHello = vi.fn(async () => HELLO);
  const api: Partial<Api> = {
    machines: vi.fn(async () => ({ machines: opts.machines ?? [] })),
    linkHello,
    claimLink,
    replyLink,
  };
  renderSignedIn(<AddPage />, {
    api,
    lem: {
      workspace: { ...fakeWorkspace(), device },
      session: {
        user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada', email: 'ada@lem.test' },
        tenant: { id: 't_1', name: 'Ada' },
        step_up_fresh: true,
      },
    } as never,
  });
  return { device, claimLink, replyLink, linkHello };
}

const problem = (status: number, code: 'conflict' | 'not_found') =>
  new ProblemError({ type: 'about:blank', title: code, status, code });

describe('AddPage', () => {
  it('names the machine and the account, and adds nothing until Add is pressed', async () => {
    const p = page();
    const heading = await screen.findByRole('heading', { name: 'Add build-box to ada@lem.test?' });
    expect(heading).toBeTruthy();
    // However long it is left open.
    await new Promise((r) => setTimeout(r, 50)); // wait-ok: proves an absence: nothing claims on its own
    expect(p.claimLink).not.toHaveBeenCalled();
    expect(p.replyLink).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('lem.add')).toBe(VALUE);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByRole('heading', { name: 'Added build-box' })).toBeTruthy();
    expect(p.claimLink).toHaveBeenCalledWith(expect.any(String), 't_1', 'build-box');
    expect(p.replyLink).toHaveBeenCalledTimes(1);
    expect(await p.device.pin('m_new')).toMatchObject({ key_version: 1, hostname: 'build-box' });
    expect(screen.getByRole('button', { name: 'Open machine' })).toBeTruthy();
    // Used: the tab keeps no secret.
    await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
  });

  it('a machine another account added first: said so, without saying who', async () => {
    page({ claim: problem(409, 'conflict') });
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
    expect(await screen.findByText('build-box was already added to Lem.')).toBeTruthy();
    await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
  });

  it('a link that expired or was used: a new one is asked for', async () => {
    page({ claim: problem(404, 'not_found') });
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
    expect(await screen.findByText(ADD_TEXT.expired)).toBeTruthy();
  });

  it('no secret in this tab: the link is asked for again, and nothing is fetched', async () => {
    const p = page({ stored: false });
    expect(await screen.findByText('Open the link from your terminal again.')).toBeTruthy();
    expect(p.linkHello).not.toHaveBeenCalled();
  });

  it('a browser off the roster of an account that has machines adds nothing, and fetches no hello', async () => {
    const p = page({ machines: [machine('m_1', 'alpha')] });
    expect(await screen.findByText('This browser is not linked to your account.')).toBeTruthy();
    expect(p.linkHello).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
  });
});
