// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The access between the owner's machines: what a page may believe of it, whom it no longer trusts, and which of
// it is to be renewed. With Lock on the machine's signed word on it counts, and the control plane's list of
// machines can only stop a renewal.

import type {
  HeldGrant,
  HeldLink,
  MachineSummary,
  LinkItem,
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

export interface HeldAt {
  // The machine that connects.
  at: string;
  link: HeldLink;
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
  return isOtherKey(k, at, m) || (keyOf(k, m.machine, at) === null && underLock(lock, at));
}

// Whom the owner no longer has, for at to give up what it still has of them. With Lock on the control plane's word
// on that stops a renewal and takes nothing.
export function goneFor({ lock, machines, removed }: Known, at: string): ReadonlySet<string> {
  const listed = underLock(lock, at) ? [] : machines.filter((m) => m.status !== 'active');
  return new Set([...removed, ...(lock.network?.dropped ?? []), ...listed.map((m) => m.machine_id)]);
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

export const isDue = (g: Pick<HeldGrant, 'ended' | 'not_after'>, now: number): boolean =>
  g.ended !== true && g.not_after > now && g.not_after - now < RENEW_BELOW_MS;

// To the minute, so that what is signed is what a screen can show.
export const longestEnd = (now: number): number =>
  Math.floor((now + LONGEST_MS - END_MARGIN_MS) / MINUTE) * MINUTE;

export const renewal = (g: HeldGrant, rev: string, now: number, keep = false): OperationDoc => ({
  kind: 'link.renew',
  key: opKey(),
  target: { kind: 'service', id: g.resource },
  args: {
    rev,
    grant_id: g.id,
    not_after: longestEnd(now),
    ...(keep && { keep: true }),
  },
});

export const revocation = (g: HeldGrant): OperationDoc => ({
  kind: 'link.revoke',
  key: opKey(),
  target: { kind: 'service', id: g.resource },
  args: { grant_id: g.id },
});

export const removal = (at: string, id: string): OperationDoc => ({
  kind: 'link.remove',
  key: opKey(),
  target: { kind: 'machine', id: at },
  args: { link_id: id },
});

const names = (g: HeldGrant, gone: ReadonlySet<string>): boolean =>
  g.grantee.kind === 'machine' && gone.has(g.grantee.machine);

// With what the machine had no room to sign of those that are gone: the list's word can take that away, and no more.
export function accessWithGone(k: Known, at: string, list: ResourceListResponse | null): Told {
  const told = accessOf(k.lock, at, list);
  if (!underLock(k.lock, at) || k.lock.machines.get(at)?.accessCut !== true) return told;
  const gone = goneFor(k, at);
  const isLeftOut = (x: { id: string }, of: readonly { id: string }[]) => !of.some((o) => o.id === x.id);
  const { grants, links } = listed(list);
  return {
    grants: [...told.grants, ...grants.filter((g) => names(g, gone) && isLeftOut(g, told.grants))],
    links: [...told.links, ...links.filter((l) => gone.has(l.host.machine) && isLeftOut(l, told.links))],
  };
}

// What a machine still has of those that are gone.
export function leftOf(k: Known, at: string, list: ResourceListResponse | null): Map<string, OperationDoc> {
  const out = new Map<string, OperationDoc>();
  const gone = goneFor(k, at);
  const { grants, links } = accessWithGone(k, at, list);
  for (const g of grants) if (names(g, gone)) out.set(g.id, revocation(g));
  for (const l of links) if (gone.has(l.host.machine)) out.set(l.id, removal(at, l.id));
  return out;
}

export type Lists = (machineId: string) => ResourceListResponse | null;

// The key of a machine, for another to hold it to: the one this browser holds it to itself, and with Lock on no
// other.
export function keyOf(k: Known, machineId: string, for_: string): PinnedMachine | null {
  const pinned = k.lock.machines.get(machineId)?.pinned ?? null;
  if (pinned !== null)
    return { machine: machineId, key_version: pinned.keyVersion, alg: 'Ed25519', key_id: pinned.keyId };
  if (underLock(k.lock, for_) || underLock(k.lock, machineId)) return null;
  const m = k.machines.find((x) => x.machine_id === machineId);
  return m?.key === undefined ? null : { machine: machineId, key_version: m.key_version, ...m.key };
}

export const isMember = (k: Known, machineId: string, for_: string): boolean =>
  !underLock(k.lock, for_) || k.lock.network?.members.includes(machineId) === true;

// Whether all machines are none yet: no other one is in the network.
export const isNoneInNetwork = (k: Known, at: string): boolean =>
  underLock(k.lock, at) &&
  k.lock.network !== null &&
  !k.machines.some(
    ({ machine_id: id }) => id !== at && !isGone(k, at, { machine: id }) && isMember(k, id, at),
  );

// Whether a machine is one of all machines, for one that goes by the network's list.
export const isInNetwork = (k: Known, machineId: string, for_: string): boolean =>
  takesAllMachines(k, for_) && isMember(k, machineId, for_);

export function mayTrust(k: Known, at: string, host: LinkItem['host']): boolean {
  return !isGone(k, at, host) && ('key_id' in host || isInNetwork(k, host.machine, at));
}

// All the access a machine gives, or null where not all of it is known.
function given(k: Known, at: string, list: ResourceListResponse | null): readonly HeldGrant[] | null {
  if (list?.access_rev === undefined) return null;
  if (!underLock(k.lock, at)) return list.machine_grants ?? [];
  const m = k.lock.machines.get(at);
  return m?.grants == null || m.accessCut ? null : m.grants;
}

const isEnding = (list: ResourceListResponse | null, id: string): boolean =>
  list?.machine_grants?.some((g) => g.id === id && g.ending === true) === true;

// Whether a machine was given access, or is trusted, under another key than the one it has now.
export function isOtherKey(k: Known, at: string, m: PinnedMachine | { machine: string }): boolean {
  if (!('key_id' in m)) return false;
  const now = keyOf(k, m.machine, at);
  return now !== null && (now.key_version !== m.key_version || now.key_id !== m.key_id);
}

export interface Wanted {
  host: string;
  grant: HeldGrant;
  // It had this one, which has ended by its date.
  was: HeldLink | null;
}

// Whether a machine has this one by the list, and had no room to sign for all it has. Told of it again it would
// lose the port, which nobody here knows.
const isLeftOut = (
  k: Known,
  at: string,
  list: ResourceListResponse | null,
  id: string,
  now: number,
): boolean =>
  underLock(k.lock, at) &&
  k.lock.machines.get(at)?.accessCut === true &&
  list?.links?.some((l) => l.id === id && l.not_after > now) === true;

// The access given to a machine that it has not been told of, or that ended there though it is still given.
export function wanted(k: Known, lists: Lists, at: string, now: number): Wanted[] {
  const { links } = accessOf(k.lock, at, lists(at));
  const out: Wanted[] = [];
  for (const { machine_id: host, status } of k.machines) {
    if (host === at || status !== 'active' || isGone(k, at, { machine: host })) continue;
    for (const grant of accessOf(k.lock, host, lists(host)).grants) {
      if (grant.ended === true || grant.not_after <= now || isEnding(lists(host), grant.id)) continue;
      const { grantee } = grant;
      if (
        grantee.kind === 'machine'
          ? grantee.machine !== at || isGone(k, host, grantee)
          : grantee.kind !== 'network'
      )
        continue;
      if (grantee.kind === 'network' && !(isInNetwork(k, at, host) && isInNetwork(k, host, at))) continue;
      const was = links.find((l) => l.id === grant.id) ?? null;
      if (was?.ended === true || (was !== null && was.not_after > now)) continue;
      if (was === null && isLeftOut(k, at, lists(at), grant.id, now)) continue;
      const other = links.some(
        (l) =>
          l.id !== grant.id &&
          l.ended !== true &&
          l.host.machine === host &&
          l.resource === grant.resource &&
          l.not_after > now,
      );
      if (!other) out.push({ host, grant, was });
    }
  }
  return out;
}

// Whether what a machine holds of another's service was taken away there. Of a machine that has not said what it
// gives nothing is known.
export function isTakenAway(k: Known, lists: Lists, l: Pick<LinkItem, 'id' | 'host'>): boolean {
  const list = lists(l.host.machine);
  if (isEnding(list, l.id)) return true;
  const all = given(k, l.host.machine, list);
  return all !== null && !all.some((g) => g.id === l.id);
}

// Whether the network that a machine goes by is known here and has the other one no more.
function hasLeft(k: Known, machineId: string, for_: string): boolean {
  if (!underLock(k.lock, for_))
    return !k.machines.some((m) => m.machine_id === machineId && m.status === 'active');
  const { network } = k.lock;
  return network?.head !== undefined && ![...network.members, ...network.rekeyed].includes(machineId);
}

// Whether what a machine holds of a service open to all machines is over, since one of the two left the network. A
// machine with Lock off says nothing of the owner's list, so there the other one has to have the newest.
export function isOutside(k: Known, at: string, { host }: Pick<LinkItem, 'host'>): boolean {
  if ('key_id' in host || k.machines.length === 0) return false;
  if (hasLeft(k, host.machine, at)) return true;
  const isSaid = underLock(k.lock, at) || k.lock.machines.get(host.machine)?.inStep === true;
  return isSaid && hasLeft(k, at, host.machine);
}

// Whether a machine can use a service that is open to all machines: each is in the network of the other, and it was
// told of the service. One that was removed here and is still in the list changes nothing for the others.
export function hasIt(
  k: Known,
  lists: Lists,
  at: string,
  grant: HeldGrant,
  who: string,
  now: number,
): boolean {
  if (!isMember(k, who, at) || !isMember(k, at, who)) return false;
  return accessOf(k.lock, who, lists(who)).links.some(
    (l) => l.ended !== true && l.not_after > now && l.host.machine === at && l.resource === grant.resource,
  );
}

export interface Named {
  machine: string;
  service: string;
}

export const setting = (
  at: string,
  rev: string,
  l: Pick<LinkItem, 'id' | 'host' | 'resource' | 'listen'>,
  called: Named,
  end: number,
): OperationDoc => ({
  kind: 'link.set',
  key: opKey(),
  target: { kind: 'machine', id: at },
  args: {
    rev,
    link_id: l.id,
    host: l.host,
    resource: l.resource,
    name: called.service,
    machine_name: called.machine,
    not_after: end,
    ...(l.listen !== undefined && { listen: l.listen }),
  },
});
