// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Access that Lock ended, given again on the owner's press: only what the machines signed that they hold, only as
// it was shown, and each half where it ended.

import type { HeldGrant, HeldLink, OperationDoc } from '@/api/types';
import { LockStop, type LockView } from '@/lock/keeper';
import { report, TAKEN_MS } from '@/lock/shares';
import {
  longestEnd,
  mayTrust,
  removal,
  renewal,
  revocation,
  setting,
  takesAllMachines,
  type HeldAt,
} from './access';
import { runAccess, type AccessOps } from './access-ops';
import { typedPair } from './typed-names';

// One machine's access to a service, or all machines': what ended of it, at one end or at both.
export interface EndedAccess {
  id: string;
  // The machine that has the service.
  at: string;
  resource: string;
  grant: HeldGrant | null;
  halves: readonly HeldAt[];
}

export function endedIn(v: LockView): EndedAccess[] {
  const out = new Map<string, EndedAccess>();
  for (const [at, m] of v.machines)
    for (const grant of m.grants ?? [])
      if (grant.ended === true)
        out.set(`${at} ${grant.id}`, { id: grant.id, at, resource: grant.resource, grant, halves: [] });
  for (const [at, m] of v.machines)
    for (const link of m.links ?? []) {
      if (link.ended !== true) continue;
      const key = `${link.host.machine} ${link.id}`;
      const e = out.get(key) ?? {
        id: link.id,
        at: link.host.machine,
        resource: link.resource,
        grant: null,
        halves: [],
      };
      out.set(key, { ...e, halves: [...e.halves, { at, link }] });
    }
  return [...out.values()];
}

export type KeepDeps = Pick<AccessOps, 'lem' | 'known'> & {
  reloadMachine: AccessOps['inventory']['reloadMachine'];
};

const shownOf = (g: HeldGrant): string => JSON.stringify([g.resource, Object.entries(g.grantee).sort()]);
const shownIn = (l: HeldLink): string =>
  JSON.stringify([l.resource, Object.entries(l.host).sort(), l.name, l.listen?.port, l.listen?.kind]);

// Asks the machine what it holds now, twice where it changed meanwhile. doc: what to send, or nothing where there
// is nothing left to do.
async function again(
  d: KeepDeps,
  at: string,
  doc: (rev: string) => Promise<OperationDoc> | OperationDoc,
  isDone: () => boolean,
): Promise<void> {
  const { lock } = d.lem;
  for (let left = 2; left > 0; left--) {
    await report(lock, at, TAKEN_MS);
    if (isDone()) return;
    const rev = (await d.reloadMachine(at))?.access_rev;
    if (rev === undefined) throw new LockStop('silent');
    if ((await run(d, at, await doc(rev))) === 'done') return report(lock, at);
  }
  throw new LockStop('refused');
}

export async function keepAccess(d: KeepDeps, e: EndedAccess): Promise<void> {
  if (e.grant !== null) await keepGrant(d, e.at, e.grant);
  for (const h of e.halves) await keepHalf(d, h);
}

async function keepGrant(d: KeepDeps, at: string, grant: HeldGrant): Promise<void> {
  const { lock } = d.lem;
  const isDone = () => {
    const now = lock.view.machines.get(at)?.grants?.find((g) => g.id === grant.id);
    if (now === undefined || shownOf(now) !== shownOf(grant)) throw new LockStop('refused');
    if (now.ended !== true) return true;
    if (grant.grantee.kind === 'network' && !takesAllMachines(d.known(), at)) throw new LockStop('refused');
    return false;
  };
  await again(d, at, (rev) => renewal(grant, rev, Date.now(), true), isDone);
}

// Only to the key this browser holds the machine to. The names and the port are those that were shown.
async function keepHalf(d: KeepDeps, { at, link }: HeldAt): Promise<void> {
  const { lock, names } = d.lem;
  const isDone = () => {
    const now = lock.view.machines.get(at)?.links?.find((l) => l.id === link.id);
    if (now === undefined || shownIn(now) !== shownIn(link)) throw new LockStop('refused');
    return now.ended !== true;
  };
  const doc = async (rev: string) => {
    const pair = typedPair(await names?.link(at, link));
    if (pair === null || !mayTrust(d.known(), at, link.host)) throw new LockStop('refused');
    return setting(at, rev, link, pair, longestEnd(Date.now()));
  };
  await again(d, at, doc, isDone);
}

export async function dropAccess(d: KeepDeps, e: EndedAccess): Promise<void> {
  if (e.grant !== null) await drop(d, e.at, revocation(e.grant));
  for (const { at, link } of e.halves) await drop(d, at, removal(at, link.id));
}

async function drop(d: KeepDeps, at: string, doc: OperationDoc): Promise<void> {
  if ((await run(d, at, doc)) !== 'done') throw new LockStop('refused');
  await report(d.lem.lock, at);
}

async function run(d: KeepDeps, at: string, doc: OperationDoc): Promise<'done' | 'changed'> {
  const { what } = await runAccess(d.lem, at, doc);
  if (what === 'refused') throw new LockStop('refused');
  return what;
}
