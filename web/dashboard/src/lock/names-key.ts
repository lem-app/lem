// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Who has the key to the names of a lock's passkeys: this browser, which may learn it from a machine, and the
// machines, which may be given it or not.

import { decodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { Chain, OwnChain } from './chain';
import { changeIn } from './changes';
import { same } from './codec';
import type { KeeperDeps } from './keeper';
import { openNamesKey } from './label';
import type { Machines, Seen, Where } from './machines';
import type { PasskeyNames } from './passkey-names';
import type { Phase } from './phase';
import { haveNoNames, MAY_HAVE_NAMES, WAITS_FOR } from './questions';
import type { KnownMachine } from './store';

const NONE = new Uint8Array();

// The first version of Lock's statements that has names, and how a machine says that it reads it.
const NAMES = 2;
export const readsNames = (m: Pick<KnownMachine, 'reads'>): boolean => (m.reads ?? 0) >= NAMES;

// Those of a machine that has nothing to do with the lock kept here.
const APART: readonly Where[] = ['never', 'unlocked', 'other'];

// What it goes by of the page.
export interface Page {
  isOver(): boolean;
  // Not signed out since, here or in another page.
  isIn(): boolean;
  // This browser has a pass that is still good.
  isLive(): boolean;
  chain(): OwnChain | null;
  phase(): Phase;
  answeredFor(): readonly [string, Seen][];
  keep(m: KnownMachine): Promise<void>;
  refresh(): Promise<void>;
  turn<T>(fn: () => Promise<T>): Promise<T>;
}

export class NamesKey {
  private learning = false;
  // The answers that a machine's secret did not open, so that it is not asked for once more for the same.
  private readonly shut = new Set<string>();

  constructor(
    private readonly d: Pick<KeeperDeps, 'cpOrigin' | 'secret'>,
    private readonly names: PasskeyNames,
    private readonly machines: Machines,
    private readonly page: Page,
  ) {}

  // The machines of a lock without names that have not said that they read one with them. Not one that the
  // control plane no longer lists: it leads nobody there, and may be long gone.
  get waitsFor(): string[] {
    const chain = this.page.chain();
    if (chain === null || this.page.phase() !== 'held' || chain.state.namesKeyId !== undefined) return [];
    return this.machines.which(
      WAITS_FOR,
      ({ where, pin }) => !APART.includes(where) && (pin === null || !readsNames(pin)),
    );
  }

  get nameless(): boolean {
    const state = this.page.chain()?.state;
    return state?.namesKeyId !== undefined && this.names.key(state) === null;
  }

  get whoHasNames(): 'offline' | 'none' {
    const may = this.machines.which(MAY_HAVE_NAMES, ({ where }) => !APART.includes(where));
    const none = this.machines.all(
      haveNoNames(may),
      ({ where, pin }) => where === 'locked' && pin !== null && readsNames(pin) && !pin.named,
    );
    return none ? 'none' : 'offline';
  }

  // Not while this browser is locked: no machine then gives it the secret that opens the names key.
  async learn(): Promise<void> {
    if (this.learning) return;
    this.learning = true;
    try {
      for (const [id, { report, keyVersion }] of this.page.answeredFor()) {
        const chain = this.page.chain();
        const wrapped = report.names_key;
        if (chain === null || this.page.phase() !== 'held' || !this.page.isLive() || !this.nameless) return;
        if (wrapped === undefined || !this.machines.believed(id) || this.shut.has(wrapped)) continue;
        this.shut.add(wrapped);
        const s = await this.d.secret(id).catch(() => null);
        if (this.page.isOver()) return;
        if (s === null || s.keyVersion !== keyVersion) continue;
        const { cpOrigin } = this.d;
        const at = { cpOrigin, machineId: id, keyVersion, epoch: s.epoch };
        const key = await openNamesKey(s.key, at, chain.state.lockId, decodeBase64Url(wrapped));
        if (key === null || !this.page.isIn() || !(await this.names.take(chain.state, key))) continue;
        await this.page.turn(() => this.page.refresh());
        return;
      }
    } finally {
      this.learning = false;
    }
  }

  // Of a machine at the state this browser holds: it has no key to the names, and may be given it.
  lacksNames(machineId: string): boolean {
    const chain = this.page.chain();
    const m = this.machines.at(machineId).pin;
    if (chain === null || this.page.phase() !== 'held' || m === null || !readsNames(m) || m.named)
      return false;
    if (!m.vouched && !same(m.begun ?? NONE, chain.state.namesKeyId ?? NONE)) return false;
    return this.names.key(chain.state) !== null && this.machines.placed(machineId) === 'locked';
  }

  async vouch(machineId: string): Promise<void> {
    await this.page.turn(async () => {
      const m = this.machines.at(machineId).pin;
      if (m !== null && !m.vouched && this.machines.believed(machineId))
        await this.page.keep({ ...m, vouched: true });
    });
  }

  // The lock's names begin here, and these machines were in the person's list, under the lock, as they pressed.
  async beginNames(begun: Uint8Array, listed: readonly string[]): Promise<void> {
    for (const machineId of listed) {
      const m = this.machines.at(machineId).pin;
      if (m !== null) await this.page.keep({ ...m, begun });
    }
  }

  // The key that a Change was to bring, where another took its place.
  async dropLost(chain: Chain, pending: Uint8Array): Promise<void> {
    const made = changeIn(pending);
    if (!same(made.namesKeyId ?? NONE, chain.state.namesKeyId ?? NONE)) await this.names.drop(made);
  }
}
