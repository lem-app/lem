// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Shares under Lock. The machine takes one only from the owner's browser, so this page proves it, and
// says of a share only what the machine has signed. The control plane still says whose name and which
// label go with an ID, and it keeps the record a guest's connection needs.
//
// With Lock off nothing here changes what is asked or shown.

import { ProblemError } from '@/api/client';
import { NOT_AFTER_SLACK_MS, OPERATION_TEXT, OPERATION_TIMING, runOperation } from '@/api/operations';
import type { OpError, OperationDoc, ShareItem, ShareRole } from '@/api/types';
import type { Lem } from '@/app-context';
import { opKey } from '@/lib/ids';
import { failText, isAppId, MAX_LIFETIME, plain } from '@/lib/sharing';
import { LockStop, type Lock, type LockView, type MachineShare } from './keeper';

export type ShareDeps = Pick<Lem, 'api' | 'signaling' | 'workspace' | 'lock'>;

// Two clocks differ a little, and the machine refuses an end past the longest term. Taken off every
// end this browser sets.
export const END_MARGIN_MS = 5 * 60_000;
const MINUTE = 60_000;
export const REPORT_MS = 10_000;
// A machine that was just handed a Change writes it and ends its sessions first.
export const TAKEN_MS = 30_000;

// Whether this machine is held to Lock. One that has not said "off" is, and every machine while the
// browser's own store is not read or cannot be: silence proves nothing. Once the lock is over, only a
// machine that has yet to sign for that is.
export function underLock(v: LockView, machineId: string): boolean {
  if (v.kept === 'loading' || v.kept === 'unreadable') return true;
  if (v.kept === 'none') return false;
  const m = v.machines.get(machineId);
  if (m?.off === true) return false;
  return v.state !== 'off' || m?.behind === true || m?.other === true;
}

// Whether this machine takes nothing from this browser before a touch: it has no pass, or one for another
// lock than the machine's.
export const needsTouch = (v: LockView, machineId: string): boolean =>
  v.state === 'locked' || v.machines.get(machineId)?.other === true;

