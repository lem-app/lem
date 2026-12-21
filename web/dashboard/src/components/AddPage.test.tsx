// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { encodeBase64Url, humanFingerprint } from '@lem/runtime/lem-protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { LinkHello } from '@/api/types';
import { Device } from '@/device/device';
import { MemoryDeviceStore } from '@/device/store';
import { deviceVectors, fromHex } from '@/test-device';
import { fakeWorkspace, machine, renderSignedIn } from '@/test-utils';
import { ENROL_TEXT } from '@/device/link';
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

const NEW = 'm_01JZ0000000000000000000000';
// The names sit in <bdi>, which jsdom spaces apart as it would a block.
const ASKED = /^Add ?build-box ?to ?ada@lem\.test ?\?$/;

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

function page(
  opts: {
    claim?: ProblemError;
    claimed?: { machine_id: string; key_version: number };
    reply?: Error;
    machines?: ReturnType<typeof machine>[];
    pinned?: [string, string];
    stored?: boolean;
  } = {},
) {
  if (opts.stored !== false) sessionStorage.setItem('lem.add', VALUE);
  const store = new MemoryDeviceStore();
  if (opts.pinned !== undefined) {
    const [id, hostname] = opts.pinned;
    store.pinned.set(
      'u_1',
      new Map([[id, { pub: encodeBase64Url(new Uint8Array(32).fill(1)), key_version: 1, hostname }]]),
    );
  }
  const device = new Device('u_1', store, {
    suffix: 'u.lem.test',
    locks: null,
    name: 'Firefox on Linux',
  });
  const claimLink = vi.fn(async (_rid: string, _tenant: string, alias: string) => {
    if (opts.claim !== undefined) throw opts.claim;
    return { machine_id: NEW, key_version: 1, ...opts.claimed, alias };
  });
  const replyLink = vi.fn(async () => {
    if (opts.reply !== undefined) throw opts.reply;
  });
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
    const heading = await screen.findByRole('heading', { name: ASKED });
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
    expect(await p.device.pin(NEW)).toMatchObject({ key_version: 1, hostname: 'build-box' });
    expect(screen.getByRole('button', { name: 'Open machine' })).toBeTruthy();
    expect(screen.queryByTestId('add-fingerprint')).toBeNull();
    // Used: the tab keeps no secret.
    await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
  });

  it('a machine another account added first: said so, without saying who', async () => {
    page({ claim: problem(409, 'conflict') });
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
    const said = await screen.findByText(/was already added to Lem\./);
    expect(said.textContent).toBe('build-box was already added to Lem.');
    await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
  });

  it('a link that expired or was used: a new one is asked for', async () => {
    page({ claim: problem(404, 'not_found') });
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
    expect(await screen.findByText(ADD_TEXT.expired)).toBeTruthy();
    await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
  });

  // Every end but added: the link opens nothing more, and the tab keeps no secret.
  const failures: [string, Parameters<typeof page>[0], string | RegExp][] = [
    ['a claim the control plane fails', { claim: problem(500, 'internal' as never) }, ENROL_TEXT.failed],
    ['an answer that could not be sent', { reply: new Error('down') }, ENROL_TEXT.replyFailed],
    ['a claim of no new machine', { claimed: { machine_id: NEW, key_version: 2 } }, ADD_TEXT.bad],
  ];
  for (const [what, opts, text] of failures) {
    it(`${what}: said so, and the link is forgotten`, async () => {
      page(opts);
      fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
      expect(await screen.findByText(text)).toBeTruthy();
      await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
    });
  }

  it('a machine named as one the account has is shown with its key fingerprint', async () => {
    page({ pinned: ['m_01JY0000000000000000000000', 'BUILD-BOX'] });
    await screen.findByRole('heading', { name: ASKED });
    const fp = await screen.findByTestId('add-fingerprint');
    expect(fp.textContent).toBe(await humanFingerprint(fromHex(E.keys_hex).slice(0, 32)));
    expect(screen.getByText('build-box').tagName).toBe('BDI');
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
    await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
  });
});
