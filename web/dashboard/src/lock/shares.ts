// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Shares under Lock. The machine takes one only from the owner's browser, so this page proves it, and
// says of a share only what the machine has signed. The control plane still says whose name and which
// label go with an ID, and it keeps the record a guest's connection needs.
//
// With Lock off nothing here changes what is asked or shown.

import { ProblemError } from '@/api/client';
import { OPERATION_TEXT, runOperation } from '@/api/operations';
import type { OpError, OperationDoc, ShareItem, ShareRole } from '@/api/types';
import type { Lem } from '@/app-context';
import { opKey } from '@/lib/ids';
import { failText, isAppId, isOver, MAX_LIFETIME, plain } from '@/lib/sharing';
import { LockStop, type Lock, type LockView, type MachineShare } from './keeper';

export type ShareDeps = Pick<Lem, 'api' | 'signaling' | 'workspace' | 'lock'>;

// Two clocks differ a little, and the machine refuses an end past the longest term. Taken off every
// end this browser sets.
export const END_MARGIN_MS = 5 * 60_000;
const MINUTE = 60_000;
export const REPORT_MS = 10_000;
// A machine that was just handed a Change writes it and ends its sessions first.
export const TAKEN_MS = 30_000;

// Whether this machine is held to Lock, by this browser's own store and what the machine signed. One
// that has not answered, or whose key is not believed, counts as locked: silence proves nothing.
export function underLock(v: LockView, machineId: string): boolean {
  if (v.state === 'off') return false;
  const stands = v.machines.get(machineId)?.stands;
  return stands !== 'never' && stands !== 'unlocked';
}

// The end of a new share, to the minute, so that what is signed is what the screen shows. From this
// browser's clock alone.
export function shareEnd(role: ShareRole, lifetime: number, now: number): number {
  const end = now - END_MARGIN_MS + Math.min(lifetime, MAX_LIFETIME[role]) * 1000;
  return Math.floor(end / MINUTE) * MINUTE;
}

// The end a share that was there before is proven again with: its own. One from before Lock is by the
// control plane's clock, so one that is longer than any share may be is cut or refused.
export function keptEnd(role: ShareRole, was: number, now: number): number | 'over' | 'late' {
  const longest = now + MAX_LIFETIME[role] * 1000;
  if (was <= now) return 'over';
  if (was > longest + END_MARGIN_MS) return 'late';
  const most = longest - END_MARGIN_MS;
  return was <= most ? was : Math.floor(most / MINUTE) * MINUTE;
}

const ROLES: readonly string[] = Object.keys(MAX_LIFETIME);
const isRole = (r: string): r is ShareRole => ROLES.includes(r);

// What the machine's signed answers to this page's own grants said, until its next report.
const given = new WeakMap<Lock, Map<string, { share: MachineShare; at: number }>>();

function remember(lock: Lock, share: MachineShare): void {
  const m = given.get(lock) ?? new Map<string, { share: MachineShare; at: number }>();
  m.set(share.id, { share, at: Date.now() });
  given.set(lock, m);
}

// The share as the machine holds it, by its last signed word; null where it has not said.
export function machineShare(lock: Lock, machineId: string, id: string): MachineShare | null {
  const mv = lock.view.machines.get(machineId);
  const mine = given.get(lock)?.get(id);
  // A report counts whole seconds: one of the same second may be from before the grant.
  if (mine !== undefined && (mv?.at ?? 0) * 1000 <= mine.at) return mine.share;
  const s = mv?.shares?.find((x) => x.id === id);
  return s !== undefined && isRole(s.role) ? s : null;
}

export type OnMachine =
  // Lock has no part in it: as the control plane tells it.
  | 'told'
  | 'open'
  // It lets nobody in until it is proven again.
  | 'ended'
  // The control plane says it is active, and the machine has not.
  | 'unconfirmed'
  // The control plane says it is over, or does not list it, and the machine still lets the guest in.
  | 'lingers';

export interface Seen {
  share: ShareItem;
  on: OnMachine;
}

// A share with the machine's word in place of the control plane's wherever there is one. A name goes
// only with the ID it was given for.
function asHeld(s: ShareItem, m: MachineShare): ShareItem {
  const out: ShareItem = {
    ...s,
    state: 'active',
    resource: m.resource,
    role: m.role as ShareRole,
    grantee_id: m.grantee,
    not_after: m.notAfter,
  };
  delete out.held;
  if (m.held) out.held = 'listener_changed';
  if (m.resource !== s.resource) {
    delete out.resource_label;
    delete out.upstream;
  }
  if (m.grantee !== s.grantee_id) {
    out.grantee_name = '';
    delete out.grantee_email;
    delete out.grantee_provider;
    delete out.grantee_since;
    delete out.email;
  }
  return out;
}

