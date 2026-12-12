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
 * Activity: the one source of what waits on the user and what happened
 * while they were away, for the account menu's dot, the Activity dialog and
 * the browser's notifications (notify.ts, raised from onNew here, never
 * from a source directly). One store per user in this page, made on first
 * use (activityFor).
 *
 * Two lists:
 *
 *   needsYou  unresolved, each wanting an action, newest first: a terminal
 *             of the user's that needs input or failed (until it is looked
 *             at, or moves on to done); an invitation waiting for the user;
 *             someone who accepted an invitation of the user's and waits
 *             for their confirmation; a machine approved or re-keyed not yet
 *             acknowledged (the server's cursor: lib/notices.ts).
 *   recent    what happened, newest first: a terminal done or rung; someone
 *             now with access to a share of the user's; access given to the
 *             user; access to the user ended. New (unseen) when it came after
 *             the dialog was last opened (or after this page loaded), and not
 *             since looked at (a terminal's tab).
 *
 * Sources: the user's terminals (terminal-signals.ts attend; never a shared
 * terminal), in this page's memory only: nothing about a terminal is sent
 * or stored. The share lists the shell already reads (setSharing; no
 * request of its own). The undismissed machine notices (setNotices).
 * Opening the dialog (opened) moves the seen mark; the Shared with me
 * count's seenAt (markSeen) moves with it, so the two agree.
 *
 * Sign-ins (setSessions, from GET /v1/sessions: the shell's own read, and
 * the dialog's): a sign-in raises the dot when it is not this browser's own
 * session (`current`) and its session ID is not among those this browser
 * has recorded for the user. The record (signinsKey, in this browser's
 * storage, removed at sign-out like the rest of persist.ts) starts as every
 * session listed at the first read after a sign-in here, and takes every
 * session listed when the dialog opens. So "a browser not seen before" is,
 * as honestly as the client can tell, a session ID this browser has not
 * listed: no device is identified, and a browser signing in again is a new
 * session. Those items are counted in the dot (signIns) and not listed in
 * recent: the dialog lists every sign-in itself.
 *
 * The dot means exactly: needsYou is not empty, a recent item is new, or a
 * sign-in is new (unseenCount, their sum). Every item's words are the
 * dashboard's own: the names the dashboard already shows (a tab's label and
 * machine name, a share's names), never a program's title or output, and a
 * sign-in's are fixed (no browser or network in them).
 */

import type { MachineNotice, SessionInfo, ShareItem } from '@/api/types';
import { joined, type SharingSnapshot } from '@/lib/share-store';
import { activatedAt, granteeName, isAppShare, machineName, ownerName, resourceName } from '@/lib/sharing';
import { ATTENTION_WORD, notifierFor, type Attention, type NotifyAbout } from './notify';
import { pageStorage, readSignins, writeSignins } from './persist';

export type ActivityKind =
  // terminals
  | 'needs-you'
  | 'failed'
  | 'done'
  | 'bell'
  // sharing
  | 'invited'
  | 'invited-more'
  | 'accepted'
  | 'joined'
  | 'given'
  | 'ended'
  // security
  | 'machine-added'
  | 'machine-rekeyed'
  | 'signed-in';

/** Where an item goes when chosen. */
export type ActivityTarget =
  | { kind: 'tab'; tabId: string }
  /** An invitation to the user: its review (Accept or Decline). */
  | { kind: 'invitation'; share: ShareItem }
  /** A share of the user's: its sharing dialog, at the share's
   * confirmation when `confirm`. */
  | { kind: 'share'; share: ShareItem; confirm: boolean }
  /** Access given to the user: opened, if it can be. */
  | { kind: 'open-shared'; share: ShareItem }
  | { kind: 'shared' }
  | { kind: 'machine'; machineId: string }
  /** Settings & security, where every sign-in and Sign out everywhere are. */
  | { kind: 'security' };

export interface ActivityItem {
  /** Unique among the user's items; the same thing keeps its id. */
  id: string;
  kind: ActivityKind;
  /** Unresolved, wanting an action (needsYou), or what happened (recent). */
  needsAction: boolean;
  /** When it happened (ms since the epoch); null: no one time. */
  at: number | null;
  /** Needs you: always. Recent: new since the dialog was last opened. */
  unseen: boolean;
  title: string;
  detail?: string;
  target: ActivityTarget;
  /** A terminal's: who it is, for a notification's words. */
  about?: NotifyAbout;
  why?: Attention;
  /** A machine change's notice. */
  notice?: MachineNotice;
  /** A share's. */
  share?: ShareItem;
}

export interface ActivitySnapshot {
  needsYou: readonly ActivityItem[];
  recent: readonly ActivityItem[];
  /** New sign-ins (not listed in recent: the dialog lists sign-ins). */
  signIns: readonly ActivityItem[];
  /** The dot: needsYou's length, the new recent items and signIns. */
  unseenCount: number;
  /** The seen mark: recent items after it are new. */
  seenMark: number;
}

/** How long access given or ended stays in recent. */
export const SHARING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The most terminal items kept, each list. */
export const TERMINALS_MAX = 20;

const KIND_OF: Record<Attention, ActivityKind> = {
  bell: 'bell',
  blocked: 'needs-you',
  done: 'done',
  error: 'failed',
};

/** A terminal's state that waits on the user (needsYou); the others are recent. */
const needs = (why: Attention): boolean => why === 'blocked' || why === 'error';

const where = (s: ShareItem) => `${resourceName(s)} on ${machineName(s)}`;

/** Newest first; no time last. */
const newest = (a: ActivityItem, b: ActivityItem) => (b.at ?? -Infinity) - (a.at ?? -Infinity);

/** The share lists as items, needing action or recent (unseen not set). */
export function sharingItems(snap: SharingSnapshot, now: number): ActivityItem[] {
  if (snap.state !== 'on') return [];
  const out: ActivityItem[] = [];
  const recent = (t: number | null | undefined): t is number => t != null && now - t < SHARING_WINDOW_MS;
  const item = (i: Omit<ActivityItem, 'unseen'>): ActivityItem => ({ ...i, unseen: i.needsAction });
  if (snap.shared.state === 'ok') {
    for (const s of snap.shared.value) {
      const given = activatedAt(s);
      if (s.state === 'invited')
        out.push(
          item({
            id: `share-invited:${s.id}`,
            kind: 'invited',
            needsAction: true,
            at: s.created_at,
            title: `${ownerName(s)} invited you to ${resourceName(s)}`,
            detail: machineName(s),
            target: { kind: 'invitation', share: s },
            share: s,
          }),
        );
      else if (s.state === 'active' && recent(given))
        out.push(
          item({
            id: `share-given:${s.id}`,
            kind: 'given',
            needsAction: false,
            at: given,
            title: `${ownerName(s)} gave you access to ${resourceName(s)}`,
            target: { kind: 'open-shared', share: s },
            share: s,
          }),
        );
      else if ((s.state === 'revoked' || s.state === 'ended' || s.state === 'expired') && recent(s.ended_at))
        out.push(
          item({
            id: `share-ended:${s.id}`,
            kind: 'ended',
            needsAction: false,
            at: s.ended_at,
            title: `Your access to ${resourceName(s)} ended`,
            detail: `${isAppShare(s) ? 'App' : 'Terminal'} shared by ${ownerName(s)}`,
            target: { kind: 'shared' },
            share: s,
          }),
        );
    }
    if (snap.sharedMore > 0)
      out.push(
        item({
          id: 'share-invited-more',
          kind: 'invited-more',
          needsAction: true,
          at: null,
          title: snap.sharedMore === 1 ? '1 more invitation' : `${snap.sharedMore} more invitations`,
          target: { kind: 'shared' },
        }),
      );
  }
  if (snap.owned.state === 'ok') {
    for (const s of snap.owned.value) {
      if (s.state === 'accepted')
        out.push(
          item({
            id: `share-accepted:${s.id}`,
            kind: 'accepted',
            needsAction: true,
            at: s.created_at,
            title: `${granteeName(s)} accepted your invitation to ${resourceName(s)}`,
            detail: machineName(s),
            target: { kind: 'share', share: s, confirm: true },
            share: s,
          }),
        );
      else if (joined(s) && recent(activatedAt(s)))
        out.push(
          item({
            id: `share-joined:${s.id}`,
            kind: 'joined',
            needsAction: false,
            at: activatedAt(s),
            title: `${granteeName(s)} now has access to ${where(s)}`,
            target: { kind: 'share', share: s, confirm: false },
            share: s,
          }),
        );
    }
  }
  return out;
}

/** The undismissed machine notices as items. */
export function noticeItems(notices: readonly MachineNotice[]): ActivityItem[] {
  return notices.map((n) => ({
    id: `machine:${n.seq}`,
    kind: n.kind === 'rekeyed' ? ('machine-rekeyed' as const) : ('machine-added' as const),
    needsAction: true,
    at: n.at,
    unseen: true,
    title: `Machine ${n.alias} ${n.kind === 'rekeyed' ? 're-keyed' : 'approved'}`,
    target: { kind: 'machine' as const, machineId: n.machine_id },
    notice: n,
  }));
}

/** A new sign-in, in fixed words: no browser, network or ID in them. */
export const SIGNIN_TITLE = 'New sign-in to your account';

/** Where the sign-ins this browser has listed are kept (persist.ts). */
export interface SigninRecord {
  read(): Set<string> | null;
  write(ids: ReadonlySet<string>): void;
}

/** A record kept only in this page (tests; no storage). */
export function memoryRecord(): SigninRecord {
  let ids: Set<string> | null = null;
  return {
    read: () => (ids === null ? null : new Set(ids)),
    write: (next) => {
      ids = new Set(next);
    },
  };
}

export class ActivityStore {
  /** The terminals' items: waiting on the user, and recent. */
  private termNeeds: ActivityItem[] = [];
  private termRecent: ActivityItem[] = [];
  /** Recent terminal items looked at since (their tab shown). */
  private readonly looked = new Set<string>();
  private sharingSnap: SharingSnapshot | null = null;
  private notices: readonly MachineNotice[] = [];
  /** When the dialog was last opened; this page's load before that. */
  private openedAt: number;
  private snap: ActivitySnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly news = new Set<(i: ActivityItem) => void>();
  private readonly opens = new Set<() => void>();
  /** Sharing and security items already known: one not among them is new.
   * Each source's first answer only primes it (nothing new at a load). */
  private readonly known = new Set<string>();
  private readonly primed = { owned: false, shared: false, notices: false, sessions: false };
  /** The user's sign-ins as last listed; null before a list. */
  private sessions: readonly SessionInfo[] | null = null;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly record: SigninRecord = memoryRecord(),
  ) {
    this.openedAt = now();
    this.snap = { needsYou: [], recent: [], signIns: [], unseenCount: 0, seenMark: this.openedAt };
  }

  snapshot = (): ActivitySnapshot => this.snap;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** Each new item, as it comes (the notifications). */
  onNew(fn: (i: ActivityItem) => void): () => void {
    this.news.add(fn);
    return () => this.news.delete(fn);
  }

  /** Something asks for the dialog to open (a notification's click). */
  onOpenRequest(fn: () => void): () => void {
    this.opens.add(fn);
    return () => this.opens.delete(fn);
  }

  requestOpen(): void {
    for (const fn of this.opens) fn();
  }

  /** The dialog opened: every recent item so far is seen, and every sign-in
   * listed so far is recorded. */
  opened(): void {
    this.openedAt = this.now();
    this.recordListed();
    this.rebuild();
  }

  /** Records every sign-in as last listed (only those: the ended drop out). */
  private recordListed(): void {
    if (this.sessions === null) return;
    this.record.write(new Set(this.sessions.map((s) => s.session_id)));
  }

  /** The sign-ins neither this browser's own nor recorded, as items. */
  private signInItems(): ActivityItem[] {
    const known = this.record.read();
    if (this.sessions === null || known === null) return [];
    return this.sessions
      .filter((s) => !s.current && !known.has(s.session_id))
      .map((s) => ({
        id: `signin:${s.session_id}`,
        kind: 'signed-in' as const,
        needsAction: false,
        at: s.signed_in_at,
        unseen: true,
        title: SIGNIN_TITLE,
        target: { kind: 'security' as const },
      }))
      .sort(newest);
  }

  /**
   * The user's sign-ins (GET /v1/sessions), from the shell's read or the
   * dialog's (`seen`: listed in the open dialog, so recorded). The first
   * list in this browser since a sign-in only records (nothing new); after
   * that a sign-in neither this session nor recorded is new, and the first
   * time this page sees it, it goes to the notifier (the first list in this
   * page only primes, as every source's does).
   */
  setSessions(sessions: readonly SessionInfo[], seen = false): void {
    this.sessions = sessions;
    if (seen || this.record.read() === null) this.recordListed();
    this.rebuild();
    const out = this.fresh(this.snap.signIns, this.primed.sessions);
    this.primed.sessions = true;
    this.emit(out);
  }

  private emit(items: readonly ActivityItem[]): void {
    for (const i of items) for (const fn of this.news) fn(i);
  }

  private rebuild(): ActivityItem[] {
    const s = this.sharingSnap;
    const sharing = s === null ? [] : sharingItems(s, this.now());
    const mark = Math.max(this.openedAt, s?.state === 'on' ? s.seenAt : 0);
    const notices = noticeItems(this.notices);
    const needsYou = [...this.termNeeds, ...sharing.filter((i) => i.needsAction), ...notices].sort(newest);
    const recent = [...this.termRecent, ...sharing.filter((i) => !i.needsAction)]
      .map((i) => ({ ...i, unseen: (i.at ?? 0) > mark && !this.looked.has(i.id) }))
      .sort(newest);
    const signIns = this.signInItems();
    this.snap = {
      needsYou,
      recent,
      signIns,
      unseenCount: needsYou.length + recent.filter((i) => i.unseen).length + signIns.length,
      seenMark: mark,
    };
    for (const fn of this.listeners) fn();
    return [...sharing, ...notices];
  }

  /** The items of a source not known before, once the source is primed. */
  private fresh(items: readonly ActivityItem[], primed: boolean): ActivityItem[] {
    const out = primed ? items.filter((i) => !this.known.has(i.id)) : [];
    for (const i of items) this.known.add(i.id);
    return out;
  }

  /** A terminal of the user's asked for them (attend). Needs input or
   * failed: waiting on the user, the tab's last such item replaced. Done or
   * rung: recent, the tab's last of the kind replaced; done also resolves
   * what waited (the program moved on). */
  terminal(about: NotifyAbout, why: Attention): void {
    const kind = KIND_OF[why];
    const action = needs(why);
    const item: ActivityItem = {
      id: action ? `term-need:${about.tabId}` : `term-${kind}:${about.tabId}`,
      kind,
      needsAction: action,
      at: this.now(),
      unseen: true,
      title: `${about.label} on ${about.machine}`,
      detail: ATTENTION_WORD[why],
      target: { kind: 'tab', tabId: about.tabId },
      about: { tabId: about.tabId, label: about.label, machine: about.machine },
      why,
    };
    if (action) {
      this.termNeeds = [item, ...this.termNeeds.filter((t) => t.id !== item.id)].slice(0, TERMINALS_MAX);
    } else {
      this.looked.delete(item.id);
      this.termRecent = [item, ...this.termRecent.filter((t) => t.id !== item.id)].slice(0, TERMINALS_MAX);
      if (why === 'done') this.termNeeds = this.termNeeds.filter((t) => t.id !== `term-need:${about.tabId}`);
    }
    this.rebuild();
    this.emit([item]);
  }

  /** The tab's attention mark went (looked at, or its stream reset): what
   * waited is resolved, and its recent items are seen. */
  attended(tabId: string): void {
    const before = this.termNeeds.length;
    this.termNeeds = this.termNeeds.filter((t) => t.id !== `term-need:${tabId}`);
    let changed = this.termNeeds.length !== before;
    for (const t of this.termRecent)
      if (t.about?.tabId === tabId && !this.looked.has(t.id)) {
        this.looked.add(t.id);
        changed = true;
      }
    if (changed) this.rebuild();
  }

  /** The share lists as the shell's store has them. */
  setSharing(snap: SharingSnapshot): void {
    if (snap === this.sharingSnap) return;
    this.sharingSnap = snap;
    const items = this.rebuild().filter((i) => !i.id.startsWith('machine:'));
    const owned = snap.state === 'on' && snap.owned.state === 'ok';
    const shared = snap.state === 'on' && snap.shared.state === 'ok';
    const fromOwned = items.filter((i) => i.kind === 'accepted' || i.kind === 'joined');
    const fromShared = items.filter((i) => !fromOwned.includes(i));
    const out = [
      ...(owned ? this.fresh(fromOwned, this.primed.owned) : []),
      ...(shared ? this.fresh(fromShared, this.primed.shared) : []),
    ];
    if (owned) this.primed.owned = true;
    if (shared) this.primed.shared = true;
    this.emit(out);
  }

  /** The undismissed machine notices. */
  setNotices(notices: readonly MachineNotice[]): void {
    if (notices === this.notices) return;
    this.notices = notices;
    const items = this.rebuild().filter((i) => i.id.startsWith('machine:'));
    const out = this.fresh(items, this.primed.notices);
    this.primed.notices = true;
    this.emit(out);
  }
}

const stores = new Map<string, ActivityStore>();

/** This page's activity for the user; its new items go to the user's
 * notifier. */
export function activityFor(userId: string): ActivityStore {
  let a = stores.get(userId);
  if (a === undefined) {
    const storage = pageStorage();
    const record: SigninRecord =
      storage === null
        ? memoryRecord()
        : { read: () => readSignins(storage, userId), write: (ids) => writeSignins(storage, userId, ids) };
    const store = new ActivityStore(Date.now, record);
    store.onNew((i) => void notifierFor(userId).notify(i, () => store.requestOpen()));
    stores.set(userId, store);
    a = store;
  }
  return a;
}
