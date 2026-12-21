// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { rosterAckMessage } from '@/device/codec';
import { LemContext, type Lem } from '@/app-context';
import type { Device } from '@/device/device';
import { verifyRoster } from '@/device/roster';
import { account, branch, forgedRoster, newBox, newPub } from '@/test-device';
import { BrowserList, ROSTER_COPY, RosterBanner } from './BrowserRoster';

afterEach(cleanup);

function withLem(device: Device, node: React.ReactNode, signOut = () => {}) {
  const lem = { workspace: { device }, signOut } as unknown as Lem;
  return render(<LemContext.Provider value={lem}>{node}</LemContext.Provider>);
}

describe('Settings: Browsers', () => {
  it('lists every browser, this one first and marked; Remove asks once, naming it, then removes it', async () => {
    const { a, b, bid } = await account();
    withLem(a, <BrowserList device={a} />);
    const list = await screen.findByRole('list', { name: 'Browsers' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows.map((r) => within(r).getByTestId('browser-name').textContent)).toEqual([
      'Firefox on Linux',
      'Safari on iPhone',
    ]);
    expect(rows[0]?.textContent).toContain(ROSTER_COPY.thisBrowser);
    expect(rows[1]?.textContent).toContain(bid.fingerprint);
    expect(rows[1]?.textContent).toMatch(/Added just now by Firefox on Linux/);
    fireEvent.click(within(list).getByRole('button', { name: 'Remove Safari on iPhone' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('heading').textContent).toBe('Remove Safari on iPhone');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Safari on iPhone' }));
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1));
    expect((await verifyRoster((await a.current()).entries)).members).toHaveLength(1);
    // The removed browser learns it at its next load.
    expect(await b.sync()).toBe('removed');
  });
});

describe('Settings: a removal the machines have not all confirmed', () => {
  it('names each machine and its answer; the unconfirmed stay in view with Try again until they answer', async () => {
    const { a, bid } = await account();
    const ed = { name: 'Ed25519' } as const;
    const keys = new Map<string, CryptoKeyPair>();
    for (const [id, hostname] of [
      ['m_1', 'atlas'],
      ['m_2', 'borealis'],
    ] as const) {
      const k = (await crypto.subtle.generateKey(ed, true, ['sign', 'verify'])) as CryptoKeyPair;
      keys.set(id, k);
      const pub = new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey));
      await a.setPin(id, { pub: encodeBase64Url(pub), key_version: 1, hostname });
    }
    const reach = new Set(['m_1']);
    const asked: string[] = [];
    a.useCourier({
      deliver: async (id) => {
        asked.push(id);
        const k = keys.get(id);
        if (!reach.has(id) || k === undefined) return;
        const at = await a.current();
        const sig = await crypto.subtle.sign(
          ed,
          k.privateKey,
          rosterAckMessage(id, 1, 0, at.root, at.seq, at.head),
        );
        await a.takeAck({
          machine_id: id,
          rs: at.seq,
          rh: encodeBase64Url(at.head),
          kv: 1,
          pn: 0,
          sig: encodeBase64Url(new Uint8Array(sig)),
        });
      },
    });
    withLem(a, <BrowserList device={a} />);
    const list = await screen.findByRole('list', { name: 'Browsers' });
    fireEvent.click(within(list).getByRole('button', { name: 'Remove Safari on iPhone' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Safari on iPhone' }));
    const machines = await within(dialog).findByRole('list', { name: 'Machines' });
    await waitFor(() =>
      expect(
        within(machines)
          .getAllByTestId('removal-machine')
          .map((r) => r.textContent),
      ).toEqual(['atlas' + ROSTER_COPY.confirmed, 'borealis' + ROSTER_COPY.waiting]),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    const pending = await screen.findByTestId('removal-pending');
    expect(pending.textContent).toContain(`${ROSTER_COPY.pending} borealis`);
    expect(pending.textContent).not.toContain('atlas');
    expect(pending.textContent).toContain(ROSTER_COPY.pendingBody);
    expect(
      within(pending)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([ROSTER_COPY.retry]);
    reach.add('m_2');
    asked.length = 0;
    fireEvent.click(within(pending).getByRole('button', { name: ROSTER_COPY.retry }));
    await waitFor(() => expect(screen.queryByTestId('removal-pending')).toBeNull());
    expect(asked).toEqual(['m_2']);
    expect(bid.fingerprint).not.toBe('');
  });
});

// What the host can still do with a removed browser's help: before the removal reaches a machine,
// hand that machine a rival entry the browser signed while it was a member, at the removal's own
// sequence. The machine takes it, honestly, and answers under its key with that roster's head.
// Every browser then shows the machine as on another roster, with the one thing that fixes it.
describe('Settings: a machine the host gave a rival roster', () => {
  it('shows it as on another roster, not confirmed, and names lem approve --replace for it', async () => {
    const { a, bStore, bid, slot } = await account();
    const ed = { name: 'Ed25519' } as const;
    const keys = new Map<string, CryptoKeyPair>();
    for (const [id, hostname] of [
      ['m_1', 'atlas'],
      ['m_2', 'borealis'],
    ] as const) {
      const k = (await crypto.subtle.generateKey(ed, true, ['sign', 'verify'])) as CryptoKeyPair;
      keys.set(id, k);
      const pub = new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey));
      await a.setPin(id, { pub: encodeBase64Url(pub), key_version: 1, hostname });
    }
    const ack = async (id: string, seq: number, head: Uint8Array) => {
      const k = keys.get(id) as CryptoKeyPair;
      const { root } = await a.current();
      const sig = await crypto.subtle.sign(ed, k.privateKey, rosterAckMessage(id, 1, 0, root, seq, head));
      return {
        machine_id: id,
        rs: seq,
        rh: encodeBase64Url(head),
        kv: 1,
        pn: 0,
        sig: encodeBase64Url(new Uint8Array(sig)),
      };
    };
    // The stolen browser signs a rival entry while still a member; the host keeps it.
    const rival = await branch(bStore).addBrowser(await newPub(), await newBox());
    // The owner removes it; atlas is reached and confirms.
    a.useCourier({
      deliver: async (id) => {
        if (id !== 'm_1') return;
        const at = await a.current();
        await a.takeAck(await ack(id, at.seq, at.head));
      },
    });
    await a.removeBrowser(bid.dk);
    expect(rival.seq).toBe((await a.current()).seq);
    // The host hands borealis the rival chain instead; borealis signs its head, and the host stores
    // that acknowledgement like any other.
    slot.acks.push(await ack('m_2', rival.seq, rival.head));
    expect(await a.sync()).toBe('ok');
    const st = await a.removal();
    expect(st?.machines.map((m) => [m.hostname, m.confirmed, m.other])).toEqual([
      ['atlas', true, false],
      ['borealis', false, true],
    ]);
    withLem(a, <BrowserList device={a} />);
    const pending = await screen.findByTestId('removal-pending');
    expect(pending.textContent).toContain(`${ROSTER_COPY.pending} borealis`);
    const other = within(pending).getByTestId('removal-other');
    expect(other.textContent).toBe(`borealis ${ROSTER_COPY.otherBody}`);
    expect(other.textContent).toContain('lem approve --replace');
  });
});

describe('the roster banner', () => {
  it("another browser's addition shows at next load with who, what and when, and one action: Remove", async () => {
    const { a, b } = await account();
    const c = await newPub();
    await a.addBrowser(c, await newBox(), 'Chrome on macOS');
    await b.sync();
    withLem(b, <RosterBanner />);
    const notice = await screen.findByRole('status', { name: 'Browser added' });
    expect(notice.textContent).toMatch(
      /^Firefox on Linux added the browser Chrome on macOS \([A-Z2-7-]+\) just now\./,
    );
    // A machine pinned, so the dialog stays to show its answer once the notice is gone.
    await b.setPin('m_1', { pub: encodeBase64Url(new Uint8Array(32)), key_version: 1, hostname: 'atlas' });
    fireEvent.click(within(notice).getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Chrome on macOS' }));
    await waitFor(() => expect(screen.queryByTestId('roster-notices')).toBeNull());
    expect((await verifyRoster((await b.current()).entries)).members).toHaveLength(2);
    expect(await b.notices()).toEqual([]);
    const machines = await within(await screen.findByRole('alertdialog')).findByRole('list', {
      name: 'Machines',
    });
    expect(machines.textContent).toContain('atlas');
  });

  it('a browser that was removed says so, and offers to forget it', async () => {
    const { a, b, bid } = await account();
    await a.removeBrowser(bid.dk);
    await b.sync();
    const signOut = vi.fn();
    withLem(b, <RosterBanner />, signOut);
    const state = await screen.findByTestId('roster-state');
    expect(state.textContent).toContain(ROSTER_COPY.removed);
    fireEvent.click(within(state).getByRole('button', { name: ROSTER_COPY.forget }));
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Sign out and forget' }),
    );
    await waitFor(() => expect(signOut).toHaveBeenCalled());
  });
});

describe('a list of browsers the account never wrote', () => {
  it('one action, restore: a fresh sign-in first, then it goes on by itself, and nothing to forget', async () => {
    const { a, b, slot } = await account();
    slot.entries = await forgedRoster((await a.current()).root);
    expect(await a.sync()).toBe('foreign');
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, pathname: '/settings', search: '', assign });
    try {
      withLem(a, <RosterBanner />);
      const state = await screen.findByTestId('roster-state');
      expect(state.textContent).toContain(ROSTER_COPY.foreign);
      expect(within(state).queryByRole('button', { name: ROSTER_COPY.forget })).toBeNull();
      fireEvent.click(await within(state).findByRole('button', { name: ROSTER_COPY.restore }));
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/auth/step-up?return_to=%2Fsettings'));
      expect(slot.entries).not.toEqual((await a.current()).entries);
      // Back from the sign-in: the page loads again and the restore goes on.
      cleanup();
      slot.fresh = true;
      withLem(a, <RosterBanner />);
      const mine = (await a.current()).entries;
      await waitFor(() => expect(slot.entries).toEqual(mine));
      await waitFor(() => expect(a.rosterState()).toBe('ok'));
      await waitFor(() => expect(screen.queryByTestId('roster-state')).toBeNull());
      expect(await b.sync()).toBe('ok');
    } finally {
      vi.unstubAllGlobals();
      sessionStorage.clear();
    }
  });

  it('a link alone starts no restore', async () => {
    const { a, slot } = await account();
    slot.entries = await forgedRoster((await a.current()).root);
    slot.fresh = true;
    await a.sync();
    withLem(a, <RosterBanner />);
    const state = await screen.findByTestId('roster-state');
    await within(state).findByRole('button', { name: ROSTER_COPY.restore });
    expect(slot.entries).not.toEqual((await a.current()).entries);
  });
});

describe('names a member wrote', () => {
  it('render isolated, and one with format characters is no name at all', async () => {
    const { a, b } = await account();
    await a.addBrowser(await newPub(), await newBox(), 'متصفح العمل');
    await a.addBrowser(await newPub(), await newBox(), 'Laptop\u202eevil');
    expect(await b.sync()).toBe('ok');
    withLem(b, <RosterBanner />);
    const notices = await screen.findByTestId('roster-notices');
    const isolated = [...notices.querySelectorAll('bdi')].map((x) => x.textContent);
    expect(isolated).toContain('متصفح العمل');
    expect(notices.textContent).not.toContain('\u202e');
    expect(notices.textContent).not.toContain('Laptop');
  });
});
