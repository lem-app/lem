// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Puts the names a machine sealed where the rest of the page reads them, in each item's label, as its
// list comes in. The key comes from the machine's secret, so a machine is asked once per browser and
// secret, and its names show while it is off.

import { isLimited, TURN_MS, type HeldSecret, type MachineSecrets } from '@/api/operations';
import type { InventoryItem, ResourceListResponse } from '@/api/types';
import type { AccountStore } from './names-store';
import { nameKeyOf, openName, placeholder, type Account, type HeldNameKey } from './names';

// After an asking that came to nothing. The list is read again and again while something is awaited.
export const ASK_AGAIN_MS = 15_000;

export interface NamesDeps {
  account: Account;
  store: Pick<AccountStore, 'nameKey' | 'keepNameKey' | 'dropNameKey'>;
  secrets: Pick<MachineSecrets, 'get' | 'keep'>;
  ask: (machineId: string) => Promise<HeldSecret>;
  // False while this browser is locked, or does not know yet whether it is.
  mayAsk: () => boolean;
  now?: () => number;
}

export const isPlaceholder = (item: Pick<InventoryItem, 'ref' | 'label'>): boolean =>
  item.label === placeholder(item.ref.kind, item.ref.id);

export class Names {
  private readonly keys = new Map<string, HeldNameKey>();
  // Counts a machine's secrets, so that what was under way for one before does not bring it back.
  private readonly turns = new Map<string, number>();
  private readonly asking = new Set<string>();
  private readonly answered = new Map<string, string>();
  private readonly notBefore = new Map<string, number>();
  private readonly waiting = new Set<string>();
  private readonly listeners = new Set<(machineId: string) => void>();
  private readonly d: NamesDeps;

  constructor(d: NamesDeps) {
    this.d = d;
  }

  // Told of a machine whose list, read again, now gives more names.
  subscribe = (fn: (machineId: string) => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  async open(list: ResourceListResponse): Promise<ResourceListResponse> {
    const { machine_id: machineId } = list;
    // An engine from before sealed names: its labels are the names. One whose name key is here seals
    // them, so a label without a sealed name is the control plane's word.
    if (list.resources.every((r) => r.name === undefined) && (await this.held(machineId)) === null)
      return list;
    const key = await this.key(machineId);
    let shut = false;
    const resources = await Promise.all(
      list.resources.map(async (r) => {
        const { kind, id } = r.ref;
        const name =
          key === null || r.name === undefined
            ? null
            : await openName(key.key, this.d.account, key, kind, id, r.name);
        if (name === null && r.name !== undefined) shut = true;
        return { ...r, label: name ?? placeholder(kind, id) };
      }),
    );
    if (shut) void this.renew(machineId, `${list.state_id} ${list.seq}`);
    return { ...list, resources };
  }

  // The machine has another secret: the key made from the one before is no use to anyone but whoever
  // would show an old name as today's.
  drop(machineId: string): void {
    this.turns.set(machineId, this.turn(machineId) + 1);
    this.keys.delete(machineId);
    this.answered.delete(machineId);
    this.notBefore.delete(machineId);
    void this.d.store.dropNameKey(machineId);
  }

  // Whether the page may ask has changed.
  retry(): void {
    if (!this.d.mayAsk()) return;
    const ids = [...this.waiting];
    this.waiting.clear();
    for (const id of ids) this.tell(id);
  }

  private tell(machineId: string): void {
    for (const fn of this.listeners) fn(machineId);
  }

  private turn(machineId: string): number {
    return this.turns.get(machineId) ?? 0;
  }

  private async held(machineId: string): Promise<HeldNameKey | null> {
    const held = this.keys.get(machineId);
    if (held !== undefined) return held;
    const turn = this.turn(machineId);
    const kept = await this.d.store.nameKey(machineId);
    if (kept === null || turn !== this.turn(machineId)) return null;
    this.keys.set(machineId, kept);
    return kept;
  }

  private async key(machineId: string): Promise<HeldNameKey | null> {
    const turn = this.turn(machineId);
    const held = await this.held(machineId);
    if (held !== null) return held;
    // One that an operation asked for.
    const secret = this.d.secrets.get(machineId);
    return secret === null ? null : this.take(machineId, secret, turn);
  }

  // Which secret it is, its epoch above all, is what the machine signed with it.
  private async take(machineId: string, s: HeldSecret, turn: number): Promise<HeldNameKey | null> {
    const ref = { machineId, keyVersion: s.keyVersion, epoch: s.epoch };
    const key = await nameKeyOf(this.d.account, { ...ref, km: s.key });
    if (turn !== this.turn(machineId)) return null;
    this.keys.set(machineId, key);
    await this.d.store.keepNameKey(key);
    return key;
  }

  // A name says not which secret sealed it, so one that does not open may be of a newer secret, or
  // made up. The machine is asked once for each list it reported.
  private async renew(machineId: string, report: string): Promise<void> {
    if (!this.d.mayAsk()) {
      this.waiting.add(machineId);
      return;
    }
    const now = this.d.now ?? Date.now;
    if (
      this.asking.has(machineId) ||
      this.answered.get(machineId) === report ||
      now() < (this.notBefore.get(machineId) ?? 0)
    )
      return;
    this.asking.add(machineId);
    try {
      let turn: number;
      let secret: HeldSecret;
      let tries = 0;
      do {
        turn = this.turn(machineId);
        secret = await this.d.ask(machineId);
      } while (turn !== this.turn(machineId) && ++tries < 2);
      if (turn !== this.turn(machineId)) return;
      this.d.secrets.keep(machineId, secret);
      if ((await this.take(machineId, secret, turn)) === null) return;
      this.answered.set(machineId, report);
      this.tell(machineId);
    } catch (e) {
      const pause = isLimited(e) ? TURN_MS : ASK_AGAIN_MS;
      this.notBefore.set(machineId, now() + pause);
      // Every other failure waits for a list that is read anyway. This one ends by itself, and soon.
      if (isLimited(e))
        setTimeout(() => {
          this.notBefore.delete(machineId);
          this.tell(machineId);
        }, pause);
      if (!this.d.mayAsk()) this.waiting.add(machineId);
    } finally {
      this.asking.delete(machineId);
    }
  }
}