// underLock by the machine's word of now: another browser may have locked it since. Throws where that
// word is needed and does not come.
async function heldToLock(lock: Lock, machineId: string): Promise<boolean> {
  if (lock.view.state !== 'off' && underLock(lock.view, machineId)) return true;
  try {
    await report(lock, machineId);
  } catch (e) {
    const over = lock.view.state === 'off';
    // A machine without the lock turns the question down. Once the lock is over, no answer from one that
    // never had it says nothing against it either.
    const plain: readonly string[] = over ? ['refused', 'ended', 'silent', 'old'] : ['refused', 'ended'];
    if (underLock(lock.view, machineId) || !(e instanceof LockStop) || !plain.includes(e.what)) throw e;
  }
  return underLock(lock.view, machineId);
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

// What this page's own grants came to, until a report later than them that carries shares.
interface Given {
  machineId: string;
  // As it was shown when the owner gave it: whose name goes with the ID.
  item: ShareItem | null;
  share: MachineShare;
  // The machine signed that it took it. Otherwise no answer came, and it may have.
  sure: boolean;
  // What the machine had told of its shares by then: anything else it tells is from after the grant.
  before: readonly MachineShare[] | null;
  // Until then, in Unix milliseconds, an unanswered grant may still reach the machine.
  until: number;
}
const given = new WeakMap<Lock, Map<string, Given>>();
const keyOf = (machineId: string, id: string): string => `${machineId} ${id}`;

function remember(lock: Lock, g: Given): void {
  const m = given.get(lock) ?? new Map<string, Given>();
  const key = keyOf(g.machineId, g.share.id);
  // No answer to a second grant does not undo the first, as long as no report did.
  if (!g.sure && ownGrant(lock, g.machineId, g.share.id)?.sure === true) return;
  m.set(key, g);
  given.set(lock, m);
}

// The share as the machine last reported it.
function reported(v: LockView, machineId: string, id: string): MachineShare | null {
  const s = v.machines.get(machineId)?.shares?.find((x) => x.id === id);
  return s !== undefined && isRole(s.role) ? s : null;
}

// What this page gave, where no report settles it.
function ownGrant(lock: Lock, machineId: string, id: string): Given | null {
  const g = given.get(lock)?.get(keyOf(machineId, id));
  if (g === undefined) return null;
  const shares = lock.view.machines.get(machineId)?.shares ?? null;
  if (g.sure) return shares !== null && shares !== g.before ? null : g;
  const s = reported(lock.view, machineId, id);
  return s !== null && !s.ended ? null : g;
}

interface Word {
  share: MachineShare;
  sure: boolean;
  // Whether the machine lets the guest in, as far as it has said.
  open: boolean;
}

// The share as the machine holds it, by its last signed word; null where it has not said.
export function machineWord(
  lock: Lock,
  machineId: string,
  id: string,
  now: number = Date.now(),
): Word | null {
  const own = ownGrant(lock, machineId, id);
  if (own !== null) return { share: own.share, sure: own.sure, open: own.share.notAfter > now };
  const s = reported(lock.view, machineId, id);
  // Its date decides nothing: this browser's clock may be ahead of the machine's.
  return s === null ? null : { share: s, sure: true, open: !s.ended };
}

export type OnMachine =
  // Lock has no part in it: as the control plane tells it.
  | 'told'
  | 'open'
  // It lets nobody in until it is proven again.
  | 'ended'
  // The control plane says it is active, and the machine has not.
  | 'unconfirmed'
  // The machine was asked to take it and gave no answer: it may let the guest in.
  | 'maybe'
  // The machine lets the guest in, and the control plane calls it anything but active, or does not list it.
  | 'lingers';

export interface Seen {
  share: ShareItem;
  on: OnMachine;
  // As the control plane has it, where it still waits for the owner to give access.
  waits?: ShareItem;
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
  if (!underLock(lock.view, s.machine_id)) return { share: s, on: 'told' };
  const w = machineWord(lock, s.machine_id, s.id, now);
  if (s.state === 'active') {
    if (w === null) return { share: s, on: 'unconfirmed' };
    return { share: asHeld(s, w.share), on: !w.sure ? 'maybe' : w.share.ended ? 'ended' : 'open' };
  }
  // Whatever else the control plane calls it, the machine's word goes first.
  if (w === null || !w.open) return { share: s, on: 'told' };
  const out: Seen = { share: asHeld(s, w.share), on: w.sure ? 'lingers' : 'maybe' };
  return s.state === 'accepted' ? { ...out, waits: s } : out;
}

// The owner's list under Lock, with what a machine lets in and the control plane does not list, or lists
// for another machine.
export function seenAll(
  list: readonly ShareItem[],
  lock: Lock,
  alias: (machineId: string) => string | undefined,
  now: number = Date.now(),
): Seen[] {
  const out = list.map((s) => seen(s, lock, now));
  const listed = new Set(list.map((s) => keyOf(s.machine_id, s.id)));
  const more = new Map<string, { machineId: string; id: string; item: ShareItem | null }>();
  for (const [machineId, mv] of lock.view.machines)
    for (const m of mv.shares ?? []) more.set(keyOf(machineId, m.id), { machineId, id: m.id, item: null });
  for (const [key, g] of given.get(lock) ?? [])
    more.set(key, { machineId: g.machineId, id: g.share.id, item: g.item });
  for (const [key, { machineId, id, item }] of more) {
    if (listed.has(key) || !underLock(lock.view, machineId)) continue;
    const w = machineWord(lock, machineId, id, now);
    if (w === null || !w.open) continue;
    const bare: ShareItem = item ?? {
      id,
      machine_id: machineId,
      machine_alias: alias(machineId),
      resource: w.share.resource,
      role: w.share.role as ShareRole,
      state: 'active',
      lifetime: 0,
      created_at: 0,
      invite_expires_at: 0,
      owner_id: '',
      owner_name: '',
      owner_provider: '',
    };
    out.push({ share: asHeld(bare, w.share), on: w.sure ? 'lingers' : 'maybe' });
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

// Once it resolves, what the view has of the machine's shares is from after it was asked.
export async function report(lock: Lock, machineId: string, ms = REPORT_MS): Promise<void> {
  const asked = Date.now();
  await within(lock.taken(machineId), ms);
  if (lock.view.machines.get(machineId)?.shares == null) return;
  // A grant without an answer that has not shown up by now never arrived.
  for (const [key, g] of given.get(lock) ?? [])
    if (g.machineId === machineId && !g.sure && g.until < asked) given.get(lock)?.delete(key);
}

// Whether the machine has signed, since the owner stopped the share, that it lets nobody in on it. The
// message that ends a share is the control plane's to deliver, and it can keep it back.
export async function machineEnded(lock: Lock, machineId: string, id: string): Promise<boolean> {
  try {
    await report(lock, machineId);
  } catch {
    return false;
  }
  const mv = lock.view.machines.get(machineId);
  if (mv === undefined || mv.shares === null) return false;
  // A grant that got no answer may still be on its way to it.
  if (ownGrant(lock, machineId, id)?.sure === false) return false;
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
  // The machine took the grant, and the control plane says it has not recorded it. Whether the guest can
  // connect is then the control plane's word alone.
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

// A grant that failed may have left an earlier one of the same share standing: what the lists say of it
// is then the machine's to tell. Nobody waits for it.
const readAgain = (lock: Lock, machineId: string): void => void report(lock, machineId).catch(() => {});

// Resolves only on the machine's own signed yes.
async function prove(deps: ShareDeps, t: Terms, item: ShareItem | null, repin = false): Promise<void> {
  const { api, signaling, workspace, lock } = deps;
  const doc = grantDoc(t, repin);
  const share: MachineShare = {
    id: t.id,
    resource: t.resource,
    grantee: t.grantee,
    role: t.role,
    notAfter: t.end,
    held: false,
    ended: false,
  };
  const before = lock.view.machines.get(t.machineId)?.shares ?? null;
  // The machine takes the operation until then, however late it is handed over.
  const latest = Date.now() + OPERATION_TIMING.timeoutMs + NOT_AFTER_SLACK_MS;
  const out = await runOperation(api, signaling, workspace, t.machineId, doc, undefined, {
    signal: workspace.signal,
  }).catch((e: unknown) => {
    // Stopped before it went out: the machine has nothing of it.
    if (e instanceof LockStop && !e.sent) throw e;
    remember(lock, { machineId: t.machineId, item, share, sure: false, before, until: latest });
    readAgain(lock, t.machineId);
    throw e instanceof LockStop ? e : new Unproven(e);
  });
  if (!out.ok) {
    readAgain(lock, t.machineId);
    throw new GrantRefused(out.error);
  }
  remember(lock, { machineId: t.machineId, item, share, sure: true, before, until: 0 });
}

const isLockedProblem = (e: unknown): boolean =>
  e instanceof ProblemError && e.problem.code === 'machine_locked';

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
  // Not even a turn of the loop where there never was a lock.
  const known = lock.view.kept !== 'none' && (await heldToLock(lock, at));
  // What the panel showed was for a machine without Lock: another end, and no word of what Lem decides.
  if (known && !shownLocked) throw new ShareError('look');
  // Before anything is sent: a touch takes longer than the control plane waits.
  if (known && (lock.view.state !== 'open' || needsTouch(lock.view, at))) throw new LockStop('unlock');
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
  await prove(
    deps,
    {
      id: share.id,
      machineId: at,
      resource: share.resource,
      grantee: share.grantee_id,
      role: share.role,
      end,
      name: share.grantee_name,
    },
    share,
  );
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
  if (lock.view.kept === 'none' || !(await heldToLock(lock, s.machine_id))) {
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
  const m = machineWord(deps.lock, s.machine_id, s.id)?.share ?? null;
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
    s,
    true,
  );
}

// A share as it was shown when the owner chose to keep it. Only this is proven, and only while the
// machine holds the same.
export interface KeptShare extends Terms {
  // Its end as it was; end is what it is proven with.
  was: number;
  item: ShareItem;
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
    item: s,
  };
}

export async function keepShare(deps: ShareDeps, k: KeptShare): Promise<void> {
  if (deps.lock.view.state !== 'open') throw new LockStop('unlock');
  // The report alone: what this page gave before the Change has ended with it.
  const m = reported(deps.lock.view, k.machineId, k.id);
  if (m === null) throw new ShareError('unconfirmed');
  if (m.grantee !== k.grantee || m.resource !== k.resource || m.role !== k.role)
    throw new ShareError('changed');
  // Proven already, here or in another browser. The end of one that is over is nobody's word.
  if (!m.ended && m.notAfter === k.end) return;
  if (!m.ended) throw new ShareError('changed');
  await prove(deps, k, k.item);
}

// After a Change that ended every share: each machine signs that it took it, then is given what the
// owner kept. One failure stops nothing else, and every share gets its answer: null for kept.
export async function keepShares(
  deps: ShareDeps,
  kept: readonly KeptShare[],
  told: (id: string, why: unknown) => void,
  // Resolves once this machine has signed that it took the Change.
  took: (machineId: string) => Promise<void> = (id) => report(deps.lock, id, TAKEN_MS),
): Promise<void> {
  const machines = new Map<string, KeptShare[]>();
  for (const k of kept) machines.set(k.machineId, [...(machines.get(k.machineId) ?? []), k]);
  await Promise.all(
    [...machines].map(async ([machineId, ks]) => {
      try {
        await took(machineId);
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

// Why a grant was not finished, in words a person can act on. No name stands in them: a machine or a
// person could be called something that turns the sentence round.
export function shareTrouble(e: unknown, app: boolean): string {
  if (e instanceof ShareError)
    switch (e.what) {
      case 'unrecorded':
        return "The machine took it, and the guest may have access. Lem hasn't recorded it yet: try again.";
      case 'unconfirmed':
        return UNCONFIRMED;
      case 'changed':
        return 'The machine holds this share with other details. It was not given again.';
      case 'look':
        return 'This machine is locked. Look at the end shown now, then give access.';
      case 'no-lock':
        return "Couldn't finish. Try again.";
    }
  if (e instanceof GrantRefused)
    switch (e.error.code) {
      case 'invalid_argument':
        return "This invitation can't be used any more. Invite them again.";
      case 'not_found':
        return `The ${app ? 'app' : 'terminal'} is no longer on the machine.`;
      case 'unavailable':
        return app
          ? "The app isn't running. Start the app and try again."
          : "The machine can't take shares right now. Try again in a moment.";
      default:
        return plain(e.error.message, 200) || 'The machine refused.';
    }
  if (isSilent(e)) return OFFLINE;
  return e instanceof LockStop || e instanceof Unproven ? e.message : failText(e);
}

export const OFFLINE = 'Offline';
export const isSilent = (e: unknown): boolean => e instanceof LockStop && e.what === 'silent' && !e.sent;
export const NOT_ENDED = "The machine hasn't confirmed that this share ended.";
export const UNCONFIRMED = "The machine hasn't confirmed this share.";

export const GUEST_LINE = 'Until this share ends, your machine relies on Lem to say who the guest is.';
