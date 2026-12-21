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
import type { LinkHello, MachineSummary } from '@/api/types';
import { ascii, concat, sha256 } from '@/device/codec';
import { Device } from '@/device/device';
import { linkKeys, seal } from '@/device/link';
import { MemoryDeviceStore } from '@/device/store';
import { machineReadsEnrolReply, must } from '@/test-device';
import { fakeWorkspace, machine, OpenDialog, renderSignedIn } from '@/test-utils';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const INSTALL = 'curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://app.lem.test';
const NOT_ENROLLED = Uint8Array.of(0, 0, 0, 0, 0, 0);
const NEW = 'm_01JZ0000000000000000000000';
const ENROLLED = concat([encodeStr16('m_old'), Uint8Array.of(0, 0, 0, 1)]);

function tokenOf(line: string): { rid: Uint8Array; secret: Uint8Array } {
  const b = decodeBase64Url(must(/ lem1_([A-Za-z0-9_-]{43})$/.exec(line)?.[1]));
  return { rid: b.slice(0, 16), secret: b.slice(16) };
}

// The machine that ran the line: its key, what it says of its enrollment, and its name, under the
// line's secret.
async function machineHello(line: string, tail: Uint8Array, breakMac = false) {
  const { rid, secret } = tokenOf(line);
  const k = await linkKeys(rid, secret);
  const pub = new Uint8Array(32).fill(0x5a);
  const keys = concat([pub, tail]);
  const sealed = await seal(k, 'responder', rid, new TextEncoder().encode('{"hostname":"build-box"}'));
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      k.mac,
      concat([ascii('lem-link-v1 responder'), rid, encodeStr16('machine'), keys, await sha256(sealed)]),
    ),
  );
  if (breakMac) mac[0] = must(mac[0]) ^ 1;
  const hello: LinkHello = {
    kind: 'machine',
    keys: encodeBase64Url(keys),
    mac: encodeBase64Url(mac),
    sealed: encodeBase64Url(sealed),
  };
  return { hello, pub, keys, k, rid };
}

function setup(opts: { pinned?: [string, string]; listed?: MachineSummary[] } = {}) {
  const store = new MemoryDeviceStore();
  if (opts.pinned !== undefined) {
    const [id, hostname] = opts.pinned;
    const m = new Map([[id, { pub: encodeBase64Url(new Uint8Array(32).fill(1)), key_version: 1, hostname }]]);
    store.pinned.set('u_1', m);
  }
  const device = new Device('u_1', store, { suffix: 'u.lem.test', locks: null, name: 'Firefox on Linux' });
  let hello: LinkHello | null = null;
  const order: string[] = [];
  const replies: { mac: string; sealed: string }[] = [];
  const claimLink = vi.fn(async (_rid: string, tenant: string, alias: string) => {
    order.push(`claim:${tenant}:${alias}`);
    return { machine_id: NEW, key_version: 1, alias };
  });
  const api: Partial<Api> = {
    machines: vi.fn(async () => ({ machines: opts.listed ?? [] })),
    openLink: vi.fn(async () => {
      order.push('open');
    }),
    linkHello: vi.fn(async () => hello),
    claimLink,
    replyLink: vi.fn(async (_rid: string, mac: string, sealed: string) => {
      order.push(`reply:${(await device.pin(NEW)) === null ? 'unpinned' : 'pinned'}`);
      replies.push({ mac, sealed });
    }),
  };
  const workspace = { ...fakeWorkspace(), device };
  renderSignedIn(<OpenDialog request={{ kind: 'add-machine' }} />, {
    api,
    lem: {
      workspace,
      cfg: { installCommand: INSTALL, cpOrigin: 'https://app.lem.test' },
      session: {
        user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
        tenant: { id: 't_1', name: 'Ada' },
        step_up_fresh: true,
      },
    } as never,
  });
  return { device, store, order, replies, claimLink, api, answer: (h: LinkHello) => (hello = h) };
}