export function seen(s: ShareItem, lock: Lock, now: number = Date.now()): Seen {
  const over = isOver(s);
  if ((s.state !== 'active' && !over) || !underLock(lock.view, s.machine_id)) return { share: s, on: 'told' };
  const m = machineShare(lock, s.machine_id, s.id);
  if (over) {
    if (m === null || m.ended || m.notAfter <= now) return { share: s, on: 'told' };
    return { share: asHeld(s, m), on: 'lingers' };
  }
  if (m === null) return { share: s, on: 'unconfirmed' };
  return { share: asHeld(s, m), on: m.ended ? 'ended' : 'open' };
}

// The owner's list under Lock, with what a machine lets in and the control plane does not list.
export function seenAll(
  list: readonly ShareItem[],
  lock: Lock,
  alias: (machineId: string) => string | undefined,
  now: number = Date.now(),
): Seen[] {
  const out = list.map((s) => seen(s, lock, now));
  const known = new Set(list.map((s) => s.id));
  for (const [machineId, mv] of lock.view.machines) {
    if (!underLock(lock.view, machineId)) continue;
    for (const m of mv.shares ?? []) {
      if (known.has(m.id) || m.ended || m.notAfter <= now || !isRole(m.role)) continue;
      const bare: ShareItem = {
        id: m.id,
        machine_id: machineId,
        machine_alias: alias(machineId),
        resource: m.resource,
        role: m.role,
        state: 'active',
        lifetime: 0,
        created_at: 0,
        invite_expires_at: 0,
        owner_id: '',
        owner_name: '',
        owner_provider: '',
      };
      out.push({ share: asHeld(bare, m), on: 'lingers' });
    }
  }
  return out;
}

// Whether the owner may be told that this person has access.
export const hasAccess = (s: ShareItem, lock: Lock): boolean => {
  const { on } = seen(s, lock);
  return on === 'told' || on === 'open';
};

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new LockStop('silent')), ms);
    p.then(resolve, reject).finally(() => clearTimeout(t));
  });
}

export const report = (lock: Lock, machineId: string, ms = REPORT_MS): Promise<void> =>
  within(lock.taken(machineId), ms);

// Whether the machine has signed, since the owner stopped the share, that it lets nobody in on it. The
// message that ends a share is the control plane's to deliver, and it can keep it back.
export async function machineEnded(
  lock: Lock,
  machineId: string,
  id: string,
  since: number,
): Promise<boolean> {
  try {
    await report(lock, machineId);
  } catch {
    return false;
  }
  const mv = lock.view.machines.get(machineId);
  if (mv === undefined || mv.shares === null || mv.at === null || mv.at < Math.floor(since / 1000))
    return false;
  const s = mv.shares.find((x) => x.id === id);
  return s === undefined ? !mv.sharesCut : s.ended;
}

// The machine signed that it did not take the grant.
export class GrantRefused extends Error {
  constructor(readonly error: OpError) {
    super(error.message);
    this.name = 'GrantRefused';
  }
}

const FIXED: readonly string[] = Object.values(OPERATION_TEXT);

// The grant went out, or was about to, and the machine signed no answer. In fixed words.
export class Unproven extends Error {
  constructor(e: unknown) {
    super(e instanceof Error && FIXED.includes(e.message) ? e.message : OPERATION_TEXT.noAnswer);
    this.name = 'Unproven';
  }
}

export type ShareTrouble =
  // The machine took the grant, and the control plane has not recorded it: the guest cannot connect.
  | 'unrecorded'
  // The machine has not said that it holds this share, or could not tell.
  | 'unconfirmed'
  // It holds it with something other than what was shown.
  | 'changed'
  // The lock became known only after the press.
  | 'look'
  // The control plane speaks of a lock, and there is none on the machine.
  | 'no-lock';

export class ShareError extends Error {
  constructor(readonly what: ShareTrouble) {
    super(what);
    this.name = 'ShareError';
  }
}

interface Terms {
  id: string;
  machineId: string;
  resource: string;
  grantee: string;
  role: ShareRole;
  end: number;
  // For the line a terminal shows when the guest comes in.
  name?: string;
}

