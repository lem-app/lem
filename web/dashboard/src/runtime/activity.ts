// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Item words are only names the dashboard already shows and fixed words, never a program's title
// or output; terminal activity stays in this page's memory and is never sent or stored.

import type { MachineNotice, SessionInfo, ShareItem } from '@/api/types';
import { joined, type SharingSnapshot } from '@/lib/share-store';
import {
  activatedAt,
  atStart,
  granteeName,
  guestMachine,
  isAppShare,
  machineName,
  ownerName,
  resourceName,
} from '@/lib/sharing';
import { ATTENTION_WORD, notifierFor, type Attention, type NotifyAbout } from './notify';
import { pageStorage, readSignins, writeSignins } from './persist';

export type ActivityKind =
  | 'needs-you'
  | 'failed'
  | 'done'
  | 'bell'
  | 'invited'
  | 'invited-more'
  | 'accepted'
  | 'joined'
  | 'given'
  | 'ended'
  | 'machine-added'
  | 'machine-rekeyed'
  | 'signed-in';

export type ActivityTarget =
  | { kind: 'tab'; tabId: string }
  | { kind: 'invitation'; share: ShareItem }
  | { kind: 'share'; share: ShareItem; confirm: boolean }
  | { kind: 'open-shared'; share: ShareItem }
  | { kind: 'shared' }
  | { kind: 'machine'; machineId: string }
  | { kind: 'security' };

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  needsAction: boolean;
  at: number | null;
  unseen: boolean;
  title: string;
  detail?: string;
  target: ActivityTarget;
  about?: NotifyAbout;
  why?: Attention;
  notice?: MachineNotice;
  share?: ShareItem;
}

export interface ActivitySnapshot {
  needsYou: readonly ActivityItem[];
  recent: readonly ActivityItem[];
  signIns: readonly ActivityItem[];
  unseenCount: number;
  seenMark: number;
}

export const SHARING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const TERMINALS_MAX = 20;

const KIND_OF: Record<Attention, ActivityKind> = {
  bell: 'bell',
  blocked: 'needs-you',
  done: 'done',
  error: 'failed',
};

const needs = (why: Attention): boolean => why === 'blocked' || why === 'error';

const where = (s: ShareItem) => `${resourceName(s)} on ${machineName(s)}`;

const newest = (a: ActivityItem, b: ActivityItem) => (b.at ?? -Infinity) - (a.at ?? -Infinity);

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
            detail: atStart(guestMachine(s.machine_alias, s.owner_name)),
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

// Fixed words: no browser, network or ID in them.
export const SIGNIN_TITLE = 'New sign-in to your account';

export interface SigninRecord {
  read(): Set<string> | null;
  write(ids: ReadonlySet<string>): void;
}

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
  private termNeeds: ActivityItem[] = [];
  private termRecent: ActivityItem[] = [];
  private readonly looked = new Set<string>();
  private sharingSnap: SharingSnapshot | null = null;
  private notices: readonly MachineNotice[] = [];
  private openedAt: number;
  private snap: ActivitySnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly news = new Set<(i: ActivityItem) => void>();
  private readonly opens = new Set<() => void>();
  private readonly gos = new Set<(tabId: string) => void>();
  // Each source's first answer only primes it: nothing is new at a load.
  private readonly known = new Set<string>();
  private readonly primed = { owned: false, shared: false, notices: false, sessions: false };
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

  onNew(fn: (i: ActivityItem) => void): () => void {
    this.news.add(fn);
    return () => this.news.delete(fn);
  }

  onOpenRequest(fn: () => void): () => void {
    this.opens.add(fn);
    return () => this.opens.delete(fn);
  }

  requestOpen(): void {
    for (const fn of this.opens) fn();
  }

  // A press on a terminal's notification: whoever shows terminals takes the user to it.
  onGoRequest(fn: (tabId: string) => void): () => void {
    this.gos.add(fn);
    return () => this.gos.delete(fn);
  }

  requestGo(tabId: string): void {
    for (const fn of this.gos) fn(tabId);
  }

  opened(): void {
    this.openedAt = this.now();
    this.recordListed();
    this.rebuild();
  }

  private recordListed(): void {
    if (this.sessions === null) return;
    this.record.write(new Set(this.sessions.map((s) => s.session_id)));
  }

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

  // The first list in this browser since a sign-in only records: nothing is new.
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

  private fresh(items: readonly ActivityItem[], primed: boolean): ActivityItem[] {
    const out = primed ? items.filter((i) => !this.known.has(i.id)) : [];
    for (const i of items) this.known.add(i.id);
    return out;
  }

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

  // The terminal no longer asks: answered in another window, on another device or in the terminal.
  // A failure stays: its program going on does not make it seen.
  answered(tabId: string): void {
    const before = this.termNeeds.length;
    this.termNeeds = this.termNeeds.filter((t) => t.id !== `term-need:${tabId}` || t.why !== 'blocked');
    if (this.termNeeds.length !== before) this.rebuild();
  }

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

export function activityFor(userId: string): ActivityStore {
  let a = stores.get(userId);
  if (a === undefined) {
    const storage = pageStorage();
    const record: SigninRecord =
      storage === null
        ? memoryRecord()
        : { read: () => readSignins(storage, userId), write: (ids) => writeSignins(storage, userId, ids) };
    const store = new ActivityStore(Date.now, record);
    store.onNew(
      (i) =>
        void notifierFor(userId).notify(
          i,
          () => store.requestOpen(),
          (tabId) => store.requestGo(tabId),
          () => store.snapshot().needsYou.some((n) => n.id === i.id),
        ),
    );
    stores.set(userId, store);
    a = store;
  }
  return a;
}
