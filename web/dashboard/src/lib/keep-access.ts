// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Access that Lock ended, given again on the owner's press: only what the machine signed that it holds, and only
// as it was shown.

import { runOperation } from '@/api/operations';
import type { HeldGrant, OperationDoc } from '@/api/types';
import type { Lem } from '@/app-context';
import { LockStop, type LockView } from '@/lock/keeper';
import { report, TAKEN_MS } from '@/lock/shares';
import { renewal, revocation, takesAllMachines } from './access';
import type { InventoryStore } from './inventory';

export interface EndedAccess {
  at: string;
  grant: HeldGrant;
}

export const endedIn = (v: LockView): EndedAccess[] =>
  [...v.machines].flatMap(([at, m]) =>
    (m.grants ?? []).filter((g) => g.ended === true).map((grant) => ({ at, grant })),
  );

export interface KeepDeps {
  lem: Pick<Lem, 'api' | 'signaling' | 'workspace' | 'lock'>;
  reloadMachine: InventoryStore['reloadMachine'];
  removed: ReadonlySet<string>;
}

const shownOf = (g: HeldGrant): string => JSON.stringify([g.resource, Object.entries(g.grantee).sort()]);

export async function keepAccess(d: KeepDeps, { at, grant }: EndedAccess): Promise<void> {
  const { lock } = d.lem;
  for (let left = 2; left > 0; left--) {
    await report(lock, at, TAKEN_MS);
    const now = lock.view.machines.get(at)?.grants?.find((g) => g.id === grant.id);
    if (now === undefined || shownOf(now) !== shownOf(grant)) throw new LockStop('refused');
    if (now.ended !== true) return;
    const known = { lock: lock.view, removed: d.removed };
    if (grant.grantee.kind === 'network' && !takesAllMachines(known, at)) throw new LockStop('refused');
    const rev = (await d.reloadMachine(at))?.access_rev;
    if (rev === undefined) throw new LockStop('silent');
    if ((await run(d, at, renewal(grant, rev, Date.now(), true))) === 'done') return report(lock, at);
  }
  throw new LockStop('refused');
}

export async function dropAccess(d: KeepDeps, { at, grant }: EndedAccess): Promise<void> {
  if ((await run(d, at, revocation(grant))) !== 'done') throw new LockStop('refused');
  await report(d.lem.lock, at);
}

async function run(d: KeepDeps, at: string, doc: OperationDoc): Promise<'done' | 'changed'> {
  const { api, signaling, workspace } = d.lem;
  const out = await runOperation(api, signaling, workspace, at, doc, undefined, { signal: workspace.signal });
  if (out.ok) return 'done';
  if (out.error.code === 'changed') return 'changed';
  throw new LockStop('refused');
}
