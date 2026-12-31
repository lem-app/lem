// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The access between the owner's machines, changed at the owner's press. With Lock on each goes by what the
// machine signed since it was asked, never by the control plane's list.

import { runOperation, TURN_MS } from '@/api/operations';
import type {
  HeldGrant,
  HeldLink,
  MachineGrantee,
  OpError,
  OperationDoc,
  ResourceListResponse,
} from '@/api/types';
import type { Lem } from '@/app-context';
import { opKey, ulid } from '@/lib/ids';
import { report, underLock } from '@/lock/shares';
import { accessOf, keyOf, longestEnd, mayTrust, revocation, setting, type Known, type Lists } from './access';
import type { InventoryStore } from './inventory';
import { typedPair } from './typed-names';

type Store = Pick<InventoryStore, 'getSnapshot' | 'reloadMachine'>;

export interface AccessOps {
  lem: Pick<Lem, 'api' | 'signaling' | 'workspace' | 'lock' | 'names'>;
  inventory: Store & Pick<InventoryStore, 'accessMoved'>;
  known: () => Known;
}

export const listsOf =
  (inventory: Pick<InventoryStore, 'getSnapshot'>): Lists =>
  (id) => {
    const r = inventory.getSnapshot().resources[id];
    return r?.state === 'ok' ? r.value : null;
  };

