// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The access between the owner's machines: what a page may believe of it, whom it no longer trusts, and which of
// it is to be renewed. With Lock on the machine's signed word on it counts, and the control plane's list of
// machines can only stop a renewal.

import type {
  HeldGrant,
  HeldLink,
  MachineSummary,
  OperationDoc,
  PinnedMachine,
  ResourceListResponse,
} from '@/api/types';
import { opKey } from '@/lib/ids';
import type { LockView } from '@/lock/keeper';
import { END_MARGIN_MS, underLock } from '@/lock/shares';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LONGEST_MS = 90 * DAY;
export const RENEW_BELOW_MS = 83 * DAY;

export interface Known {
  lock: LockView;
  machines: readonly MachineSummary[];
  removed: ReadonlySet<string>;
}

export interface Told {
  grants: readonly HeldGrant[];
  links: readonly HeldLink[];
}

const listed = (r: ResourceListResponse | null): Told => ({
  grants: r?.machine_grants?.filter((g) => g.ending !== true) ?? [],
  links: r?.links ?? [],
});

const signed = (v: LockView, machineId: string): Told => {
  const m = v.machines.get(machineId);
  return { grants: m?.grants ?? [], links: m?.links ?? [] };
};

export const accessOf = (v: LockView, machineId: string, list: ResourceListResponse | null): Told =>
  underLock(v, machineId) ? signed(v, machineId) : listed(list);

// Whether a machine is one to give nothing to any more. at: the one that lets it in, or trusts it.
export function isGone(k: Known, at: string, m: PinnedMachine | { machine: string }): boolean {
  const { lock, machines, removed } = k;
  if (removed.has(m.machine) || lock.network?.dropped.includes(m.machine) === true) return true;
  if (!machines.some((x) => x.machine_id === m.machine && x.status === 'active')) return true;
  if (!('key_id' in m)) return false;
  const pinned = lock.machines.get(m.machine)?.pinned ?? null;
  if (pinned === null) return underLock(lock, at);
  return pinned.keyVersion !== m.key_version || pinned.keyId !== m.key_id;
}

// All machines are those of the network, and with Lock on the list that says which has to be there.
// One that was removed here is let in for as long as it is in that list.
export function takesAllMachines({ lock, removed }: Pick<Known, 'lock' | 'removed'>, at: string): boolean {
  if (!underLock(lock, at)) return true;
  const { network } = lock;
  if (network === null || network.members.length === 0) return false;
  if ([...network.members, ...network.rekeyed].some((id) => removed.has(id))) return false;
  return lock.machines.get(at)?.inStep === true;
}

export function mayRenew(k: Known, at: string, g: HeldGrant): boolean {
  switch (g.grantee.kind) {
    case 'machine':
      return !isGone(k, at, g.grantee);
    case 'network':
      return takesAllMachines(k, at);
    default:
      return false;
  }
}

export const isDue = (g: HeldGrant, now: number): boolean =>
  g.ended !== true && g.not_after > now && g.not_after - now < RENEW_BELOW_MS;

export const renewal = (g: HeldGrant, rev: string, now: number, keep = false): OperationDoc => ({
  kind: 'link.renew',
  key: opKey(),
  target: { kind: 'service', id: g.resource },
  args: {
    rev,
    grant_id: g.id,
    not_after: Math.floor((now + LONGEST_MS - END_MARGIN_MS) / MINUTE) * MINUTE,
    ...(keep && { keep: true }),
  },
});

export const revocation = (g: HeldGrant): OperationDoc => ({
  kind: 'link.revoke',
  key: opKey(),
  target: { kind: 'service', id: g.resource },
  args: { grant_id: g.id },
});

const names = (g: HeldGrant, gone: ReadonlySet<string>): boolean =>
  g.grantee.kind === 'machine' && gone.has(g.grantee.machine);

// What a machine still has of those that were removed here.
export function leftOf(
  v: LockView,
  at: string,
  list: ResourceListResponse | null,
  removed: ReadonlySet<string>,
): Map<string, OperationDoc> {
  const out = new Map<string, OperationDoc>();
  const { grants, links } = accessOf(v, at, list);
  for (const g of grants) if (names(g, removed)) out.set(g.id, revocation(g));
  for (const l of links)
    if (removed.has(l.host.machine))
      out.set(l.id, {
        kind: 'link.remove',
        key: opKey(),
        target: { kind: 'machine', id: at },
        args: { link_id: l.id },
      });
  return out;
}