// What the wire allows for it: 128 bytes, no control or bidi character.
function display(name: string): string | undefined {
  let out = '';
  let size = 0;
  for (const ch of plain(name)) {
    size += new TextEncoder().encode(ch).length;
    if (size > 128) break;
    out += ch;
  }
  return out === '' ? undefined : out;
}

function grantDoc(t: Terms, repin: boolean): OperationDoc {
  const args = {
    grant_id: t.id,
    grantee: { kind: 'user' as const, sub: t.grantee },
    not_after: t.end,
  };
  if (isAppId(t.resource) && t.role === 'app.user')
    return {
      kind: 'share.grant',
      key: opKey(),
      target: { kind: 'app', id: t.resource },
      args: { ...args, role: t.role, ...(repin ? { repin: true as const } : {}) },
    };
  if (isAppId(t.resource) || t.role === 'app.user' || repin) throw new ShareError('changed');
  const shown = display(t.name ?? '');
  return {
    kind: 'share.grant',
    key: opKey(),
    target: { kind: 'terminal', id: t.resource },
    args: { ...args, role: t.role, ...(shown === undefined ? {} : { display: shown }) },
  };
}

// Resolves only on the machine's own signed yes.
async function prove(deps: ShareDeps, t: Terms, repin = false): Promise<void> {
  const { api, signaling, workspace, lock } = deps;
  const doc = grantDoc(t, repin);
  const out = await runOperation(api, signaling, workspace, t.machineId, doc, undefined, {
    signal: workspace.signal,
  }).catch((e: unknown) => {
    throw e instanceof LockStop ? e : new Unproven(e);
  });
  if (!out.ok) throw new GrantRefused(out.error);
  remember(lock, {
    id: t.id,
    resource: t.resource,
    grantee: t.grantee,
    role: t.role,
    notAfter: t.end,
    held: false,
    ended: false,
  });
}

const isLockedProblem = (e: unknown): boolean =>
  e instanceof ProblemError && e.problem.code === 'machine_locked';

// A browser that has held a lock may not have read it from its store yet, or may hold one that is over:
// the machine is asked before the control plane is believed.
const unsettled = (v: LockView): boolean => v.known && v.state === 'off';

export interface Offer {
  share: ShareItem & { grantee_id: string };
  // The end on the screen when the button was pressed; used only under Lock.
  end: number;
}

// Gives a share that was accepted. The control plane is asked first: only then does it leave the
// machine's new share alone until it has recorded it, and it would otherwise revoke it as a stray.
export async function giveShare(deps: ShareDeps, { share, end }: Offer): Promise<ShareItem> {
  const { api, lock } = deps;
  const at = share.machine_id;
  const ask = () =>
    api.confirmShare(share.id, {
      grantee_id: share.grantee_id,
      role: share.role,
      lifetime: share.lifetime,
    });
  const shownLocked = underLock(lock.view, at);
  if (unsettled(lock.view)) await report(lock, at);
  const known = underLock(lock.view, at);
  // What the panel showed was for a machine without Lock: another end, and no word of what Lem decides.
  if (known && !shownLocked) throw new ShareError('look');
  // Before anything is sent: a touch takes longer than the control plane waits.
  if (known && lock.view.state !== 'open') throw new LockStop('unlock');
  let recorded = false;
  try {
    const done = await ask();
    // Read again: the lock may have become known while the control plane was answering.
    if (!underLock(lock.view, at)) return done;
    if (!known) throw new ShareError('look');
    recorded = true;
  } catch (e) {
    if (!isLockedProblem(e)) throw e;
    if (!known) {
      await lock.heed(at, 'pass_required');
      throw new ShareError(underLock(lock.view, at) ? 'look' : 'no-lock');
    }
    if (lock.view.state !== 'open') throw new LockStop('unlock');
  }
  await prove(deps, {
    id: share.id,
    machineId: at,
    resource: share.resource,
    grantee: share.grantee_id,
    role: share.role,
    end,
    name: share.grantee_name,
  });
  if (!recorded) {
    try {
      await ask();
    } catch (e) {
      if (e instanceof ProblemError && e.problem.code === 'reauth_required') throw e;
      throw new ShareError('unrecorded');
    }
  }
  return { ...share, state: 'active', not_after: end };
}

// Lets guests back in on an app whose program changed.
export async function continueShare(deps: ShareDeps, s: ShareItem): Promise<void> {
  const { api, lock } = deps;
  if (unsettled(lock.view)) await report(lock, s.machine_id);
  if (!underLock(lock.view, s.machine_id)) {
    try {
      await api.repinShare(s.id);
      return;
    } catch (e) {
      if (!isLockedProblem(e)) throw e;
      await lock.heed(s.machine_id, 'pass_required');
      if (!underLock(lock.view, s.machine_id)) throw new ShareError('no-lock');
      await report(lock, s.machine_id);
    }
  }
  if (lock.view.state !== 'open') throw new LockStop('unlock');
  await proveContinued(deps, s);
}

