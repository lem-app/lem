// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { encodeBase64Url, humanFingerprint } from '@lem/runtime/lem-protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { LinkHello } from '@/api/types';
import { leavePage } from '@/lib/sharing';
import { ENROL_TEXT } from '@/machine/link';
import { LockStop } from '@/lock/keeper';
import { fakeLock, type FakeLock } from '@/test-lock';
import { at, known } from '@/test-lock-screens';
import { fromHex, must, sealedVectors } from '@/test-machine';
import { ARM_MS } from '@/lib/arming';
import { fakeWorkspace, machine, renderSignedIn } from '@/test-utils';
import { ASK_AGAIN_MS, NEW_TEXT, NewLocked, SLOW_MS } from '@/components/dialogs/AddMachineDialog';
import { UNTOLD } from '@/components/lock/standing';
import { AddPage, ADD_TEXT } from './AddPage';

const L = sealedVectors.link;
const E = L.shown;
const VALUE = must(E.link).split('#k=')[1] ?? '';
const b64 = (h: string) => encodeBase64Url(fromHex(h));
const HELLO: LinkHello = {
  kind: 'machine',
  keys: b64(L.keys_hex),
  mac: b64(E.hello_mac_hex),
  sealed: b64(E.hello_sealed_hex),
};

const NEW = 'm_01JZ0000000000000000000000';
const press = (el: HTMLElement) => {
  fireEvent.pointerDown(el);
  fireEvent.click(el, { detail: 1 });
};
// The names sit in <bdi>, which jsdom spaces apart as it would a block.
const ASKED = /^Add ?build-box ?to ?ada@lem\.test ?\?$/;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

function page(
  opts: {
    claim?: ProblemError;
    claimed?: { machine_id: string; key_version: number };
    reply?: Error;
    machines?: ReturnType<typeof machine>[];
    stored?: boolean;
    lock?: FakeLock;
    fresh?: boolean;
  } = {},
) {
  if (opts.stored !== false) sessionStorage.setItem('lem.add', VALUE);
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
      lock: opts.lock ?? fakeLock(),
      workspace: fakeWorkspace(),
      session: {
        user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada', email: 'ada@lem.test' },
        tenant: { id: 't_1', name: 'Ada' },
        step_up_fresh: opts.fresh ?? true,
      },
    } as never,
  });
  return { claimLink, replyLink, linkHello };
}

const problem = (status: number, code: 'conflict' | 'not_found' | 'reauth_required') =>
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
    expect(screen.getByRole('button', { name: 'Open machine' })).toBeTruthy();
    expect(screen.queryByTestId('add-fingerprint')).toBeNull();
    // Used: the tab keeps no secret.
    await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
  });

  it('without a recent sign-in: says so, and Add signs in again and comes back to the same link', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    const p = page({ fresh: false });
    expect(await screen.findByText("You'll sign in again first.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(to.mock.calls).toEqual([['/auth/step-up?return_to=%2Fadd']]);
    expect(p.claimLink).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('lem.add')).toBe(VALUE);
    cleanup();
    page();
    await screen.findByRole('heading', { name: ASKED });
    expect(screen.queryByText("You'll sign in again first.")).toBeNull();
    to.mockRestore();
  });

  it('refused for want of a recent sign-in: the same way back', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    page({ claim: problem(401, 'reauth_required') });
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
    await waitFor(() => expect(to.mock.calls).toEqual([['/auth/step-up?return_to=%2Fadd']]));
    expect(sessionStorage.getItem('lem.add')).toBe(VALUE);
    to.mockRestore();
  });

  it('under Lock: sent is not locked, until the machine itself says so', async () => {
    const lock = fakeLock({ state: 'open' });
    lock.forNew = () => ({ id: new Uint8Array(32), head: new Uint8Array(32) });
    page({ lock });
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
    expect(await screen.findByText(NEW_TEXT)).toBeTruthy();
    expect(screen.queryByText('Locked')).toBeNull();
    act(() => lock.show(known({ [NEW]: at('locked') })));
    expect(screen.getByText('Locked')).toBeTruthy();
  });

  it('under Lock: a machine that is slow to start is asked again until it answers, then no more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const lock = fakeLock({ state: 'open' });
      const asks = () => lock.calls.filter((c) => c.what === 'taken').length;
      renderSignedIn(<NewLocked machineId={NEW} />, {
        api: { machines: async () => ({ machines: [] }) },
        lem: { lock },
      });
      expect(asks()).toBe(1);
      await act(async () => void vi.advanceTimersByTime(ASK_AGAIN_MS));
      expect(asks()).toBe(2);
      act(() => lock.show(known({ [NEW]: at('locked') })));
      await act(async () => void vi.advanceTimersByTime(SLOW_MS));
      expect(asks()).toBe(2);
      expect(screen.getByRole('status').textContent).toBe('Locked');
    } finally {
      vi.useRealTimers();
    }
  });

  it('under Lock, not unlocked: asks for the passkey before it adds, and goes on by itself', async () => {
    const lock = fakeLock({ state: 'locked' });
    lock.forNew = () => {
      throw new LockStop('unlock');
    };
    const p = page({ lock });
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
    expect(await screen.findByTestId('unlock-card')).toBeTruthy();
    expect(p.claimLink).not.toHaveBeenCalled();
    lock.forNew = () => ({ id: new Uint8Array(32), head: new Uint8Array(32) });
    act(() => lock.show({ state: 'open' }));
    expect(await screen.findByRole('heading', { name: 'Added build-box' })).toBeTruthy();
    expect(p.replyLink).toHaveBeenCalledTimes(1);
  });

  it('where Lock could not be checked: adds nothing, asks again, and adds without it only when told to', async () => {
    const lock = fakeLock({ offered: true });
    lock.answer('look', async () => {
      throw new LockStop('busy');
    });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const p = page({ lock, machines: [machine('m_a', 'alpha')] });
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
    expect(await screen.findByText(UNTOLD)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    lock.answer('look', async () => 'locked');
    await waitFor(() => expect(lock.calls.filter((c) => c.what === 'look')).toHaveLength(2));
    const without = await screen.findByRole('button', { name: 'Add without Lock' });
    // A press that was meant for the button in this place before.
    press(without);
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(p.claimLink).not.toHaveBeenCalled();
    await waitFor(() => expect(without.getAttribute('aria-disabled')).toBe('false'), { timeout: 2 * ARM_MS });
    press(without);
    expect(await screen.findByRole('heading', { name: 'Added build-box' })).toBeTruthy();
  });

  it('with Lock off nothing is said of it', async () => {
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
    expect(await screen.findByRole('heading', { name: 'Added build-box' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/lock/i);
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
    page({ machines: [machine('m_01JY0000000000000000000000', 'BUILD-BOX')] });
    await screen.findByRole('heading', { name: ASKED });
    const fp = await screen.findByTestId('add-fingerprint');
    expect(fp.textContent).toBe(await humanFingerprint(fromHex(L.keys_hex).slice(0, 32)));
    expect(screen.getByText('build-box').tagName).toBe('BDI');
  });

  it('no secret in this tab: the link is asked for again, and nothing is fetched', async () => {
    const p = page({ stored: false });
    expect(await screen.findByText('Open the link from your terminal again.')).toBeTruthy();
    expect(p.linkHello).not.toHaveBeenCalled();
  });
});
