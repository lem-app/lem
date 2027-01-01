// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Keeps the access between the owner's machines as the owner left it, from whatever page is open: what is near
// its end is renewed, and what names a machine that was removed here is taken away once its holder is there.

import { runOperation } from '@/api/operations';
import type { OperationDoc } from '@/api/types';
import type { Lem } from '@/app-context';
import { needsTouch, report, underLock } from '@/lock/shares';
import { accessOf, isDue, leftOf, mayRenew, renewal, type Known } from './access';
import type { InventoryStore } from './inventory';

export const EVERY_MS = 6 * 60 * 60_000;

export interface AccessDeps {
  lem: Pick<Lem, 'api' | 'signaling' | 'workspace' | 'lock'>;
  inventory: Pick<InventoryStore, 'getSnapshot' | 'subscribe' | 'reloadMachine'>;
  removed: () => ReadonlySet<string>;
  // This browser is the person's own, so what it holds good may be renewed unasked.
  trusted: boolean;
}

export class AccessLoop {
  // By machine, with how many had been removed here by then: one more is news to each of them.
  private readonly looked = new Map<string, number>();
  private readonly running = new Set<string>();
  // What was taken away: the control plane's list has it for a while longer.
  private readonly taken = new Set<string>();

  constructor(private readonly d: AccessDeps) {}

  start(): () => void {
    const offs = [this.d.inventory.subscribe(this.look), this.d.lem.lock.subscribe(this.look)];
    const timer = setInterval(() => {
      this.looked.clear();
      this.look();
    }, EVERY_MS);
    this.look();
    return () => {
      clearInterval(timer);
      for (const off of offs) off();
    };
  }

  private readonly look = (): void => {
    const { active, resources } = this.d.inventory.getSnapshot();
    const removed = this.d.removed().size;
    for (const { machine_id: id, online } of active) {
      if (!online) this.looked.delete(id);
      if (!online || this.looked.get(id) === removed || this.running.has(id)) continue;
      if (resources[id]?.state !== 'ok' || !this.mayAsk(id)) continue;
      this.looked.set(id, removed);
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

  private list(id: string) {
    const r = this.d.inventory.getSnapshot().resources[id];
    return r?.state === 'ok' ? r.value : null;
  }

  private known(): Known {
    const { machines } = this.d.inventory.getSnapshot();
    return {
      lock: this.d.lem.lock.view,
      machines: machines.state === 'ok' ? machines.value : [],
      removed: this.d.removed(),
    };
  }

  private async see(id: string): Promise<void> {
    const { lock } = this.d.lem;
    const told = lock.view.machines.get(id);
    if (this.list(id)?.access_rev === undefined && told?.grants == null && told?.links == null) return;
    if (underLock(lock.view, id)) await report(lock, id);
    await this.takeAway(id);
    if (this.d.trusted && !(await this.renew(id))) {
      await this.d.inventory.reloadMachine(id);
      await this.renew(id);
    }
  }

  private async takeAway(id: string): Promise<void> {
    const left = leftOf(this.d.lem.lock.view, id, this.list(id), this.d.removed());
    let took = false;
    for (const [grant, doc] of left) {
      const what = `${id} ${grant}`;
      if (this.taken.has(what)) continue;
      const out = await this.run(id, doc);
      if (out !== 'done') continue;
      this.taken.add(what);
      took = true;
    }
    if (took) await this.d.inventory.reloadMachine(id);
  }

  // False where the access there changed since its list was read.
  private async renew(id: string): Promise<boolean> {
    const rev = this.list(id)?.access_rev;
    if (rev === undefined) return true;
    for (const g of accessOf(this.d.lem.lock.view, id, this.list(id)).grants) {
      const now = Date.now();
      if (!isDue(g, now) || !mayRenew(this.known(), id, g)) continue;
      if ((await this.run(id, renewal(g, rev, now))) === 'changed') return false;
    }
    return true;
  }

  private async run(id: string, doc: OperationDoc): Promise<'done' | 'changed' | 'refused'> {
    const { api, signaling, workspace } = this.d.lem;
    const out = await runOperation(api, signaling, workspace, id, doc, undefined, {
      signal: workspace.signal,
    });
    if (out.ok) return 'done';
    return out.error.code === 'changed' ? 'changed' : 'refused';
  }
}
