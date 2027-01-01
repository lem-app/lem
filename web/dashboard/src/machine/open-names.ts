// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Puts the names a machine sealed where the rest of the page reads them, in each item's label, as its
// list comes in. The key comes from the machine's secret, so a machine is asked once per browser and
// secret, and its names show while it is off. Asking comes out of the same allowance as what a person
// does, which goes first.

import { isLimited, TURN_MS, type HeldSecret, type MachineSecrets } from '@/api/operations';
import type { InventoryItem, LinkItem, MachineSummary, ResourceListResponse, ServiceItem } from '@/api/types';
import type { AccountStore } from './names-store';
import { nameKeyOf, openName, placeholder, type Account, type HeldNameKey, type NameKind } from './names';

// After an asking that came to nothing, and twice as long after each further one. The list is read again
// and again while something is awaited.
export const ASK_AGAIN_MS = 15_000;
export const ASK_AGAIN_MAX_MS = 5 * 60_000;

// A machine gives the key of its new secret, and the control plane may still have the names from before.
export const READ_AGAIN_MS = 2_000;

// What one page asks for at most, a third of the allowance: where there are more machines, the names of
// the rest come later.
export const ASKS_A_MINUTE = 20;
const MINUTE_MS = 60_000;

export interface NamesDeps {
  account: Account;
  store: Pick<AccountStore, 'nameKey' | 'keepNameKey' | 'dropNameKey'>;
  secrets: Pick<MachineSecrets, 'get' | 'keep' | 'expect'>;
  ask: (machineId: string) => Promise<HeldSecret>;
  // False while this browser is locked for the machine, or does not know yet whether it is.
  mayAsk: (machineId: string) => boolean;
  // Resolves once nothing that a person asked for is under way.
  idle: () => Promise<void>;
  // Runs one at a time for a machine, whichever tab it is in.
  alone: (machineId: string, run: () => Promise<void>) => Promise<void>;
  now?: () => number;
}

export const isPlaceholder = (item: Pick<InventoryItem | ServiceItem, 'ref' | 'label'>): boolean =>
  item.label === placeholder(item.ref.kind, item.ref.id);

export class Names {
  private readonly keys = new Map<string, HeldNameKey>();
  // Counts a machine's secrets, so that what was under way for one before does not bring it back.
  private readonly turns = new Map<string, number>();
  private readonly asking = new Set<string>();
  // The names that did not open with the key a machine gave last.
  private readonly answered = new Map<string, ReadonlySet<string>>();
  // Whose list is read once more if its names do not open with that key.
  private readonly rereads = new Set<string>();
  private readonly notBefore = new Map<string, number>();
  private readonly pauses = new Map<string, number>();
  private readonly offline = new Set<string>();
  private asks: number[] = [];
  private readonly waiting = new Set<string>();
  private readonly listeners = new Set<(machineId: string) => void>();
  private readonly hiders = new Set<(machineId: string) => void>();
  private readonly d: NamesDeps;

  constructor(d: NamesDeps) {
    this.d = d;
  }

