// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

/**
 * Sharing a terminal or an app with another Lem user (ADR-0010, ADR-0013;
 * the API is docs/design/sharing-api.md, the screens docs/design/sharing.md):
 * the words the screens use for roles, states, expiries and refusals, and
 * the invitation link.
 *
 * Every name, email, machine alias and terminal label in a share comes from
 * an identity provider or another user. The control plane sanitises them;
 * the dashboard also removes control, format (bidi) and separator
 * characters before showing one (plain), renders it only as a React text
 * node, never builds a URL, style or attribute from it unencoded, and
 * truncates it where space is short, with the whole text as its title.
 */

import { ProblemError } from '@/api/client';
import { navigate } from '@/lib/router';
import type { EndReason, ShareItem, ShareRole } from '@/api/types';

/** How often the share lists are read while a page that shows them is open
 * (sharing-api.md §4: there is no push in phase 1). */
export const SHARE_POLL_MS = 10_000;
/** How often presence is read while a shared terminal's tab is shown (§6). */
export const PRESENCE_POLL_MS = 2_000;

/** The free plan's sharing limits (sharing-api.md §8): the refusal does not
 * say which limit it hit, so the dashboard tells them apart by its lists. */
export const FREE_LIMITS = { pending: 20, perTerminal: 10, active: 25 } as const;

/** A string from the API with control, format (bidi overrides, zero-width)
 * and line or paragraph separator characters removed, and capped. */
