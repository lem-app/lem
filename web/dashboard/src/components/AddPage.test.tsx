// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { encodeBase64Url, encodeStr16, shortCode } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { LinkHello } from '@/api/types';
import { ascii, concat, sha256 } from '@/machine/codec';
import { ANSWER_MS, ENROL_TEXT, linkKeys, POLL_MS, seal, STARTING_MS } from '@/machine/link';
import { LockStop } from '@/lock/keeper';
import { fakeLock, type FakeLock } from '@/test-lock';
import { at, known } from '@/test-lock-screens';
import { fromHex, must, sealedVectors } from '@/test-machine';
import { ARM_MS } from '@/lib/arming';
import { fakeWorkspace, machine, renderSignedIn } from '@/test-utils';
import { ASK_AGAIN_MS, NEW_TEXT, NewLocked, SLOW_MS } from '@/components/dialogs/AddMachineDialog';
import { UNSURE_TITLE } from '@/components/UnsureCard';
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
const pressAdd = async () => {
  const add = await screen.findByRole('button', { name: 'Add' });
  await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
  press(add);
};
const press = (el: HTMLElement) => {
  fireEvent.pointerDown(el);
  fireEvent.click(el, { detail: 1 });
};
const ASKED = 'Add this machine?';
const field = () => screen.findByLabelText<HTMLInputElement>('Name');
async function helloFrom(hostname: string, keys = fromHex(L.keys_hex)): Promise<LinkHello> {
  const [rid, secret] = [fromHex(L.rid_hex), fromHex(L.secret_hex)];
  const k = await linkKeys(rid, secret, true);
  const sealed = await seal(k, 'responder', rid, new TextEncoder().encode(JSON.stringify({ hostname })));
  const said = [ascii('lem-link-v1 responder'), rid, encodeStr16('machine'), keys, await sha256(sealed)];
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, concat(said)));
  return {
    kind: 'machine',
    keys: encodeBase64Url(keys),
    mac: encodeBase64Url(mac),
    sealed: encodeBase64Url(sealed),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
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
    hello?: LinkHello;
    saved?: string;
    joins?: () => ReturnType<typeof machine>[];
  } = {},
) {
  if (opts.stored !== false) sessionStorage.setItem('lem.add', VALUE);
  const claimLink = vi.fn(async (_rid: string, _tenant: string, alias: string) => {
    if (opts.claim !== undefined) throw opts.claim;
    return { machine_id: NEW, key_version: 1, ...opts.claimed, alias: opts.saved ?? alias };
  });
  const replyLink = vi.fn(async () => {
    if (opts.reply !== undefined) throw opts.reply;
  });
  const linkHello = vi.fn(async () => opts.hello ?? HELLO);
  const revokeMachine = vi.fn(async (id: string) => {
    const at = (opts.machines ?? []).findIndex((m) => m.machine_id === id);
    opts.machines?.splice(at, 1);
  });
  const api: Partial<Api> = {
    machines: vi.fn(async () => {
      const joined = replyLink.mock.calls.length > 0 ? (opts.joins?.() ?? [machine(NEW, 'build-box')]) : [];
      return { machines: [...(opts.machines ?? []), ...joined] };
    }),
    linkHello,
    revokeMachine,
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
        step_up_fresh: true,
      },
    } as never,
  });
  return { claimLink, replyLink, linkHello, revokeMachine };
}

const problem = (status: number, code: 'conflict' | 'not_found') =>
  new ProblemError({ type: 'about:blank', title: code, status, code });