// The machine takes it only with the very end it holds, which the control plane does not know.
async function proveContinued(deps: ShareDeps, s: ShareItem): Promise<void> {
  const m = machineShare(deps.lock, s.machine_id, s.id);
  if (m === null || m.ended) throw new ShareError('unconfirmed');
  if (m.grantee !== s.grantee_id || m.resource !== s.resource || m.role !== s.role)
    throw new ShareError('changed');
  await prove(
    deps,
    {
      id: m.id,
      machineId: s.machine_id,
      resource: m.resource,
      grantee: m.grantee,
      role: s.role,
      end: m.notAfter,
    },
    true,
  );
}

// A share as it was shown when the owner chose to keep it. Only this is proven, and only while the
// machine holds the same.
export interface KeptShare extends Terms {
  // Its end as it was; end is what it is proven with.
  was: number;
}

export function keepable(s: ShareItem, now: number = Date.now()): KeptShare | 'over' | 'late' {
  if (s.grantee_id === undefined || s.not_after === undefined) return 'over';
  const end = keptEnd(s.role, s.not_after, now);
  if (typeof end === 'string') return end;
  return {
    id: s.id,
    machineId: s.machine_id,
    resource: s.resource,
    grantee: s.grantee_id,
    role: s.role,
    was: s.not_after,
    end,
    name: s.grantee_name,
  };
}

export async function keepShare(deps: ShareDeps, k: KeptShare): Promise<void> {
  if (deps.lock.view.state !== 'open') throw new LockStop('unlock');
  const m = machineShare(deps.lock, k.machineId, k.id);
  if (m === null) throw new ShareError('unconfirmed');
  if (m.grantee !== k.grantee || m.resource !== k.resource || m.role !== k.role)
    throw new ShareError('changed');
  // Proven already, here or in another browser.
  if (!m.ended && m.notAfter === k.end) return;
  if (m.notAfter !== k.was) throw new ShareError('changed');
  await prove(deps, k);
}

// After a Change that ended every share: each machine signs that it took it, then is given what the
// owner kept. One failure stops nothing else, and every share gets its answer: null for kept.
export async function keepShares(
  deps: ShareDeps,
  kept: readonly KeptShare[],
  told: (id: string, why: unknown) => void,
): Promise<void> {
  const machines = new Map<string, KeptShare[]>();
  for (const k of kept) machines.set(k.machineId, [...(machines.get(k.machineId) ?? []), k]);
  await Promise.all(
    [...machines].map(async ([machineId, ks]) => {
      try {
        await report(deps.lock, machineId, TAKEN_MS);
      } catch (e) {
        for (const k of ks) told(k.id, e);
        return;
      }
      for (const k of ks)
        await keepShare(deps, k).then(
          () => told(k.id, null),
          (e: unknown) => told(k.id, e),
        );
    }),
  );
}

// Why a grant was not finished, in words a person can act on.
export function shareTrouble(e: unknown, alias: string, app: boolean): string {
  const machine = plain(alias);
  if (e instanceof ShareError)
    switch (e.what) {
      case 'unrecorded':
        return `${machine} took it, but Lem has not recorded it, so they can't connect yet. Try again.`;
      case 'unconfirmed':
        return `${machine} hasn't confirmed this share.`;
      case 'changed':
        return `${machine} holds this share with other details. Nothing was given.`;
      case 'look':
        return `${machine} is locked. Look at the end shown now, then give access.`;
      case 'no-lock':
        return "Couldn't finish. Try again.";
    }
  if (e instanceof GrantRefused)
    switch (e.error.code) {
      case 'invalid_argument':
        return "This invitation can't be used any more. Invite them again.";
      case 'not_found':
        return `The ${app ? 'app' : 'terminal'} is no longer on ${machine}.`;
      case 'unavailable':
        return app
          ? "The app isn't running. Start the app and try again."
          : `${machine} can't take shares right now. Try again in a moment.`;
      default:
        return plain(e.error.message, 200) || 'The machine refused.';
    }
  return e instanceof LockStop || e instanceof Unproven ? e.message : failText(e);
}

export const GUEST_LINE = 'Until this share ends, your machine relies on Lem to say who the guest is.';
