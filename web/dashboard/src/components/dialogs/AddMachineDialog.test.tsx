// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { decodeBase64Url, encodeBase64Url, encodeStr16, shortCode } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { LinkHello, MachineSummary } from '@/api/types';
import { ascii, concat, sha256 } from '@/machine/codec';
import { ENROL_TEXT, linkKeys, seal } from '@/machine/link';
import { GAVE_UP } from '@/lib/add-link';
import type { AfterLine } from '@/session/add-press';
import { machineReadsEnrolReply, must } from '@/test-machine';
import { ARM_MS } from '@/lib/arming';
import { UNSURE_TITLE } from '@/components/UnsureCard';
import { LockStop } from '@/lock/keeper';
import { fakeLock, type FakeLock } from '@/test-lock';
import { leavePage } from '@/lib/sharing';
import { backFrom, fakeWorkspace, machine, OpenDialog, renderSignedIn } from '@/test-utils';
import { ADD_MACHINE_RESUME } from './AddMachineDialog';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function pressAdd() {
  const add = await screen.findByRole('button', { name: 'Add' }, { timeout: 4000 });
  await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
  fireEvent.pointerDown(add);
  fireEvent.click(add, { detail: 1 });
}
const field = () => screen.findByLabelText<HTMLInputElement>('Name', undefined, { timeout: 4000 });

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

function setup(
  opts: {
    listed?: MachineSummary[];
    stale?: boolean;
    lock?: FakeLock;
    fails?: () => boolean;
    joins?: () => MachineSummary;
    back?: AfterLine;
    over?: () => boolean;
  } = {},
) {
  let hello: LinkHello | null = null;
  const order: string[] = [];
  const replies: { mac: string; sealed: string }[] = [];
  const claimLink = vi.fn(async (_rid: string, tenant: string, alias: string) => {
    order.push(`claim:${tenant}:${alias}`);
    return { machine_id: NEW, key_version: 1, alias };
  });
  const api: Partial<Api> = {
    machines: vi.fn(async () => {
      if (opts.fails?.() === true) throw new Error('offline');
      return {
        machines: [
          ...(opts.listed ?? []),
          ...(replies.length > 0 ? [opts.joins?.() ?? machine(NEW, 'build-box')] : []),
        ],
      };
    }),
    openLink: vi.fn(async () => {
      if (opts.stale === true)
        throw new ProblemError({ type: 'about:blank', title: 'x', status: 401, code: 'reauth_required' });
      order.push('open');
    }),
    linkHello: vi.fn(async () => {
      if (opts.over?.() === true)
        throw new ProblemError({ type: 'about:blank', title: 'x', status: 404, code: 'not_found' });
      return hello;
    }),
    claimLink,
    replyLink: vi.fn(async (_rid: string, mac: string, sealed: string) => {
      order.push('reply');
      replies.push({ mac, sealed });
    }),
  };
  const workspace = fakeWorkspace();
  renderSignedIn(<OpenDialog request={{ kind: 'add-machine', back: opts.back }} />, {
    api,
    lem: {
      ...(opts.lock === undefined ? {} : { lock: opts.lock }),
      workspace,
      cfg: { installCommand: INSTALL, cpOrigin: 'https://app.lem.test' },
      session: {
        user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
        tenant: { id: 't_1', name: 'Ada' },
        step_up_fresh: true,
      },
    } as never,
  });
  return { order, replies, claimLink, api, answer: (h: LinkHello | null) => (hello = h) };
}

