// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The passkeys that are of no use: made here and never seen into a lock, removed, or of a lock that is over. And
// when the password manager may hear of one.

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { Chain, OwnChain } from './chain';
import { changeIn, passkeysAt } from './changes';
import { same } from './codec';
import type { KeeperDeps } from './keeper';
import type { Machines, Of, Said } from './machines';
import {
  allMade,
  dropMade,
  holdMade,
  madeFor,
  named,
  nameOf,
  noteMade,
  othersMade,
  whenNoneHeld,
} from './made';
import type { Phase } from './phase';
import { MADE_AND_LEFT, maybeGiven, NOWHERE, REMOVED } from './questions';
import type { Passkey } from './statements';
import { LockStop } from './stop';
import { knowsOther, offAt, sameHistory, type KnownMachine } from './store';

const b64 = encodeBase64Url;
const keepsNot = (set: readonly Passkey[], p: Pick<Passkey, 'credentialId'>) =>
  !set.some((q) => same(p.credentialId, q.credentialId));

// A passkey made on this page, until the person is done with it.
interface Making {
  lockId: Uint8Array;
  here: boolean;
  // Its note is in this browser's storage, and is gone only where another page took it for a leftover.
  noted: boolean;
  // How many signed statements may have it in.
  signed: number;
  letGo: () => Promise<void>;
}

// What it goes by of the page.
export interface Page {
  isOver(): boolean;
  chain(): OwnChain | null;
  ended(): readonly OwnChain[];
  pending(): Uint8Array | null;
  phase(): Phase;
  // Whether a machine showed a lock to this browser, which holds none.
  isShown(): boolean;
  ids(of: Of): string[];
  turn<T>(fn: () => Promise<T>): Promise<T>;
}

export class Leftovers {
  // The passkey that turnOn() made last, until the person is done with it.
  private turning: Uint8Array | null = null;
  // The passkeys and the locks the password manager was told of.
  private readonly told = new Set<string>();
  // Locks that a machine showed as turned off by one of their own passkeys, to a browser that held none.
  private readonly turnedOff = new Map<string, Chain>();
  private readonly making = new Map<string, Making>();
  private sweeps: Promise<void> = Promise.resolve();
  private readonly left = new Set<string>();

  constructor(
    private readonly d: Pick<KeeperDeps, 'accountId' | 'store' | 'gone' | 'old'>,
    private readonly machines: Machines,
    private readonly page: Page,
  ) {}

  // The passkey of a lock that is being turned on.
  holdNew(credentialId: Uint8Array, lockId: Uint8Array): Promise<void> {
    this.turning = credentialId;
    return this.hold(credentialId, lockId, false);
  }

  async hold(credentialId: Uint8Array, lockId: Uint8Array, here: boolean): Promise<void> {
    const { accountId } = this.d;
    const id = b64(credentialId);
    const letGo = await holdMade(accountId);
    if (this.page.isOver()) {
      void letGo();
      throw new LockStop('storage');
    }
    this.noteFor(id, b64(lockId), this.page.ids('known or listed'));
    this.making.set(id, { lockId, here, noted: madeFor(accountId, id) !== null, signed: 0, letGo });
  }

  private noteFor(id: string, lockId: string, machines: readonly string[]): void {
    const { accountId } = this.d;
    const before = madeFor(accountId, id)?.machines ?? [];
    noteMade(accountId, id, { lockId, machines: [...new Set([...before, ...machines])] });
  }

  // Before a machine is given anything signed: it may have joined after the touch.
  noteGiven(m: KnownMachine): void {
    for (const id of allMade(this.d.accountId)) {
      const made = madeFor(this.d.accountId, id);
      if (made !== null) this.noteFor(id, made.lockId, [named(m.machineId, b64(m.machineKey))]);
    }
  }

  // False where the person gave it up, or another page told the password manager that it opens nothing: it
  // must be in no lock now.
  sign(credentialId: Uint8Array): boolean {
    const id = b64(credentialId);
    if (this.left.has(id)) return false;
    const m = this.making.get(id);
    if (m === undefined) return true;
    if (m.noted && madeFor(this.d.accountId, id) === null) return false;
    if (m.noted) this.noteFor(id, b64(m.lockId), this.page.ids('known or listed'));
    m.signed++;
    return true;
  }

  // What the last press signed, if anything, never left this page. One before it may have.
  unsign(credentialId: Uint8Array): void {
    const m = this.making.get(b64(credentialId));
    if (m !== undefined) m.signed--;
  }

  leave(credentialId: Uint8Array): boolean {
    const id = b64(credentialId);
    const m = this.making.get(id);
    if (m === undefined) return false;
    this.making.delete(id);
    this.left.add(id);
    if (m.signed === 0) this.tell(credentialId, m.lockId);
    const free = m.letGo();
    if (m.signed > 0) free.then(() => this.sweep()).catch(() => {});
    return m.signed === 0;
  }

  leaveNew(): void {
    const id = this.turning;
    this.turning = null;
    if (id !== null) this.leave(id);
  }