export function plain(s: string, max = 256): string {
  const out = s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

/** Double quotes, straight and typographic (“ ” „ ‟ ″ ‶ 〃 〝 〞 〟 ＂). */
const DOUBLE_QUOTES = /["“”„‟″‶〃〝〞〟＂]/g;

/** A name another person chose, in a note: quoted, plain, at most 48
 * characters, so the note's own words stay Lem's. */
export function toastName(s: string): string {
  // Its own double quotes go: a name cannot close the quotes around it.
  const p = plain(s.replace(DOUBLE_QUOTES, '')).replace(/\s{2,}/g, ' ');
  return `"${p.length > 48 ? `${p.slice(0, 47)}…` : p}"`;
}

export const ROLE_LABEL: Record<ShareRole, string> = {
  'terminal.viewer': 'Can view',
  'terminal.typist': 'Can type',
  'app.user': 'Can use',
};

/** The roles a terminal can be shared with, in the order offered. */
export const TERMINAL_ROLES = ['terminal.viewer', 'terminal.typist'] as const;
export type TerminalRole = (typeof TERMINAL_ROLES)[number];

/** An app's ID (app_ and a ULID), as against a terminal's (trm_). */
export const isAppId = (id: string): boolean => id.startsWith('app_');
/** A share of an app ("Can use", ADR-0013), as against a terminal's. */
export const isAppShare = (s: Pick<ShareItem, 'resource'>): boolean => isAppId(s.resource);
/** What a share's resource is called in a sentence. */
export type Noun = 'terminal' | 'app';
export const nounOf = (id: string): Noun => (isAppId(id) ? 'app' : 'terminal');

/** What a role lets the other person do, in one plain line (ADR-0010 §7.1). */
export function roleLine(role: ShareRole, machine: string): string {
  switch (role) {
    case 'terminal.viewer':
      return "Sees everything in this terminal, including earlier output. Can't type.";
    case 'terminal.typist':
      return `Can run any command as you on ${machine}, read and change your files, and open your other terminals there.`;
    case 'app.user':
      return `Can use this app as you can from ${machine}.`;
  }
}

/** The same, said to the person invited (owner and machine: cleaned). */
export function inviteeRoleLine(role: ShareRole, owner: string, machine: string): string {
  switch (role) {
    case 'terminal.viewer':
      return "You see everything in this terminal, including earlier output. You can't type in it.";
    case 'terminal.typist':
      return `You can type in this terminal. Commands you run act as ${owner} on ${machine}. You'll sign in again before you type.`;
    case 'app.user':
      // ADR-0013 §11's accept page.
      return `You use this app as ${owner} can. ${owner} and the app can see what you do in it. It runs in your browser like any website; Lem never asks you to sign in inside it.`;
  }
}

const HOUR = 3600;
const DAY = 24 * HOUR;

/** The expiries offered, in seconds (sharing.md §3.1): no "never". */
const LIFETIMES = [HOUR, 8 * HOUR, DAY, 7 * DAY, 30 * DAY, 90 * DAY] as const;

/** The longest a role's access can last (ADR-0010 §8.2, ADR-0013 §4). */
export const MAX_LIFETIME: Record<ShareRole, number> = {
  'terminal.viewer': 90 * DAY,
  'terminal.typist': 30 * DAY,
  'app.user': 90 * DAY,
};

export const DEFAULT_LIFETIME: Record<ShareRole, number> = {
  'terminal.viewer': 7 * DAY,
  'terminal.typist': DAY,
  'app.user': 7 * DAY,
};

export function lifetimes(role: ShareRole): number[] {
  return LIFETIMES.filter((s) => s <= MAX_LIFETIME[role]);
}

/** "1 hour", "8 hours", "7 days". */
export function durationText(seconds: number): string {
  if (seconds % DAY === 0 && seconds >= 2 * DAY) return `${seconds / DAY} days`;
  if (seconds % HOUR === 0) return seconds === HOUR ? '1 hour' : `${seconds / HOUR} hours`;
  const min = Math.max(1, Math.round(seconds / 60));
  return min === 1 ? '1 minute' : `${min} minutes`;
}

/** How long until `at`: "6 days left", "3 hours left", "under an hour left". */
export function timeLeft(at: number, now: number = Date.now()): string {
  const s = Math.floor((at - now) / 1000);
  if (s <= 0) return 'ending now';
  if (s < HOUR) return 'under an hour left';
  if (s < 2 * DAY) {
    const h = Math.floor(s / HOUR);
    return h === 1 ? '1 hour left' : `${h} hours left`;
  }
  return `${Math.floor(s / DAY)} days left`;
}

/** A date and time, as the browser's locale writes them. */
export function dateText(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** How long an account has existed, for telling a new account from the
 * person meant: "joined Lem 3 days ago", "on Lem since Mar 2025". */
export function accountAge(since: number, now: number = Date.now()): string {
  const days = Math.floor((now - since) / (DAY * 1000));
  if (days < 1) return 'joined Lem today';
  if (days < 31) return days === 1 ? 'joined Lem yesterday' : `joined Lem ${days} days ago`;
  return `on Lem since ${new Date(since).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}`;
}

export type Side = 'owner' | 'grantee';

/** Pending: no access yet, and still able to become a share. */
export const isPending = (s: ShareItem): boolean => s.state === 'invited' || s.state === 'accepted';
/** Over: nothing more can happen to it. */
export const isOver = (s: ShareItem): boolean => !isPending(s) && s.state !== 'active';

/** The terminal's or app's name, or a stand-in when the engine has not
 * reported one. */
export const resourceName = (s: ShareItem): string =>
  plain(s.resource_label ?? '') || (isAppShare(s) ? 'App' : 'Terminal');
/** The machine's name, likewise. */
export const machineName = (s: ShareItem): string => plain(s.machine_alias ?? '') || 'a machine';
export const ownerName = (s: ShareItem): string => plain(s.owner_name) || 'Unnamed account';

/** "Alice's laptop". */
export function ownersMachine(s: ShareItem): string {
  return `${ownerName(s)}'s ${plain(s.machine_alias ?? '') || 'machine'}`;
}

/** Who an owner's share is with: the account that accepted (or declined),
 * else the address it is bound to, else a link. 30 days after a share
 * ended only the account's ID is left (sharing-api.md §2). */
export function granteeName(s: ShareItem): string {
  if (s.grantee_name !== undefined) return plain(s.grantee_name) || 'Unnamed account';
  if (s.grantee_id !== undefined) return 'A former participant';
  if (s.email !== undefined) return plain(s.email);
  return isOver(s) ? 'Unused link' : 'Link invitation';
}

/** When an active share's access was given: its end less its lifetime. */
export const activatedAt = (s: ShareItem): number | null =>
  s.state === 'active' && s.not_after !== undefined ? s.not_after - s.lifetime * 1000 : null;

/** "Dec 10" (and the year when it is not this one). */
export function dayText(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/** The expiry hint under the form's "Access ends after". An invitation by
 * email gives access when it is accepted, and the sign-in it needs comes
 * before it is made (ADR-0010 §18); a link waits for the owner's confirm. */
export function expiryHint(role: ShareRole, byEmail = false): string {
  const tail = 'You can stop sharing at any time. If no one accepts, the invitation expires after 7 days.';
  if (byEmail) return `Starts when they accept. ${tail} You'll confirm it's you before it's sent.`;
  const base = `Starts when you give access. ${tail}`;
  return role === 'terminal.typist' ? `${base} You'll confirm it's you again when you give access.` : base;
}

const END_OWNER: Record<EndReason, string> = {
  resource_gone: 'The terminal no longer exists.',
  machine_removed: 'The machine was removed.',
  lost_on_machine: 'The machine no longer had it (reinstalled or reset). Share again.',
  owner_disabled: 'Your account was disabled.',
  grantee_disabled: 'Their account was disabled.',
  sharing_off: 'Sharing was turned off.',
};

const END_GRANTEE: Record<EndReason, string> = {
  resource_gone: 'The terminal no longer exists.',
  machine_removed: 'The machine was removed.',
  lost_on_machine: 'The machine was reset.',
  owner_disabled: "The owner's account was disabled.",
  grantee_disabled: 'Your account was disabled.',
  sharing_off: 'Sharing was turned off.',
};

/** An app's: deleted, or its machine reset or running a Lem Engine too old
 * to share apps (ADR-0013 §10.1: reconciliation ends it lost_on_machine). */
const END_APP: Record<Side, Partial<Record<EndReason, string>>> = {
  owner: {
    resource_gone: 'The app was deleted.',
    lost_on_machine:
      'The machine no longer had it (reset, or its Lem Engine is too old to share apps). Share again.',
  },
  grantee: {
    resource_gone: 'The app no longer exists.',
    lost_on_machine: 'Its machine was reset, or needs a newer Lem Engine.',
  },
};

/** A share's state in a few words, for the side looking at it. */
export function stateText(s: ShareItem, side: Side, now: number = Date.now()): string {
  const owner = ownerName(s);
  switch (s.state) {
    case 'invited':
      return side === 'owner' ? `Invited · ${timeLeft(s.invite_expires_at, now)}` : 'Invited';
    case 'accepted':
      return side === 'owner'
        ? 'Waiting for you to give access'
        : `Waiting for ${owner} to give you access · until ${dayText(s.invite_expires_at, now)}`;
    case 'active':
      return s.not_after !== undefined ? timeLeft(s.not_after, now) : 'Active';
    case 'declined':
      return 'Declined';
    case 'cancelled':
      return side === 'owner' ? 'Cancelled' : 'Invitation cancelled';
    case 'invite_expired':
      return 'Invitation expired';
    case 'revoked':
      return side === 'owner' ? 'You stopped sharing' : `${owner} stopped sharing`;
    case 'left':
      return side === 'owner' ? 'They left' : 'You left';
    case 'expired':
      return 'Access expired';
    case 'ended':
      return 'Ended';
  }
}

/** Why an ended share ended, as a sentence; null for other states. */
export function endText(s: ShareItem, side: Side): string | null {
  if (s.state !== 'ended' || s.end_reason === undefined) return null;
  const app = isAppShare(s) ? END_APP[side][s.end_reason] : undefined;
  return app ?? (side === 'owner' ? END_OWNER : END_GRANTEE)[s.end_reason];
}

/** An active app share that is held (ADR-0013 §5.2): another program
 * serves the app's port, and the guests' requests are refused until the
 * owner continues sharing (or the pinned program is back). */
export const isHeld = (s: ShareItem): boolean => s.state === 'active' && s.held === 'listener_changed';

/** What a held share says to its owner (ADR-0013 §11). The port is the
 * share's (upstream), else the inventory's when the caller has it (absent
 * from the share once the app left the machine's inventory). "Changed",
 * not "another program": the engine pins the executable, working directory
 * and arguments, so a restart with other flags holds it too. */
export function heldOwnerText(s: ShareItem, fallback?: number): string {
  const port = s.upstream?.port ?? fallback;
  return port !== undefined
    ? `Paused for guests: the program on port ${port} changed.`
    : 'Paused for guests: the program serving this app changed.';
}

/** And to its guest. */
export function heldGuestText(s: ShareItem): string {
  return `The app changed. Waiting for ${ownerName(s)} to continue sharing.`;
}

/** The people a terminal or app is shared with or offered to (invited,
 * accepted or active): what the per-resource limit counts. */
export function peopleOn(shares: readonly ShareItem[], machineId: string, resourceId: string): number {
  return shares.filter((s) => s.machine_id === machineId && s.resource === resourceId && !isOver(s)).length;
}

/** Where a limit was hit: the terminal or app being shared. */
export interface Where {
  machineId: string;
  resourceId: string;
}

/** The limits a limit_reached refusal can name (its `limit`). */
export type LimitKind = 'active' | 'pending' | 'per_terminal' | 'per_day' | 'connections' | 'per_person';

/** The refusal's `limit` (sharing-api.md §8), as one of the kinds; null
 * when it names none (then the lists tell, limitKind). */
export function limitOf(e: unknown): LimitKind | null {
  const l = e instanceof ProblemError ? e.problem.limit : undefined;
  switch (l) {
    case 'shares':
      return 'active';
    case 'invitations_pending':
      return 'pending';
    case 'people_per_resource':
      return 'per_terminal';
    case 'invitations_per_day':
      return 'per_day';
    case 'guest_connections':
      return 'connections';
    case 'guest_connections_per_person':
      return 'per_person';
    default:
      return null;
  }
}

/** Which limit a refusal hit: as it says, else inferred from the owner's
 * lists. */
export function limitKind(
  action: 'create' | 'confirm',
  e: unknown,
  owned: readonly ShareItem[],
  where?: Where,
): LimitKind {
  const said = limitOf(e);
  if (said !== null) return said;
  if (action === 'confirm') return 'active';
  if (owned.filter(isPending).length >= FREE_LIMITS.pending) return 'pending';
  if (where !== undefined && peopleOn(owned, where.machineId, where.resourceId) >= FREE_LIMITS.perTerminal)
    return 'per_terminal';
  return 'per_day';
}

/** A limit refusal in plain words, the numbers from the owner's lists. */
export function limitText(
  action: 'create' | 'confirm',
  owned: readonly ShareItem[],
  where?: Where,
  e?: unknown,
): string {
  const kind = limitKind(action, e, owned, where);
  const noun = where === undefined ? 'terminal' : nounOf(where.resourceId);
  switch (kind) {
    case 'active': {
      const n = owned.filter((s) => s.state === 'active').length;
      // One limit counts terminals and apps together.
      const what = noun === 'app' || owned.some(isAppShare) ? 'terminals and apps' : 'terminals';
      return n >= FREE_LIMITS.active
        ? `You're sharing ${n} ${what} with people, the most at once. Stop one, then give access here.`
        : `You're sharing as many ${what} as you can at once. Stop one, then give access here.`;
    }
    case 'pending': {
      const n = owned.filter(isPending).length;
      return n >= FREE_LIMITS.pending
        ? `You have ${n} open invitations, the most at once. Cancel one, or wait for one to be accepted.`
        : 'You have as many open invitations as you can. Cancel one, or wait for one to be accepted.';
    }
    case 'per_terminal': {
      const n = where === undefined ? 0 : peopleOn(owned, where.machineId, where.resourceId);
      return n >= FREE_LIMITS.perTerminal
        ? `${n} people have this ${noun} or are invited to it, the most for one ${noun}. Stop sharing with one to add someone else.`
        : `This ${noun} has as many people as it can. Stop sharing with one to add someone else.`;
    }
    case 'per_day':
      return "You've sent as many invitations as you can today. Try again tomorrow.";
    case 'connections':
      return `This ${noun} has as many people connected as its owner allows. Try again later.`;
    case 'per_person':
      return `You already have this ${noun} open in two places.`;
  }
}

/** A refusal (or any failure) as one sentence for the screen. */
export function failText(e: unknown): string {
  if (e instanceof ProblemError) {
    switch (e.problem.code) {
      case 'not_found':
        return 'This is no longer available.';
      case 'rate_limited':
        return 'Too many attempts. Wait a few minutes, then try again.';
      case 'unavailable':
        return 'Lem is unavailable right now. Try again in a moment.';
      case 'bad_request':
        return 'That was not accepted. Check the details and try again.';
      default:
        return plain(e.problem.title, 64) || 'That did not work.';
    }
  }
  return 'That did not work. Check your connection and try again.';
}

export const problemCode = (e: unknown): string | null => (e instanceof ProblemError ? e.problem.code : null);

/** A link token: base64url of 32 bytes. */
const TOKEN_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const isToken = (t: string): boolean => TOKEN_RE.test(t);

/** The invitation page's path; the token goes in the fragment, so no server
 * log ever has it (sharing-api.md §3). */
export const INVITATION_PATH = '/i';

/** The link the owner sends. */
export function invitationLink(cpOrigin: string, token: string): string {
  if (!isToken(token)) throw new Error('not an invitation token');
  return `${cpOrigin}${INVITATION_PATH}#${token}`;
}

/** Where the token waits in this tab while its visitor signs in. */
const TOKEN_KEY = 'lem-invitation';

/**
 * On the invitation page: takes the token from the address's fragment into
 * this tab's session storage, and drops it from the address bar, before
 * anything else runs (sign-in included, which returns to the path only).
 * True only if this load brought a token and it was kept. A fragment that
 * is no token drops the one kept before: a mistyped link never shows an
 * earlier invitation in its place.
 */
export function captureInvitation(
  loc: Pick<Location, 'pathname' | 'hash' | 'search'>,
  hist: Pick<History, 'replaceState'>,
  store: Pick<Storage, 'setItem' | 'removeItem'> | null,
): boolean {
  if (loc.pathname !== INVITATION_PATH || loc.hash === '') return false;
  const token = loc.hash.slice(1);
  let kept = false;
  try {
    if (isToken(token)) {
      store?.setItem(TOKEN_KEY, token);
      kept = store !== null;
    } else store?.removeItem(TOKEN_KEY);
  } catch {
    // No storage: the page asks for the link again.
  }
  hist.replaceState(null, '', INVITATION_PATH + loc.search);
  return kept;
}

export function invitationToken(store: Pick<Storage, 'getItem'> | null): string | null {
  try {
    const t = store?.getItem(TOKEN_KEY) ?? null;
    return t !== null && isToken(t) ? t : null;
  } catch {
    return null;
  }
}

export function forgetInvitation(store: Pick<Storage, 'removeItem'> | null): void {
  try {
    store?.removeItem(TOKEN_KEY);
  } catch {
    // Nothing kept.
  }
}

/** This tab's session storage, or null where there is none. */
export function tabStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** A contact address the API gave (a refusal's contact) as a mailto: link,
 * the address encoded; null unless it is one plain address. */
export function mailtoHref(contact: string): string | null {
  const c = contact.trim();
  if (c.length > 254 || !/^[^\s@<>"'()\\,;:?&#%]+@[^\s@<>"'()\\,;:?&#%]+\.[^\s@<>"'()\\,;:?&#%]+$/.test(c))
    return null;
  return `mailto:${encodeURIComponent(c)}`;
}

/** The report reasons, as the form lists them. */
export const REPORT_REASONS = [
  ['phishing', 'Phishing or a scam'],
  ['impersonation', 'Pretending to be someone else'],
  ['malware', 'Malware'],
  ['harassment', 'Harassment'],
  ['spam', 'Spam'],
  ['csam', 'Child sexual abuse material'],
  ['copyright', 'Copyright infringement'],
  ['other', 'Something else'],
] as const;

/** A share being made, kept in this tab across the sign-in a "Can type"
 * invitation, or one by email, needs (never in the URL: the return path
 * reaches server logs). The role goes with the resource's kind: Can view or
 * Can type for a terminal, Can use for an app. */
export interface ShareDraft {
  machineId: string;
  resourceId: string;
  email: string;
  role: ShareRole;
  lifetime: number;
}

/** Whether a role is one the resource can be shared with. */
export function roleFits(resourceId: string, role: ShareRole): boolean {
  return isAppId(resourceId) ? role === 'app.user' : role !== 'app.user';
}

const DRAFT_KEY = 'lem-share-draft';
const SHARE_ID_RE = /^shr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export const isShareId = (id: string): boolean => SHARE_ID_RE.test(id);

export function saveDraft(store: Pick<Storage, 'setItem'> | null, d: ShareDraft): void {
  try {
    store?.setItem(DRAFT_KEY, JSON.stringify(d));
  } catch {
    // Without storage the form starts empty after the sign-in.
  }
}

/** The kept draft, once: it is removed as it is read. */
export function takeDraft(store: Pick<Storage, 'getItem' | 'removeItem'> | null): ShareDraft | null {
  let raw: string | null = null;
  try {
    raw = store?.getItem(DRAFT_KEY) ?? null;
    store?.removeItem(DRAFT_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<ShareDraft>;
    if (
      typeof v.machineId !== 'string' ||
      typeof v.resourceId !== 'string' ||
      typeof v.email !== 'string' ||
      (v.role !== 'terminal.viewer' && v.role !== 'terminal.typist' && v.role !== 'app.user') ||
      !roleFits(v.resourceId, v.role) ||
      typeof v.lifetime !== 'number' ||
      !lifetimes(v.role).includes(v.lifetime)
    )
      return null;
    return {
      machineId: v.machineId,
      resourceId: v.resourceId,
      email: v.email,
      role: v.role,
      lifetime: v.lifetime,
    };
  } catch {
    return null;
  }
}

/** Leaves the page for another address (the step-up); tests replace it. */
export const leavePage = { to: (url: string): void => location.assign(url) };

/** What a step-up's return path picks up: the form kept in this tab, an
 * accepted share's confirmation, or a held app share's Continue sharing.
 * Each is shown again for one more click; none does anything by itself. */
export type Resume = { share: 'resume' } | { confirm: string } | { repin: string };

/** Where a step-up returns to: this page, with what to pick up again. */
export function resumePath(pathname: string, what: Resume): string {
  const q =
    'share' in what
      ? 'share=resume'
      : 'confirm' in what
        ? `confirm=${encodeURIComponent(what.confirm)}`
        : `repin=${encodeURIComponent(what.repin)}`;
  return `${pathname}?${q}`;
}

/** What a step-up's return path asks to pick up. */
export function readResume(search: string): Resume | null {
  const q = new URLSearchParams(search);
  if (q.get('share') === 'resume') return { share: 'resume' };
  const c = q.get('confirm');
  if (c !== null && isShareId(c)) return { confirm: c };
  const r = q.get('repin');
  if (r !== null && isShareId(r)) return { repin: r };
  return null;
}

/** Settings & security, at its Sharing section (every invitation). */
export function openSharingSettings(): void {
  navigate('/settings?section=sharing');
}

/** Who a share is with, for a note: their name or address quoted, or
 * Lem's own words for a link no one has used. */
export function granteeQuoted(s: ShareItem): string {
  if (s.grantee_name !== undefined) return toastName(s.grantee_name);
  if (s.email !== undefined) return toastName(s.email);
  return granteeName(s);
}

/** A guest's sign-in step, in this tab: which share to open when the
 * step-up comes back to /shared?open=, and when it was asked. Without a
 * fresh one, ?open= only shows the share (any page can link there). */
const PENDING_OPEN = 'lem-pending-open:';
/** A step-up takes a minute or two; a marker older than this is from a
 * sign-in given up, and opens nothing. */
export const PENDING_OPEN_MS = 10 * 60_000;

export function markPendingOpen(
  store: Pick<Storage, 'setItem'> | null,
  shareId: string,
  now: number = Date.now(),
): void {
  try {
    store?.setItem(PENDING_OPEN + shareId, String(now));
  } catch {
    // Without storage, the user opens it again by hand.
  }
}

/** Whether this tab asked, in the last 10 minutes, to open the share.
 * Every marker is used up as ?open= is read, this share's or another's, so
 * an abandoned sign-in (or a duplicated tab) leaves none to use later. */
export function takePendingOpen(store: Storage | null, shareId: string, now: number = Date.now()): boolean {
  try {
    if (store === null) return false;
    const raw = store.getItem(PENDING_OPEN + shareId);
    removePendingOpens(store);
    if (raw === null || !/^[0-9]{1,16}$/.test(raw)) return false;
    const age = now - Number(raw);
    return age >= 0 && age <= PENDING_OPEN_MS;
  } catch {
    return false;
  }
}

function removePendingOpens(store: Storage): void {
  const marks: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k?.startsWith(PENDING_OPEN)) marks.push(k);
  }
  for (const k of marks) store.removeItem(k);
}

/** A sign-out forgets what this tab kept for sharing: the share being
 * made, the open markers and, unless the user is switching accounts for
 * it (signOutTo the invitation), the invitation's link. */
export function forgetOnSignOut(store: Storage | null, keepInvitation: boolean): void {
  try {
    if (store === null) return;
    store.removeItem(DRAFT_KEY);
    if (!keepInvitation) store.removeItem(TOKEN_KEY);
    removePendingOpens(store);
  } catch {
    // Nothing kept.
  }
}
