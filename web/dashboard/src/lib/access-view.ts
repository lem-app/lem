// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a page says of the access between the owner's machines. With Lock on the rows are the machine's signed ones:
// the control plane's list can only have one of them read as ending.

import type {
  HeldGrant,
  HeldLink,
  LinkState,
  MachineGrantee,
  ResourceListResponse,
  ServiceItem,
} from '@/api/types';
import { underLock } from '@/lock/shares';
import {
  accessWithGone,
  goneFor,
  isOtherKey,
  isOutside,
  isTakenAway,
  type Known,
  type Lists,
} from './access';
import type { TypedPair } from './typed-names';

type Listen = NonNullable<HeldLink['listen']>;

const DAY = 24 * 60 * 60_000;
// Renewal keeps every end further off than this, so one that is nearer is not being renewed.
const SOON_MS = 14 * DAY;

export const localAddress = (port: number): string => `127.0.0.1:${port}`;

// Browsers keep the cookies of all ports of 127.0.0.1 together, so what a browser opens has a name of its own.
export const reachAddress = ({ port, kind }: Listen, { machine, service }: TypedPair): string =>
  kind === 'http' ? `http://${service}.${machine}.localhost:${port}` : localAddress(port);

const SSH = 22;
export const SHELL_TEXT = 'This gives a shell to any machine holding a key it accepts.';

// With Lock on nobody vouches for the port in the list, and the name is the machine's own.
export const givesShell = (k: Known, at: string, s: ServiceItem): boolean =>
  s.upstream.port === SSH || (underLock(k.lock, at) && /^ssh(-\d+)?$/.test(s.label));

export function endsSoon(notAfter: number, now: number): string | null {
  const left = notAfter - now;
  if (left <= 0 || left >= SOON_MS) return null;
  const days = Math.floor(left / DAY);
  if (days === 0) return 'Ends today';
  return days === 1 ? 'Ends in 1 day' : `Ends in ${days} days`;
}

// Whether there is anything of this at a machine. Below the version that has it there is not, and nothing is said.
export const hasServices = (list: ResourceListResponse | null): boolean =>
  list !== null &&
  (list.access_rev !== undefined || (list.services?.length ?? 0) > 0 || (list.links?.length ?? 0) > 0);

// The machine has not signed what access there is, so there is no saying.
export function isUntold(k: Known, at: string, which: 'grants' | 'links'): boolean {
  return underLock(k.lock, at) && k.lock.machines.get(at)?.[which] == null;
}

export interface GrantRow {
  grant: HeldGrant;
  state: 'given' | 'ending' | 'ended' | 'changed';
}

export function grantRows(
  k: Known,
  at: string,
  list: ResourceListResponse | null,
  service: string,
  now: number,
): GrantRow[] {
  const rows: GrantRow[] = accessWithGone(k, at, list)
    .grants.filter((g) => g.resource === service)
    .map((grant) => ({ grant, state: stateOf(k, at, list, grant, now) }));
  if (underLock(k.lock, at)) return rows;
  const ending = list?.machine_grants?.filter((g) => g.ending === true && g.resource === service) ?? [];
  return [...rows, ...ending.map((grant) => ({ grant, state: 'ending' as const }))];
}

function stateOf(
  k: Known,
  at: string,
  list: ResourceListResponse | null,
  g: HeldGrant,
  now: number,
): GrantRow['state'] {
  if (g.ended === true || g.not_after <= now) return 'ended';
  if (g.grantee.kind === 'machine') {
    if (goneFor(k, at).has(g.grantee.machine)) return 'ending';
    if (isOtherKey(k, at, g.grantee)) return 'changed';
  }
  const said = list?.access_rev === undefined ? undefined : (list.machine_grants ?? []);
  if (said === undefined) return 'given';
  const row = said.find((x) => x.id === g.id);
  return row === undefined || row.ending === true ? 'ending' : 'given';
}

export const isNetwork = (g: MachineGrantee): boolean => g.kind === 'network';

export function whoText(rows: readonly GrantRow[]): string {
  const given = rows.filter((r) => r.state === 'given');
  if (given.some((r) => isNetwork(r.grant.grantee))) return 'All machines';
  const { size } = new Set(
    given.flatMap(({ grant: { grantee } }) => (grantee.kind === 'machine' ? [grantee.machine] : [])),
  );
  if (size === 0) return 'No machine';
  return size === 1 ? '1 machine' : `${size} machines`;
}

export const REACHES_NONE = 'Reaches no machine yet';

export function soonest(rows: readonly GrantRow[], now: number): string | null {
  const ends = rows.filter((r) => r.state === 'given').map((r) => r.grant.not_after);
  return ends.length === 0 ? null : endsSoon(Math.min(...ends), now);
}

export type ReachState = 'idle' | 'ending' | 'ended' | LinkState;

export const REACH_TEXT: Record<ReachState, string> = {
  connected: 'connected',
  idle: 'idle',
  ending: 'ending',
  ended: 'ended',
  port_in_use: 'port in use',
  no_port: 'port could not be opened',
  changed: 'machine changed',
};

export interface ReachRow {
  link: HeldLink;
  // Null where only the machine that connects could say, and it is not here to.
  state: ReachState | null;
}

export function reachRows(k: Known, lists: Lists, at: string, isUp: boolean, now: number): ReachRow[] {
  const list = lists(at);
  return accessWithGone(k, at, list).links.map((link) => {
    if (link.ended === true || link.not_after <= now) return { link, state: 'ended' };
    if (goneFor(k, at).has(link.host.machine) || isTakenAway(k, lists, link) || isOutside(k, at, link))
      return { link, state: 'ending' };
    if (isOtherKey(k, at, link.host)) return { link, state: 'changed' };
    if (!isUp) return { link, state: null };
    return { link, state: list?.links?.find((l) => l.id === link.id)?.state ?? 'idle' };
  });
}