  // Told of a machine whose list, read again, now gives more names.
  subscribe = (fn: (machineId: string) => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  machines(list: readonly Pick<MachineSummary, 'machine_id' | 'online'>[]): void {
    for (const { machine_id: id, online } of list) {
      if (!online) this.offline.add(id);
      else if (this.offline.delete(id)) this.rested(id);
    }
  }

  async open(list: ResourceListResponse): Promise<ResourceListResponse> {
    const { machine_id: machineId } = list;
    // An engine from before sealed names: the control plane gives none of its names, only "Terminal" or
    // "App". One whose name key is here seals them, so a label without a sealed name is the control
    // plane's word.
    const all = [...list.resources, ...(list.services ?? []), ...(list.links ?? [])];
    if (all.every((r) => r.name === undefined) && (await this.held(machineId)) === null) return list;
    const key = await this.key(machineId);
    const shut: string[] = [];
    const nameOf = async (kind: NameKind, id: string, sealed: string | undefined) => {
      if (sealed === undefined) return null;
      const name = key === null ? null : await openName(key.key, this.d.account, key, kind, id, sealed);
      if (name === null) shut.push(sealed);
      return name;
    };
    const named = <T extends InventoryItem | ServiceItem>(items: readonly T[]): Promise<T[]> =>
      Promise.all(
        items.map(async (r) => {
          const { kind, id } = r.ref;
          return { ...r, label: (await nameOf(kind, id, r.name)) ?? placeholder(kind, id) };
        }),
      );
    const resources = await named(list.resources);
    const services = list.services && (await named(list.services));
    const links =
      list.links &&
      (await Promise.all(
        list.links.map(async (l): Promise<LinkItem> => {
          const label = await nameOf('link', l.id, l.name);
          return label === null ? l : { ...l, label };
        }),
      ));
    if (shut.length > 0) void this.renew(machineId, shut);
    return { ...list, resources, ...(services && { services }), ...(links && { links }) };
  }

  // What a machine calls a service of another, from a row it signed. Null: this browser cannot read it now.
  async link(machineId: string, row: Pick<LinkItem, 'id' | 'name'>): Promise<string | null> {
    if (row.name === undefined || !this.d.mayAsk(machineId)) return null;
    const key = await this.key(machineId);
    return key === null ? null : openName(key.key, this.d.account, key, 'link', row.id, row.name);
  }

  // The key made from the machine's secret goes with it. False where this browser may still keep it.
  drop(machineId: string): Promise<boolean> {
    this.turns.set(machineId, this.turn(machineId) + 1);
    this.keys.delete(machineId);
    this.answered.delete(machineId);
    this.rereads.delete(machineId);
    this.rested(machineId);
    return this.d.store.dropNameKey(machineId);
  }

  // Whom the page may ask has changed.
  retry(): void {
    for (const id of [...this.waiting]) {
      if (!this.d.mayAsk(id)) continue;
      this.waiting.delete(id);
      this.tell(id);
    }
  }

  private rested(machineId: string): void {
    this.notBefore.delete(machineId);
    this.pauses.delete(machineId);
  }

  // Told of a machine whose names may be shown no more.
  watchHidden = (fn: (machineId: string) => void): (() => void) => {
    this.hiders.add(fn);
    return () => this.hiders.delete(fn);
  };

  // Until the page may ask the machine again.
  hide(machineId: string): void {
    this.waiting.add(machineId);
    for (const fn of this.hiders) fn(machineId);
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

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  // A name says not which secret sealed it, so one that does not open may be of a newer secret, or
  // made up. The machine is asked once for it.
  private async renew(machineId: string, shut: readonly string[]): Promise<void> {
    if (!this.d.mayAsk(machineId)) {
      this.waiting.add(machineId);
      return;
    }
    if (this.asking.has(machineId) || this.offline.has(machineId)) return;
    const answered = this.answered.get(machineId);
    if (answered !== undefined && shut.every((n) => answered.has(n))) {
      if (this.rereads.delete(machineId)) setTimeout(() => this.tell(machineId), READ_AGAIN_MS);
      return;
    }
    if (this.now() < (this.notBefore.get(machineId) ?? 0)) return;
    this.asking.add(machineId);
    const tried = this.keys.get(machineId) ?? null;
    try {
      await this.d.alone(machineId, async () => {
        await this.room();
        if (!this.d.mayAsk(machineId)) {
          this.asks.pop();
          this.waiting.add(machineId);
          return;
        }
        const given = await this.given(machineId, tried);
        if (given) this.asks.pop();
        if (given || (await this.askedFor(machineId, shut))) this.tell(machineId);
      });
    } catch (e) {
      // Stopped by the lock: it waits for that, however soon it ends.
      if (!this.d.mayAsk(machineId)) this.waiting.add(machineId);
      else this.rest(machineId, isLimited(e));
    } finally {
      this.asking.delete(machineId);
    }
  }

  // Whether the key came another way meanwhile: another tab kept it, or an operation asked for the secret.
  private async given(machineId: string, tried: HeldNameKey | null): Promise<boolean> {
    const turn = this.turn(machineId);
    const kept = await this.d.store.nameKey(machineId);
    if (turn !== this.turn(machineId)) return false;
    if (kept !== null && (kept.epoch !== tried?.epoch || kept.keyVersion !== tried.keyVersion)) {
      this.keys.set(machineId, kept);
      return true;
    }
    return tried === null && (await this.key(machineId)) !== null;
  }

  private async askedFor(machineId: string, shut: readonly string[]): Promise<boolean> {
    let turn: number;
    let secret: HeldSecret;
    let tries = 0;
    do {
      turn = this.turn(machineId);
      const answer = this.d.ask(machineId);
      this.d.secrets.expect(machineId, answer);
      secret = await answer;
    } while (turn !== this.turn(machineId) && ++tries < 2);
    if (turn !== this.turn(machineId)) return false;
    this.d.secrets.keep(machineId, secret);
    if ((await this.take(machineId, secret, turn)) === null) return false;
    this.answered.set(machineId, new Set(shut));
    this.rereads.add(machineId);
    this.rested(machineId);
    return true;
  }

  // Resolves once the page may ask a machine for something by itself, and counts it.
  async room(): Promise<void> {
    for (;;) {
      await this.d.idle();
      const now = this.now();
      this.asks = this.asks.filter((at) => at > now - MINUTE_MS);
      const oldest = this.asks[0];
      if (oldest === undefined || this.asks.length < ASKS_A_MINUTE) {
        this.asks.push(now);
        return;
      }
      await new Promise((r) => setTimeout(r, oldest + MINUTE_MS - now));
    }
  }

  private rest(machineId: string, limited: boolean): void {
    const pause = limited ? TURN_MS : (this.pauses.get(machineId) ?? ASK_AGAIN_MS);
    this.notBefore.set(machineId, this.now() + pause);
    if (!limited) {
      this.pauses.set(machineId, Math.min(2 * pause, ASK_AGAIN_MAX_MS));
      return;
    }
    // Every other failure waits for a list that is read anyway. This one ends by itself, and soon.
    setTimeout(() => {
      this.notBefore.delete(machineId);
      this.tell(machineId);
    }, pause);
  }
}