  // Every way to call a passkey unknown ends here. A password manager may then delete it on all of the
  // person's devices, so never one that a lock or a Change known here has in. And never while a lock other
  // than its own may be in force: some systems delete another account's passkey of the same site instead, and
  // to them each lock is an account.
  private tell(credentialId: Uint8Array, lockId: Uint8Array): void {
    const [chain, pending] = [this.page.chain(), this.page.pending()];
    const { accountId } = this.d;
    const phase = this.page.phase();
    const other =
      (phase === 'held' && chain !== null && !same(chain.state.lockId, lockId)) ||
      phase === 'replaced' ||
      phase === 'mislaid' ||
      this.page.isShown() ||
      this.page.ended().some((c) => c.state.locked) ||
      knowsOther(accountId) ||
      othersMade(accountId);
    if (other || (phase !== 'ended' && this.isKnown(credentialId))) return;
    if (pending !== null && !keepsNot(changeIn(pending).passkeys, { credentialId })) return;
    const id = b64(credentialId);
    dropMade(accountId, id);
    if (this.told.has(id)) return;
    this.told.add(id);
    this.d.gone?.(credentialId);
  }

  private isKnown(credentialId: Uint8Array): boolean {
    return [this.page.chain(), ...this.page.ended()].some(
      (c) => c !== null && !keepsNot(c.state.passkeys, { credentialId }),
    );
  }

  // One at a time: a sweep that finds the browser's lock taken by the one before it would be left out.
  sweep(): void {
    this.sweeps = this.sweeps.then(() => this.sweepNow()).catch(() => {});
  }

  // The passkeys that a page made and never saw into a lock, and those that open nothing any more. Something
  // may be signed for one of the first, and a machine that is away still takes the others. So every machine
  // has to have signed for what leaves it out: for the present state, for a Change made on an earlier one is
  // one that it can take no more; or for being off. And all just now: what this browser remembers of a silent
  // one can be from before it lost power. Those are the machines known here, the listed ones and, for one that
  // was made here, the ones in its note, for a browser can lose its database and a list can leave one out.
  private async sweepNow(): Promise<void> {
    const { accountId, store } = this.d;
    if (allMade(accountId).length === 0 && this.spent.length === 0) return;
    await whenNoneHeld(accountId, () =>
      this.page.turn(async () => {
        const chain = this.page.chain();
        // By the disk: another page's Change is there before this page hears of it.
        const [pending, kept] = [await store.pending(accountId), await store.chain(accountId)];
        const mine = chain && { lockId: chain.state.lockId, changes: chain.changes };
        if (this.page.isOver() || pending !== null) return;
        if (mine === null ? kept !== null : !sameHistory(kept, mine)) return;
        const past = ({ where }: Said) => where === 'never' || where === 'unlocked' || where === 'locked';
        for (const id of allMade(accountId)) {
          const [credentialId, made] = [decodeBase64Url(id), madeFor(accountId, id)];
          if (this.isKnown(credentialId)) dropMade(accountId, id);
          else if (made !== null) {
            const given = made.machines.map(nameOf);
            const itself = ({ id: machineId, heard }: Said) =>
              given
                .filter((g) => g.machineId === machineId && g.key !== undefined)
                .every((g) => heard !== null && b64(heard.machineKey) === g.key);
            if (
              this.machines.all(MADE_AND_LEFT, past) &&
              this.machines.all(maybeGiven(given.map((g) => g.machineId)), (m) => past(m) && itself(m))
            )
              this.tell(credentialId, decodeBase64Url(made.lockId));
          }
        }
        if (chain !== null && this.machines.all(REMOVED, past))
          for (const { credentialId } of this.spent) this.tell(credentialId, chain.state.lockId);
      }),
    );
  }

  // Given up during the touch, a passkey may have been called unknown by now.
  stillMade(credentialId: Uint8Array): void {
    if (this.left.has(b64(credentialId))) throw new LockStop('storage');
  }

  callOld(): void {
    for (const { state } of [this.page.chain(), ...this.page.ended(), ...this.turnedOff.values()].filter(
      (c) => c !== null,
    )) {
      const id = `lock ${b64(state.lockId)}`;
      if (state.locked || this.told.has(id) || !this.nowhere(state.lockId)) continue;
      this.told.add(id);
      this.d.old?.(state.lockId, offAt(state.lockId));
    }
  }

  // Every machine there is has answered on this visit, and none is under this lock.
  private nowhere(lockId: Uint8Array): boolean {
    return this.machines.all(NOWHERE, ({ heard }) => {
      const r = heard?.report;
      return r?.state === 'off' || (r?.state === 'on' && r.lock_id !== b64(lockId));
    });
  }

  // The passkeys that open nothing any more, by what passkeys of this very lock have signed. Never one for
  // having answered here: the control plane chooses which lock it is asked about.
  private get spent(): readonly Passkey[] {
    const chain = this.page.chain();
    if (chain === null) return [];
    const ever = chain.heads.flatMap((_, i) => passkeysAt(chain, i));
    const over = chain.state.locked ? ever.filter((p) => keepsNot(chain.state.passkeys, p)) : ever;
    return over.filter((p) => !this.told.has(b64(p.credentialId)));
  }

  isHere(credentialId: Uint8Array): boolean {
    return this.making.get(b64(credentialId))?.here === true;
  }

  showedOff(chain: Chain): void {
    this.turnedOff.set(b64(chain.state.lockId), chain);
  }

  close(): void {
    // After what is being written: until then no other page may take one of them for a leftover.
    const making = [...this.making.values()];
    void this.page.turn(async () => making.forEach((m) => void m.letGo()));
    this.making.clear();
  }
}