describe('AddMachineDialog', () => {
  it('one line to copy; the machine that runs it is claimed, pinned, then sent its enrollment', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const t = setup();
    expect(await screen.findByRole('heading', { name: 'Add machine' })).toBeTruthy();
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    expect(line).toMatch(new RegExp(`^${INSTALL.replaceAll('|', '\\|')} lem1_[A-Za-z0-9_-]{43}$`));
    expect(screen.getByText('Waiting for the machine…')).toBeTruthy();
    // A status, not a button.
    expect(screen.queryByRole('button', { name: /Waiting/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(line));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();

    const m = await machineHello(line, NOT_ENROLLED);
    t.answer(m.hello);
    expect(await screen.findByText('Added to your machines', undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByText('build-box')).toBeTruthy();
    expect(t.order).toEqual(['open', 'claim:t_1:build-box', 'reply:pinned']);
    expect(await t.device.pin(NEW)).toEqual({
      pub: encodeBase64Url(m.pub),
      key_version: 1,
      hostname: 'build-box',
    });
    const reply = must(t.replies[0]);
    const read = await machineReadsEnrolReply(m.k, m.rid, m.keys, {
      mac: decodeBase64Url(reply.mac),
      sealed: decodeBase64Url(reply.sealed),
    });
    // Owner and tenant from the session; id and key version from the claim.
    expect(read?.enrol).toEqual({ machine_id: NEW, key_version: 1, owner: 'u_1', tenant: 't_1' });
    expect(screen.getByRole('button', { name: 'Open machine' })).toBeTruthy();
    // No other machine goes by its name: no fingerprint to tell them apart.
    expect(screen.queryByTestId('added-fingerprint')).toBeNull();
  });

  it('a control carries a label only: nothing is said under the line', async () => {
    setup();
    await screen.findByText(/lem1_/);
    expect(screen.queryByText(/brew install|On a Mac/)).toBeNull();
  });

  it('a machine named as one this browser has pinned is shown with its key fingerprint', async () => {
    const t = setup({ pinned: ['m_01JY0000000000000000000000', 'Build-Box'] });
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    const m = await machineHello(line, NOT_ENROLLED);
    t.answer(m.hello);
    expect(await screen.findByText('Added to your machines', undefined, { timeout: 4000 })).toBeTruthy();
    const fp = await screen.findByTestId('added-fingerprint');
    expect(fp.textContent).toBe(await humanFingerprint(m.pub));
    // The name is isolated from the text around it.
    expect(screen.getByText('build-box').tagName).toBe('BDI');
  });

  it('a machine named as one in the account’s list is shown with its key fingerprint', async () => {
    const t = setup({
      pinned: ['m_01JY0000000000000000000000', 'db'],
      listed: [machine('m_01JX0000000000000000000000', 'build-box')],
    });
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    const m = await machineHello(line, NOT_ENROLLED);
    t.answer(m.hello);
    const fp = await screen.findByTestId('added-fingerprint', undefined, { timeout: 4000 });
    expect(fp.textContent).toBe(await humanFingerprint(m.pub));
  });

  const refused: [string, (line: string) => ReturnType<typeof machineHello>][] = [
    ['a machine already enrolled', (line) => machineHello(line, ENROLLED)],
    ['a MAC that does not check out', (line) => machineHello(line, NOT_ENROLLED, true)],
  ];
  for (const [what, make] of refused) {
    it(`${what}: refused, nothing claimed, pinned or sent`, async () => {
      const t = setup();
      const line = (await screen.findByText(/lem1_/)).textContent ?? '';
      t.answer((await make(line)).hello);
      expect(await screen.findByText(/did not check out/, undefined, { timeout: 4000 })).toBeTruthy();
      expect(t.claimLink).not.toHaveBeenCalled();
      expect(t.store.pinned.size).toBe(0);
      expect(t.replies).toHaveLength(0);
      expect(screen.getByRole('button', { name: 'New line' })).toBeTruthy();
    });
  }
});