describe('AddMachineDialog', () => {
  it('one line to copy; the machine that runs it is claimed at the press, then sent its enrollment', async () => {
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
    await pressAdd();
    expect(await screen.findByText('Added to your machines', undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByText('build-box')).toBeTruthy();
    expect(t.order).toEqual(['open', 'claim:t_1:build-box', 'reply']);
    const reply = must(t.replies[0]);
    const read = await machineReadsEnrolReply(m.k, m.rid, m.keys, {
      mac: decodeBase64Url(reply.mac),
      sealed: decodeBase64Url(reply.sealed),
    });
    // Owner and tenant from the session; id and key version from the claim.
    expect(read?.enrol).toEqual({ machine_id: NEW, key_version: 1, owner: 'u_1', tenant: 't_1' });
    expect(screen.getByRole('button', { name: 'Open machine' })).toBeTruthy();
    expect(screen.getByTestId('new-up').textContent).toBe('Online');
  });

  it('the machine that ran the line is named here, with the code its terminal shows, and nothing is claimed until Add is pressed', async () => {
    const t = setup();
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    const { hello, pub } = await machineHello(line, NOT_ENROLLED);
    t.answer(hello);
    expect((await field()).value).toBe('build-box');
    expect(screen.getByTestId('add-code').textContent).toBe(await shortCode(pub));
    expect(screen.getByRole('heading', { name: 'Add this machine?' })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(t.order).toEqual(['open']);
    fireEvent.change(await field(), { target: { value: ' Studio ☕ ' } });
    await pressAdd();
    expect(await screen.findByText('Added to your machines', undefined, { timeout: 4000 })).toBeTruthy();
    expect(t.order).toEqual(['open', 'claim:t_1:Studio ☕', 'reply']);
    expect(screen.getByText('Studio ☕')).toBeTruthy();
  });

  it('a press begun as the machine answered adds nothing, and Enter in the name does once it is ready', async () => {
    const t = setup();
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    t.answer((await machineHello(line, NOT_ENROLLED)).hello);
    const input = await field();
    const enter = () => {
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: /^(Add|Not ready yet)$/ }), { detail: 0 });
    };
    input.focus();
    enter();
    expect(t.order).toEqual(['open']);
    await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
    enter();
    expect(await screen.findByText('Added to your machines', undefined, { timeout: 4000 })).toBeTruthy();
  });

  it('where the names in use cannot be read: adds nothing, says so, and reads them again', async () => {
    let down = true;
    const t = setup({ fails: () => down });
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    t.answer((await machineHello(line, NOT_ENROLLED)).hello);
    await field();
    down = false;
    await pressAdd();
    expect(await screen.findByText(ENROL_TEXT.failed)).toBeTruthy();
    expect(t.order).toEqual(['open']);
    await pressAdd();
    expect(await screen.findByText('Added to your machines', undefined, { timeout: 4000 })).toBeTruthy();
  });

  it('where Lock is not settled, a machine is removed over this dialog, and given up there it stays', async () => {
    const lock = fakeLock({ offered: true });
    lock.answer('look', async () => {
      throw new LockStop('old');
    });
    const t = setup({ lock, listed: [machine('m_a', 'atlas', { online: false })] });
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    t.answer((await machineHello(line, NOT_ENROLLED)).hello);
    await pressAdd();
    expect(await screen.findByRole('heading', { name: UNSURE_TITLE })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove atlas' }));
    const over = await screen.findByRole('alertdialog', { name: 'Remove atlas?' });
    fireEvent(over, new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('dialog', { name: UNSURE_TITLE })).toBeTruthy();
    expect(t.order).toEqual(['open']);
  });

  const beside = (dialog: HTMLElement) => {
    fireEvent.pointerDown(dialog);
    fireEvent.click(dialog);
  };

  it('a click beside the dialog closes it until a machine has run the line, and then no more', async () => {
    const lock = fakeLock({ offered: true });
    lock.answer('look', async () => {
      throw new LockStop('old');
    });
    const t = setup({ lock, listed: [machine('m_a', 'atlas', { online: false })] });
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    t.answer((await machineHello(line, NOT_ENROLLED)).hello);
    await field();
    beside(screen.getByRole('dialog', { name: 'Add this machine?' }));
    await pressAdd();
    await screen.findByRole('heading', { name: UNSURE_TITLE });
    beside(screen.getByRole('dialog', { name: UNSURE_TITLE }));
    const asked = screen.getByRole('dialog', { name: UNSURE_TITLE });
    fireEvent(asked, new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    cleanup();
    setup();
    await screen.findByText(/lem1_/);
    beside(screen.getByRole('dialog', { name: 'Add machine' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a click beside the dialog leaves the unlock card, and its line, there', async () => {
    const lock = fakeLock({ state: 'locked' });
    lock.forNew = () => {
      throw new LockStop('unlock');
    };
    const t = setup({ lock });
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    t.answer((await machineHello(line, NOT_ENROLLED)).hello);
    await pressAdd();
    await screen.findByTestId('unlock-card');
    beside(screen.getByRole('dialog'));
    expect(screen.getByTestId('unlock-card')).toBeTruthy();
  });

  it('a new line after a press that came back too late takes neither the press nor the removal', async () => {
    let over = true;
    const lock = fakeLock({ offered: true });
    lock.answer('look', async () => {
      throw new LockStop('old');
    });
    const line = { rid: new Uint8Array(16), secret: new Uint8Array(16) };
    const back: AfterLine = { press: 'goes-on', name: 'studio', remove: 'm_a', line };
    const listed = [machine('m_a', 'atlas', { online: false })];
    const t = setup({ back, lock, listed, over: () => over });
    await screen.findByText('This line expired.');
    over = false;
    fireEvent.click(screen.getByRole('button', { name: 'New line' }));
    const shown = (await screen.findByText(/lem1_/)).textContent ?? '';
    t.answer((await machineHello(shown, NOT_ENROLLED)).hello);
    await field();
    await act(() => new Promise((r) => setTimeout(r, 50))); // wait-ok: proves an absence: nothing goes on by itself
    expect(lock.calls.filter((c) => c.what === 'look')).toHaveLength(0);
    await pressAdd();
    await screen.findByRole('heading', { name: UNSURE_TITLE });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('a new line offers the next machine by its own name, not by the one typed for the last', async () => {
    const t = setup();
    const lineOf = async () => (await screen.findByText(/lem1_/)).textContent ?? '';
    t.claimLink.mockRejectedValueOnce(new Error('down'));
    t.answer((await machineHello(await lineOf(), NOT_ENROLLED)).hello);
    fireEvent.change(await field(), { target: { value: 'studio' } });
    await pressAdd();
    await screen.findByText(ENROL_TEXT.failed);
    t.answer(null);
    fireEvent.click(screen.getByRole('button', { name: 'New line' }));
    t.answer((await machineHello(await lineOf(), NOT_ENROLLED)).hello);
    expect((await field()).value).toBe('build-box');
  });

  it('a new line after one that ran out says nothing of the sign-in that was given up', async () => {
    let over = true;
    const line = { rid: new Uint8Array(16), secret: new Uint8Array(16) };
    const back: AfterLine = { press: 'gave-up', name: 'studio', remove: null, line };
    const t = setup({ back, over: () => over });
    await screen.findByText('This line expired.');
    over = false;
    fireEvent.click(screen.getByRole('button', { name: 'New line' }));
    const shown = (await screen.findByText(/lem1_/)).textContent ?? '';
    t.answer((await machineHello(shown, NOT_ENROLLED)).hello);
    expect((await field()).value).toBe('build-box');
    expect(screen.queryByText(GAVE_UP)).toBeNull();
  });

  it('says where the added machine stands, as the list behind it does', async () => {
    const online = [false, false, true];
    const t = setup({ joins: () => machine(NEW, 'build-box', { online: online.shift() ?? false }) });
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    t.answer((await machineHello(line, NOT_ENROLLED)).hello);
    await pressAdd();
    const up = await screen.findByTestId('new-up', undefined, { timeout: 4000 });
    expect(up.textContent).toBe('Connecting…');
    // Online as it was asked, and gone again by the time the list was read.
    await waitFor(() => expect(online).toEqual([]), { timeout: 4000 });
    await waitFor(() => expect(screen.getByTestId('new-up').textContent).toBe('Offline'));
  });

  it('without a recent sign-in: says so, and the way there comes back to this dialog', async () => {
    setup({ stale: true });
    expect(await screen.findByText('Sign in again to add a machine.')).toBeTruthy();
    expect(screen.queryByText(/lem1_/)).toBeNull();
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    history.replaceState(null, '', '/');
    fireEvent.click(screen.getByRole('button', { name: "Confirm it's you" }));
    expect(backFrom(to.mock.calls[0]?.[0] ?? '')).toBe(`/?${ADD_MACHINE_RESUME}`);
    to.mockRestore();
    history.replaceState(null, '', '/');
  });

  it('a machine named as one in the account’s list, case aside, is offered the next free name', async () => {
    const t = setup({ listed: [machine('m_01JY0000000000000000000000', 'Build-Box')] });
    const line = (await screen.findByText(/lem1_/)).textContent ?? '';
    const m = await machineHello(line, NOT_ENROLLED);
    t.answer(m.hello);
    await pressAdd();
    expect(await screen.findByText('Added to your machines', undefined, { timeout: 4000 })).toBeTruthy();
    // The name is isolated from the text around it.
    expect(screen.getByText('build-box 2').tagName).toBe('BDI');
  });

  const refused: [string, (line: string) => ReturnType<typeof machineHello>][] = [
    ['a machine already enrolled', (line) => machineHello(line, ENROLLED)],
    ['a MAC that does not check out', (line) => machineHello(line, NOT_ENROLLED, true)],
  ];
  for (const [what, make] of refused) {
    it(`${what}: refused, nothing claimed or sent`, async () => {
      const t = setup();
      const line = (await screen.findByText(/lem1_/)).textContent ?? '';
      t.answer((await make(line)).hello);
      expect(await screen.findByText(/did not check out/, undefined, { timeout: 4000 })).toBeTruthy();
      expect(t.claimLink).not.toHaveBeenCalled();
      expect(t.replies).toHaveLength(0);
      expect(screen.getByRole('button', { name: 'New line' })).toBeTruthy();
    });
  }
});
