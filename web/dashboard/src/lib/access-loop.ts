// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Keeps the access between the owner's machines as the owner left it, from whatever page is open: what is near
// its end is renewed, a machine that was given access is told of it once it is there, and what names a machine
// that is gone, or was taken away at the other end, goes.

import type { LinkItem, OperationDoc } from '@/api/types';
import type { Lem } from '@/app-context';
import { needsTouch, report, underLock } from '@/lock/shares';
import {
  accessOf,
  goneFor,
  isDue,
  isOutside,
  isTakenAway,
  keyOf,
  leftOf,
  longestEnd,
  mayRenew,
  mayTrust,
  removal,
  renewal,
  setting,
  wanted,
  type Known,
  type Lists,
  type Wanted,
} from './access';
import { listsOf, runAccess, untilListed } from './access-ops';
import type { InventoryStore } from './inventory';
import { freeTyped, isTyped, typedMachine, typedPair, type TypedPair } from './typed-names';

export const EVERY_MS = 6 * 60 * 60_000;

export interface AccessDeps {
  lem: Pick<Lem, 'api' | 'signaling' | 'workspace' | 'lock' | 'names'>;
  inventory: Pick<InventoryStore, 'getSnapshot' | 'subscribe' | 'reloadMachine' | 'accessTurn'>;
  removed: () => ReadonlySet<string>;
  // This browser is the person's own, so what it holds good may be renewed unasked.
  trusted: boolean;
}

export class AccessLoop {
  // By machine, with how many were gone and how much had changed by then, and who was in the network: more, or
  // another list of them, is news to it.
  private readonly looked = new Map<string, string>();
  private readonly running = new Set<string>();
  // What was taken away: the control plane's list has it for a while longer.
  private readonly taken = new Set<string>();
  // What a machine was told of, whatever it answered. Asked again after the next change, or the next round.
  private readonly told = new Set<string>();
  private readonly lists: Lists;

  constructor(private readonly d: AccessDeps) {
    this.lists = listsOf(d.inventory);
  }

  start(): () => void {
    const offs = [this.d.inventory.subscribe(this.look), this.d.lem.lock.subscribe(this.look)];
    const timer = setInterval(() => {
      this.looked.clear();
      this.told.clear();
      this.look();
    }, EVERY_MS);
    this.look();
    return () => {
      clearInterval(timer);
      for (const off of offs) off();
    };
  }

  private mark(id: string): string {
    const { network } = this.d.lem.lock.view;
    const { accessTurn } = this.d.inventory;
    const account = this.d.inventory
      .getSnapshot()
      .active.map((m) => m.machine_id)
      .sort();
    const gone = goneFor(this.known(), id).size;
    return JSON.stringify([gone, accessTurn, network?.head, account]);
  }

  private readonly look = (): void => {
    const { active, resources, loading } = this.d.inventory.getSnapshot();
    for (const { machine_id: id, online } of active) {
      const mark = this.mark(id);
      if (!online) this.looked.delete(id);
      if (!online || loading || this.running.has(id)) continue;
      if (this.looked.get(id) === mark && !this.isWanting(id)) continue;
      if (resources[id]?.state !== 'ok' || !this.mayAsk(id)) continue;
      if (this.looked.get(id) !== mark)
        for (const w of [...this.told]) if (w.startsWith(`${id} `)) this.told.delete(w);
      this.looked.set(id, mark);
      this.running.add(id);
      void this.see(id)
        .catch(() => {})
        .finally(() => {
          this.running.delete(id);
          this.look();
        });
    }
  };

  private mayAsk(id: string): boolean {
    const { view } = this.d.lem.lock;
    return !underLock(view, id) || (view.state === 'open' && !needsTouch(view, id));
  }

  private known(): Known {
    const { machines } = this.d.inventory.getSnapshot();
    return {
      lock: this.d.lem.lock.view,
      machines: machines.state === 'ok' ? machines.value : [],
      removed: this.d.removed(),
    };
  }

  private wants(id: string): Wanted[] {
    if (!this.d.trusted || this.lists(id)?.access_rev === undefined) return [];
    return wanted(this.known(), this.lists, id, Date.now()).filter(
      (w) => !this.told.has(whatOf(id, w)) && this.serviceName(w) !== null,
    );
  }

  private isWanting(id: string): boolean {
    return this.wants(id).length > 0;
  }

  private async see(id: string): Promise<void> {
    const { lock } = this.d.lem;
    const told = lock.view.machines.get(id);
    if (this.lists(id)?.access_rev === undefined && told?.grants == null && told?.links == null) return;
    if (underLock(lock.view, id)) await report(lock, id);
    await this.takeAway(id);
    if (!this.d.trusted) return;
    for (let left = 2; left > 0; left--) {
      if ((await this.renew(id)) && (await this.set(id))) return;
      await this.d.inventory.reloadMachine(id);
      if (underLock(lock.view, id)) await report(lock, id);
    }
  }