// The machine tells the control plane about a second after it answered.
export async function untilListed(
  inventory: Pick<InventoryStore, 'reloadMachine'>,
  machineId: string,
  shows: (r: ResourceListResponse) => boolean,
): Promise<boolean> {
  for (let tries = 20; tries > 0; tries--) {
    const r = await inventory.reloadMachine(machineId);
    if (r !== null && shows(r)) return true;
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

export interface Ran {
  what: 'done' | 'changed' | 'refused';
  // The state after an operation that named the one before: all that is in it is known here.
  rev?: string;
  error?: OpError;
}

export async function runAccess(
  { api, signaling, workspace }: Pick<Lem, 'api' | 'signaling' | 'workspace'>,
  id: string,
  doc: OperationDoc,
  turnMs?: number,
): Promise<Ran> {
  const out = await runOperation(api, signaling, workspace, id, doc, undefined, {
    signal: workspace.signal,
    ...(turnMs !== undefined && { turnMs }),
  });
  if (out.ok) return { what: 'done', ...('rev' in doc.args && out.rev !== undefined && { rev: out.rev }) };
  return { what: out.error.code === 'changed' ? 'changed' : 'refused', error: out.error };
}

export class AccessRefused extends Error {}

const CHANGED = 'Access changed. Check it and try again.';
const PORT_IN_USE = 'port in use';
const UNTOLD = 'The machine could not be checked. Try again.';

// What a machine says of a refusal is for its own journal.
export function refusalText({ code, message }: Pick<OpError, 'code' | 'message'>): string {
  switch (code) {
    case 'changed':
      return CHANGED;
    case 'name_taken':
      return 'This machine already has a service with that name.';
    case 'too_large':
      return 'This machine has no room for more.';
    // The page's own words: the machine has none for it.
    case 'expired':
      return message;
    default:
      return message === PORT_IN_USE
        ? 'Another service uses this port.'
        : 'The machine refused this. Try again.';
  }
}

const refusedBy = ({ error }: Ran): AccessRefused =>
  new AccessRefused(error === undefined ? UNTOLD : refusalText(error));

async function look(d: AccessOps, at: string) {
  if (underLock(d.lem.lock.view, at)) await report(d.lem.lock, at);
  const list = await d.inventory.reloadMachine(at);
  if (list?.access_rev === undefined) throw new AccessRefused(UNTOLD);
  return { rev: list.access_rev, told: accessOf(d.lem.lock.view, at, list) };
}

async function toldAgain(d: AccessOps, at: string): Promise<void> {
  if (underLock(d.lem.lock.view, at)) await report(d.lem.lock, at).catch(() => {});
}

export type To = { kind: 'network' } | { kind: 'machine'; id: string; name: string };

// To that very key: what a machine was given under another it cannot use.
const isFor = ({ resource, ended, grantee }: HeldGrant, service: string, to: MachineGrantee): boolean =>
  resource === service &&
  ended !== true &&
  (to.kind === 'machine' && grantee.kind === 'machine'
    ? grantee.machine === to.machine && grantee.key_version === to.key_version && grantee.key_id === to.key_id
    : grantee.kind === to.kind);

// One that finds the access there changed ends the press: the person is shown it as it is now.
export async function giveAccess(
  d: AccessOps,
  at: string,
  service: string,
  all: readonly To[],
): Promise<void> {
  let gave = 0;
  try {
    const { rev: first, told } = await look(d, at);
    let rev = first;
    for (const to of all) {
      const now = Date.now();
      const grantee = granteeOf(d.known(), at, to);
      if (grantee === null) throw new AccessRefused(UNTOLD);
      if (told.grants.some((g) => isFor(g, service, grantee) && g.not_after > now)) continue;
      const out = await runAccess(
        d.lem,
        at,
        {
          kind: 'link.grant',
          key: opKey(),
          target: { kind: 'service', id: service },
          args: {
            rev,
            grant_id: `mgr_${ulid()}`,
            grantee,
            not_after: longestEnd(now),
            display: to.kind === 'network' ? 'All machines' : to.name,
          },
        },
        TURN_MS,
      );
      if (out.what === 'changed') await look(d, at);
      if (out.what !== 'done') throw refusedBy(out);
      rev = out.rev ?? rev;
      gave++;
    }
  } finally {
    if (gave > 0) {
      const had = listsOf(d.inventory)(at)?.machine_grants?.length ?? 0;
      await untilListed(d.inventory, at, (r) => (r.machine_grants?.length ?? 0) >= had + gave);
      await toldAgain(d, at);
      d.inventory.accessMoved();
    }
  }
}

function granteeOf(k: Known, at: string, to: To): MachineGrantee | null {
  if (to.kind === 'network') return { kind: 'network' };
  const key = keyOf(k, to.id, at);
  return key === null ? null : { kind: 'machine', ...key };
}

// The machine ends it now. Where it does not answer, the control plane keeps the message for it.
export async function takeAccess(d: AccessOps, at: string, all: readonly HeldGrant[]): Promise<void> {
  const isUp = d.known().machines.some((m) => m.machine_id === at && m.online);
  for (const g of all) {
    const done =
      isUp && (await runAccess(d.lem, at, revocation(g), TURN_MS).catch(() => null))?.what === 'done';
    if (!done) await d.lem.api.revokeMachineGrant(at, g.id);
  }
  const isGone = (r: ResourceListResponse) =>
    all.every((g) => r.machine_grants?.find((x) => x.id === g.id)?.ending !== undefined || !has(r, g.id));
  await untilListed(d.inventory, at, isGone);
  if (isUp) await toldAgain(d, at);
  d.inventory.accessMoved();
}

const has = (r: ResourceListResponse, id: string): boolean =>
  r.machine_grants?.some((g) => g.id === id) === true;

// Everything but the port is as the machine has it.
export async function setPort(
  d: AccessOps,
  at: string,
  id: string,
  listen: HeldLink['listen'],
): Promise<void> {
  for (let left = 1; ; left--) {
    const { rev, told } = await look(d, at);
    const l = told.links.find((x) => x.id === id);
    const pair = l && typedPair(l.label ?? (await d.lem.names?.link(at, l)));
    if (l === undefined || pair == null || l.ended === true) throw new AccessRefused(CHANGED);
    const isTrusted = mayTrust(d.known(), at, l.host);
    if (listen !== undefined && !isTrusted) throw new AccessRefused(CHANGED);
    const row = { id, host: l.host, resource: l.resource, ...(listen && { listen }) };
    const doc = setting(at, rev, row, pair, isTrusted ? longestEnd(Date.now()) : l.not_after);
    const out = await runAccess(d.lem, at, doc, TURN_MS);
    if (out.what === 'refused') throw refusedBy(out);
    if (out.what === 'done') {
      await untilListed(
        d.inventory,
        at,
        (r) => r.links?.find((x) => x.id === id)?.listen?.port === listen?.port,
      );
      return toldAgain(d, at);
    }
    if (left === 0) throw refusedBy(out);
  }
}