describe('AddPage', () => {
  it('names the machine and the account, and adds nothing until Add is pressed', async () => {
    const p = page();
    expect(await screen.findByRole('heading', { name: ASKED })).toBeTruthy();
    expect((await field()).value).toBe('build-box');
    expect(screen.getByText('ada@lem.test').tagName).toBe('BDI');
    // However long it is left open.
    await new Promise((r) => setTimeout(r, 50)); // wait-ok: proves an absence: nothing claims on its own
    expect(p.claimLink).not.toHaveBeenCalled();
    expect(p.replyLink).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('lem.add')).toBe(VALUE);
    await pressAdd();
    expect(await screen.findByRole('heading', { name: 'Added build-box' })).toBeTruthy();
    expect(p.claimLink).toHaveBeenCalledWith(expect.any(String), 't_1', 'build-box');
    expect(p.replyLink).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Open machine' })).toBeTruthy();
    // Used: the tab keeps no secret.
    await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
  });

  it('under Lock: sent is not locked, until the machine itself says so', async () => {
    const lock = fakeLock({ state: 'open' });
    lock.forNew = () => ({ id: new Uint8Array(32), head: new Uint8Array(32) });
    page({ lock });
    await pressAdd();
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
    await pressAdd();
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
    const p = page({ lock, machines: [machine('m_a', 'alpha')] });
    await pressAdd();
    expect(await screen.findByText(UNSURE_TITLE)).toBeTruthy();
    expect(screen.getByText('Not all of your machines could say.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    lock.answer('look', async () => 'locked');
    await waitFor(() => expect(lock.calls.filter((c) => c.what === 'look')).toHaveLength(2));
    expect(await screen.findByText('Still no answer.')).toBeTruthy();
    const without = screen.getByRole('button', { name: 'Add without Lock' });
    // A press that was meant for the button in this place before.
    press(without);
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(p.claimLink).not.toHaveBeenCalled();
    await waitFor(() => expect(without.getAttribute('aria-disabled')).toBe('false'), { timeout: 2 * ARM_MS });
    press(without);
    expect(await screen.findByRole('heading', { name: 'Added build-box' })).toBeTruthy();
  });

  it('names the machines that could not say, and goes on by itself once the last of them is removed there', async () => {
    const day = 86_400_000;
    const off = (id: string, name: string, days: number) =>
      machine(id, name, { online: false, last_seen: Date.now() - days * day });
    const machines = [off('m_a', 'old-box', 90), off('m_b', 'atlas', 12)];
    const lock = fakeLock({ offered: true });
    lock.answer('look', async (list) => (list.length === 0 ? 'none' : 'silent'));
    const p = page({ lock, machines });
    await screen.findByRole('button', { name: 'Add' });
    vi.setSystemTime(Date.now() + STARTING_MS);
    await pressAdd();
    expect(await screen.findByText('None of your machines is online to say.')).toBeTruthy();
    expect(screen.getByText(/^If Lock is on,/).textContent).toBe(
      'If Lock is on, start one of them first. Added without Lock, this machine opens in any browser signed in to your account.',
    );
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'atlaslast seen 12 d agoRemove',
      'old-boxlast seen 90 d agoRemove',
    ]);
    for (const name of ['old-box', 'atlas']) {
      expect(p.claimLink).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: `Remove ${name}` }));
      const dialog = await screen.findByRole('alertdialog', { name: `Remove ${name}?` });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    }
    expect(p.revokeMachine.mock.calls.map(([id]) => id)).toEqual(['m_a', 'm_b']);
    expect(await screen.findByRole('heading', { name: 'Added build-box' })).toBeTruthy();
  });

  it('Add without Lock takes no press begun as the answer comes in, however long the question stood', async () => {
    const lock = fakeLock({ offered: true });
    let answer = () => {};
    lock.answer('look', async () => {
      throw new LockStop('busy');
    });
    const p = page({ lock });
    await pressAdd();
    const again = await screen.findByRole('button', { name: 'Check again' });
    lock.answer('look', async () => {
      await new Promise<void>((r) => (answer = r));
      throw new LockStop('busy');
    });
    press(again);
    await screen.findByRole('button', { name: 'Checking…' });
    await act(() => vi.advanceTimersByTimeAsync(2 * ARM_MS));
    answer();
    await screen.findByText('Still no answer.');
    press(screen.getByRole('button', { name: 'Add without Lock' }));
    await act(() => new Promise((r) => setTimeout(r, 50))); // wait-ok: proves an absence: nothing is claimed
    expect(p.claimLink).not.toHaveBeenCalled();
  });

  it('a machine whose key changed is verified there, and then the machines are asked again', async () => {
    const lock = fakeLock({ offered: true, machines: known({ m_a: at('changed') }).machines });
    lock.answer('look', async () => 'silent');
    lock.answer('trust', async () => true);
    page({ lock, machines: [machine('m_a', 'atlas')] });
    await screen.findByRole('button', { name: 'Add' });
    vi.setSystemTime(Date.now() + STARTING_MS);
    await pressAdd();
    fireEvent.click(await screen.findByRole('button', { name: 'Verify atlas' }));
    const dialog = screen.getByRole('dialog', { name: 'Verify machine' });
    fireEvent.change(within(dialog).getByLabelText('Machine key'), { target: { value: 'K7QM' } });
    lock.answer('look', async () => 'none');
    const looks = () => lock.calls.filter((c) => c.what === 'look').length;
    const before = looks();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Verify' }));
    expect(await screen.findByRole('heading', { name: 'Added build-box' })).toBeTruthy();
    expect(looks()).toBe(before + 1);
    expect(lock.calls.find((c) => c.what === 'trust')?.args).toEqual(['m_a', 'K7QM']);
  });

  it('says of a machine that is online why it could not say', async () => {
    const lock = fakeLock({ offered: true, machines: known({ m_b: at('changed') }).machines });
    lock.answer('look', async () => 'silent');
    page({ lock, machines: [machine('m_a', 'atlas'), machine('m_b', 'forge')] });
    await screen.findByRole('button', { name: 'Add' });
    vi.setSystemTime(Date.now() + STARTING_MS);
    await pressAdd();
    await screen.findByText(UNSURE_TITLE);
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'atlas did not answer.',
      'forgeMachine key changedVerify',
    ]);
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
  });

  it('with Lock off nothing is said of it', async () => {
    page();
    await pressAdd();
    expect(await screen.findByRole('heading', { name: 'Added build-box' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/lock/i);
  });

  it('a machine another account added first: said so, without saying who', async () => {
    page({ claim: problem(409, 'conflict') });
    await pressAdd();
    const said = await screen.findByText(/was already added to Lem\./);
    expect(said.textContent).toBe('build-box was already added to Lem.');
    await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
  });

  it('a link that expired or was used: a new one is asked for', async () => {
    page({ claim: problem(404, 'not_found') });
    await pressAdd();
    expect(await screen.findByText(ADD_TEXT.expired)).toBeTruthy();
    await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
  });

  // Every end but added: the link opens nothing more, and the tab keeps no secret.
  const failures: [string, Parameters<typeof page>[0], string | RegExp][] = [
    ['a claim the control plane fails', { claim: problem(500, 'internal' as never) }, ENROL_TEXT.failed],
    ['an answer that was refused', { reply: problem(404, 'not_found') }, ENROL_TEXT.replyFailed],
    ['a claim of no new machine', { claimed: { machine_id: NEW, key_version: 2 } }, ADD_TEXT.bad],
  ];
  for (const [what, opts, text] of failures) {
    it(`${what}: said so, and the link is forgotten`, async () => {
      page(opts);
      await pressAdd();
      expect(await screen.findByText(text)).toBeTruthy();
      await waitFor(() => expect(sessionStorage.getItem('lem.add')).toBeNull());
    });
  }

  it('a machine named as one the account has: the next free name', async () => {
    const p = page({ machines: [machine('m_01JY0000000000000000000000', 'BUILD-BOX')] });
    expect((await field()).value).toBe('build-box 2');
    await pressAdd();
    expect(await screen.findByRole('heading', { name: 'Added build-box 2' })).toBeTruthy();
    expect(p.claimLink).toHaveBeenCalledWith(expect.any(String), 't_1', 'build-box 2');
  });

  it("shows the code of the machine's key, so that one swapped in under the same name and secret has another", async () => {
    const mine = fromHex(L.keys_hex);
    const swapped = mine.map((b, i) => (i === 0 ? b ^ 1 : b));
    const shown: (string | null)[] = [];
    for (const keys of [mine, swapped]) {
      page({ hello: await helloFrom('build-box', keys) });
      const { textContent } = await screen.findByTestId('add-code');
      expect(textContent).toBe(await shortCode(keys.slice(0, 32)));
      shown.push(textContent);
      cleanup();
    }
    expect(shown[0]).not.toBe(shown[1]);
  });

  it('a machine that was removed holds its name no longer', async () => {
    const gone = machine('m_01JY0000000000000000000000', 'build-box', { status: 'revoked', online: false });
    page({ machines: [gone, machine('m_01JY0000000000000000000001', 'atlas')] });
    fireEvent.change(await field(), { target: { value: 'atlas' } });
    expect(await screen.findByText('You already have a machine named atlas.')).toBeTruthy();
    fireEvent.change(await field(), { target: { value: 'build-box' } });
    expect(screen.queryByText(/You already have/)).toBeNull();
  });

  it('adds it by the name the person gave it', async () => {
    const p = page();
    fireEvent.change(await field(), { target: { value: ' Studio ☕ ' } });
    await pressAdd();
    expect(await screen.findByRole('heading', { name: 'Added Studio ☕' })).toBeTruthy();
    expect(p.claimLink).toHaveBeenCalledWith(expect.any(String), 't_1', 'Studio ☕');
  });

  it('Enter in the name adds it, and using it does not start the wait again', async () => {
    const p = page();
    const input = await field();
    const enter = () => {
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: 'Add' }), { detail: 0 });
    };
    input.focus();
    enter();
    expect(p.claimLink).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
    fireEvent.pointerDown(input);
    fireEvent.keyDown(input, { key: 'x' });
    fireEvent.change(input, { target: { value: 'x' } });
    enter();
    expect(await screen.findByRole('heading', { name: 'Added x' })).toBeTruthy();
  });

  it('Add takes the press of someone who just typed a name', async () => {
    page();
    const input = await field();
    await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
    fireEvent.pointerDown(input);
    fireEvent.keyDown(input, { key: 'x' });
    fireEvent.change(input, { target: { value: 'x' } });
    press(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByRole('heading', { name: 'Added x' })).toBeTruthy();
  });

  it('a name pasted, or filled in with no key at all: the next press adds it by that name', async () => {
    for (const keys of [[{ key: 'v', ctrlKey: true }], []]) {
      const p = page();
      const input = await field();
      await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
      for (const k of keys) fireEvent.keyDown(input, k);
      fireEvent.input(input, { target: { value: 'atlas' } });
      press(screen.getByRole('button', { name: 'Add' }));
      expect(await screen.findByRole('heading', { name: 'Added atlas' })).toBeTruthy();
      expect(p.claimLink).toHaveBeenCalledWith(expect.any(String), 't_1', 'atlas');
      cleanup();
    }
  });

  it('the Enter that ends a composition adds nothing, and nor does the next one at once', async () => {
    const p = page();
    const input = await field();
    await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
    input.focus();
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Process', isComposing: true });
    fireEvent.change(input, { target: { value: '書斎' } });
    // A browser clicks no button for it.
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.compositionEnd(input);
    const enter = () => {
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: /^(Add|Not ready yet)$/ }), { detail: 0 });
    };
    enter();
    expect(p.claimLink).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
    enter();
    expect(await screen.findByRole('heading', { name: 'Added 書斎' })).toBeTruthy();
  });

  it('names the machine as it was saved, where another took the name first', async () => {
    page({ saved: 'build-box 2' });
    await pressAdd();
    expect(await screen.findByRole('heading', { name: 'Added build-box 2' })).toBeTruthy();
  });

  it.each([
    ['nothing', '  ', null],
    ['too long a name', '€'.repeat(22), /^This name is too long/],
    ['a name with a direction override', 'evil\u202excod', /invisible characters/],
    ['a name with a zero-width space', 'at\u200blas', /invisible characters/],
    ['a name with a Hangul filler', 'alpha\u3164', /invisible characters/],
    ['a name with a Braille blank', 'alpha\u2800', /invisible characters/],
    ['a name with a grapheme joiner', 'alpha\u034f', /invisible characters/],
    ['a name with a variation selector', 'alpha\ufe0f', /invisible characters/],
    ['a name the control plane has no room for', 'box#1', /cannot have #/],
  ])('takes no %s', async (_, value, said) => {
    const p = page();
    const input = await field();
    fireEvent.change(input, { target: { value } });
    if (said !== null) expect(screen.getByText(said)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add' }).hasAttribute('disabled')).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
    press(screen.getByRole('button', { name: 'Add' }));
    await act(() => new Promise((r) => setTimeout(r, 50))); // wait-ok: proves an absence: nothing is claimed
    expect(p.claimLink).not.toHaveBeenCalled();
  });

  it.each(['<img src=x onerror=alert(1)>', `</bdi><h1>${'x'.repeat(49)}</h1>`])(
    'what a machine calls itself is text: %s',
    async (hostname) => {
      page({ hello: await helloFrom(hostname) });
      expect((await field()).value).toBe(hostname);
      await pressAdd();
      const heading = await screen.findByRole('heading', { name: `Added ${hostname}` });
      expect(heading.querySelector('bdi')?.textContent).toBe(hostname);
      expect(document.querySelectorAll('img, h1')).toHaveLength(1);
    },
  );

  it.each([
    ['a direction override', 'evil\u202excod.exe'],
    ['a control character', 'box\u0007'],
    ['65 bytes', 'x'.repeat(65)],
  ])('a machine that calls itself something with %s is not shown', async (_, hostname) => {
    page({ hello: await helloFrom(hostname) });
    expect(await screen.findByText(ADD_TEXT.bad)).toBeTruthy();
    expect(screen.queryByLabelText('Name')).toBeNull();
  });

  it('says Added once the account lists the machine, then where it stands', async () => {
    let list: ReturnType<typeof machine>[] = [];
    const joins = vi.fn(() => list);
    page({ joins });
    await pressAdd();
    await waitFor(() => expect(joins).toHaveBeenCalled());
    await act(() => new Promise((r) => setTimeout(r, 50))); // wait-ok: proves an absence: sent is not added
    expect(screen.getByRole('button', { name: 'Adding…' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /^Added/ })).toBeNull();
    list = [machine(NEW, 'build-box', { online: false })];
    expect((await screen.findByTestId('new-up', undefined, { timeout: 4000 })).textContent).toBe(
      'Connecting…',
    );
    list = [machine(NEW, 'build-box')];
    await waitFor(() => expect(screen.getByTestId('new-up').textContent).toBe('Online'), { timeout: 4000 });
  });

  it('a machine that never confirms: said so, by the name it was to have, and not called added', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    try {
      const joins = vi.fn(() => []);
      page({ joins });
      await pressAdd();
      await waitFor(() => expect(joins).toHaveBeenCalled());
      await act(async () => void (await vi.advanceTimersByTimeAsync(ANSWER_MS + POLL_MS)));
      const said = await screen.findByText(/has not answered/);
      expect(said.textContent).toBe('build-box has not answered. Look at its terminal.');
      expect(screen.queryByRole('heading', { name: /^Added/ })).toBeNull();
      expect(sessionStorage.getItem('lem.add')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is asked after only while the page is shown', async () => {
    let list: ReturnType<typeof machine>[] = [];
    const joins = vi.fn(() => list);
    page({ joins });
    await pressAdd();
    await waitFor(() => expect(joins).toHaveBeenCalled());
    const see = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(() => new Promise((r) => setTimeout(r, 1.5 * POLL_MS))); // wait-ok: proves an absence: the poll under way ends
    joins.mockClear();
    await act(() => new Promise((r) => setTimeout(r, 1.5 * POLL_MS))); // wait-ok: proves an absence: a hidden page asks nothing
    expect(joins).not.toHaveBeenCalled();
    list = [machine(NEW, 'build-box')];
    see.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByRole('heading', { name: 'Added build-box' })).toBeTruthy();
  });

  it('no secret in this tab: the link is asked for again, and nothing is fetched', async () => {
    const p = page({ stored: false });
    expect(await screen.findByText('Open the link from your terminal again.')).toBeTruthy();
    expect(p.linkHello).not.toHaveBeenCalled();
  });
});