  private async takeAway(id: string): Promise<void> {
    const { view } = this.d.lem.lock;
    const left = leftOf(this.known(), id, this.lists(id));
    for (const l of accessOf(view, id, this.lists(id)).links)
      if (await this.isOver(id, l)) left.set(l.id, removal(id, l.id));
    const rev = this.lists(id)?.access_rev;
    let took = false;
    for (const [grant, doc] of left) {
      const what = `${id} ${grant}`;
      if (this.taken.has(what)) continue;
      const out = await this.run(id, doc).catch(() => null);
      if (out?.what !== 'done') continue;
      this.taken.add(what);
      took = true;
    }
    if (!took) return;
    await untilListed(this.d.inventory, id, (r) => r.access_rev !== rev);
    if (underLock(this.d.lem.lock.view, id)) await report(this.d.lem.lock, id);
  }

  // By a list read after the row: the two machines are told one after the other.
  private async isOver(id: string, l: LinkItem): Promise<boolean> {
    const isIt = () => isTakenAway(this.known(), this.lists, l) || isOutside(this.known(), id, l);
    if (!isIt()) return false;
    const { machine } = l.host;
    await this.d.inventory.reloadMachine(machine);
    if (this.mayAsk(machine) && underLock(this.d.lem.lock.view, machine))
      await report(this.d.lem.lock, machine).catch(() => {});
    return isIt();
  }

  // False where the access there changed since its list was read.
  private async renew(id: string): Promise<boolean> {
    const rev = this.lists(id)?.access_rev;
    if (rev === undefined) return true;
    for (const g of accessOf(this.d.lem.lock.view, id, this.lists(id)).grants) {
      const now = Date.now();
      if (!isDue(g, now) || !mayRenew(this.known(), id, g)) continue;
      if ((await this.run(id, renewal(g, rev, now))).what === 'changed') return false;
    }
    return true;
  }

  // The other half, at the machine that connects. A port is only ever the one the owner turned on.
  private async set(id: string): Promise<boolean> {
    let rev = this.lists(id)?.access_rev;
    if (rev === undefined) return true;
    let isNew = false;
    const send = async (doc: OperationDoc): Promise<boolean> => {
      const out = await this.run(id, doc);
      rev = out.rev ?? rev;
      isNew ||= out.what === 'done';
      return out.what !== 'changed';
    };
    const { links } = accessOf(this.d.lem.lock.view, id, this.lists(id));
    for (const l of links) {
      const now = Date.now();
      if (!isDue(l, now) || !mayTrust(this.known(), id, l.host)) continue;
      const called = await this.called(id, l);
      if (called !== null && !(await send(setting(id, rev, l, called, longestEnd(now))))) return false;
    }
    const held: { pair: TypedPair; host: string }[] = [];
    for (const l of links) {
      const pair = await this.called(id, l);
      if (pair !== null && l.ended !== true) held.push({ pair, host: l.host.machine });
    }
    for (const w of this.wants(id)) {
      const { grant, host, was } = w;
      const key = keyOf(this.known(), host, id);
      const on = grant.grantee.kind === 'network' ? { machine: host } : key;
      const pair = (was && (await this.called(id, was))) ?? this.newPair(w, held);
      this.told.add(whatOf(id, w));
      if (on === null || pair === null) continue;
      const row = { id: grant.id, host: on, resource: grant.resource };
      if (!(await send(setting(id, rev, row, pair, longestEnd(Date.now()))))) {
        this.told.delete(whatOf(id, w));
        return false;
      }
      // It may leave again.
      this.taken.delete(whatOf(id, w));
      held.push({ pair, host });
    }
    if (isNew) {
      const { length } = links;
      await untilListed(this.d.inventory, id, (r) => (r.links?.length ?? 0) > length);
      if (underLock(this.d.lem.lock.view, id)) await report(this.d.lem.lock, id);
    }
    return true;
  }

  // What the machine signed that it calls it, where Lock is on.
  private async called(id: string, l: LinkItem): Promise<TypedPair | null> {
    return typedPair(l.label ?? (await this.d.lem.names?.link(id, l)));
  }

  private serviceName({ host, grant }: Wanted): string | null {
    const s = this.lists(host)?.services?.find((x) => x.ref.id === grant.resource);
    return s === undefined || !isTyped(s.label) ? null : s.label;
  }

  private newPair(w: Wanted, held: readonly { pair: TypedPair; host: string }[]): TypedPair | null {
    const service = this.serviceName(w);
    const alias = this.known().machines.find((m) => m.machine_id === w.host)?.alias;
    if (service === null || alias === undefined) return null;
    const machine = freeTyped(typedMachine(alias), (n) =>
      held.some((h) => h.pair.machine === n && h.host !== w.host),
    );
    return {
      machine,
      service: freeTyped(service, (n) =>
        held.some((h) => h.pair.machine === machine && h.pair.service === n),
      ),
    };
  }

  private run(id: string, doc: OperationDoc) {
    return runAccess(this.d.lem, id, doc);
  }
}

const whatOf = (id: string, { grant }: Wanted): string => `${id} ${grant.id}`;
