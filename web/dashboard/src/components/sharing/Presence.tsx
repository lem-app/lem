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
 * Who is in a shared terminal, wherever its tab is (docs/design/sharing.md
 * §3.7; ADR-0010 §2.6, "at all times"): a line under the pane head, a pill
 * beside Exit full screen, a mark on the tab chip, and a note when someone
 * joins or leaves. On the owner's side each name is a menu with Stop
 * sharing. Presence is read through lib/presence-store.ts: fast while the
 * tab is shown, slowly while it is open but not, never while the page is
 * hidden; an unshared terminal costs no request.
 */

import { EyeIcon, KeyboardIcon, ProhibitIcon, UsersIcon, UsersThreeIcon } from '@phosphor-icons/react';
import { useEffect, useSyncExternalStore } from 'react';
import type { PresenceEntry, ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { useConn } from '@/components/workspace/conn';
import { Badge } from '@/components/ui/card';
import { MenuButton, type MenuItem } from '@/components/ui/menu';
import { usePresenceOf, usePresenceStore, type PresenceSource } from '@/lib/presence-store';
import { useSharing } from '@/lib/share-store';
import { granteeName, plain, toastName } from '@/lib/sharing';
import { useToast } from '@/lib/toasts';
import { cn } from '@/lib/utils';
import type { Tab } from '@/runtime/workspace';
import { useActiveShares, useStopSharing } from './actions';
import { Text } from './bits';

export interface Presence {
  online: boolean;
  /** Who is connected, the user themselves left out. */
  people: PresenceEntry[];
}

type TabLike = Pick<Tab, 'machineId' | 'ref' | 'guest' | 'label'>;

/** Whether a tab's terminal is the user's own with an active share. */
export function useSharedByMe(tab: Pick<Tab, 'machineId' | 'ref' | 'guest'>): boolean {
  const { owned } = useSharing();
  if (tab.guest !== undefined || tab.ref.kind !== 'terminal' || owned.state !== 'ok') return false;
  return owned.value.some(
    (s) => s.state === 'active' && s.machine_id === tab.machineId && s.resource === tab.ref.id,
  );
}

/** Where a tab's presence is read: a guest's share, the owner's machine
 * for a terminal they share, else nowhere. */
function sourceOf(tab: Pick<Tab, 'machineId' | 'guest'>, mine: boolean): PresenceSource | null {
  if (tab.guest !== undefined) return { kind: 'share', shareId: tab.guest.shareId };
  return mine ? { kind: 'machine', machineId: tab.machineId } : null;
}

/** Who is connected to the tab's terminal, read fast while `shown` and
 * slowly while not; null until read, and for a terminal not shared. */
export function usePresence(tab: Pick<Tab, 'machineId' | 'ref' | 'guest'>, shown: boolean): Presence | null {
  const mine = useSharedByMe(tab);
  return usePresenceOf(sourceOf(tab, mine), tab.ref.id, shown);
}

/** A connected person's name, as text to render (never markup). */
export function personName(e: PresenceEntry): string {
  return e.name === undefined || plain(e.name) === '' ? 'Someone' : plain(e.name);
}

/** "owner", "can type" or "viewing". */
export function roleWord(e: PresenceEntry, ownerId: string | undefined): string {
  if (ownerId !== undefined && e.user_id === ownerId) return 'owner';
  return e.mode === 'control' ? 'can type' : 'viewing';
}

/** Whether anyone but the owner can type: the presence turns amber. */
export function someoneTypes(p: Presence | null, ownerId: string | undefined): boolean {
  return p !== null && p.people.some((e) => e.mode === 'control' && e.user_id !== ownerId);
}

/** Stop sharing with this person: the owner's active shares whose grantee
 * it is. */
function stopItems(e: PresenceEntry, shares: readonly ShareItem[], stop: (s: ShareItem) => void): MenuItem[] {
  if (e.user_id === undefined) return [];
  return shares
    .filter((s) => s.grantee_id === e.user_id)
    .map((s) => ({
      label: `Stop sharing with ${granteeName(s)}`,
      icon: <ProhibitIcon aria-hidden="true" />,
      onSelect: () => stop(s),
    }));
}

/** "Bob (can type), Carol (viewing)": names as untrusted text; on the
 * owner's side each with its Stop sharing. */
function People({
  p,
  ownerId,
  shares,
}: {
  p: Presence;
  ownerId: string | undefined;
  shares: readonly ShareItem[];
}) {
  const stop = useStopSharing();
  if (p.people.length === 0)
    return (
      <span className="text-muted-foreground">{p.online ? 'No one else connected' : 'Machine offline'}</span>
    );
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5">
      <UsersIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="sr-only">Connected now: </span>
      {p.people.map((e, i) => {
        const items = stopItems(e, shares, (s) => void stop(s));
        const label = (
          <>
            <Text value={personName(e)} className="max-w-40" />
            {/* The space kept: a flex item's leading space is otherwise dropped. */}
            <span className="whitespace-pre text-muted-foreground">{` (${roleWord(e, ownerId)})`}</span>
          </>
        );
        return (
          <span key={`${e.user_id ?? '?'}-${i}`} className="inline-flex min-w-0 items-center">
            {items.length > 0 ? (
              <MenuButton
                variant="ghost"
                size="xs"
                className="h-6 min-w-0 px-1 text-xs font-normal max-md:h-11"
                menuLabel={personName(e)}
                aria-label={`${personName(e)} (${roleWord(e, ownerId)}): actions`}
                items={items}
              >
                {label}
              </MenuButton>
            ) : (
              <span className="inline-flex min-w-0 items-center">
                {label}
                {i < p.people.length - 1 && <span aria-hidden="true">,</span>}
              </span>
            )}
          </span>
        );
      })}
    </span>
  );
}

/**
 * A view's size beside View only: "· 132×50", the owner's window in cells,
 * as the view frame said (view_size). Two numbers and fixed characters
 * only. Its width is that of the widest size, so the line does not move as
 * the size changes, and it is there (empty) before the first.
 */
export function ViewSize({
  size,
  owner,
}: {
  size: { cols: number; rows: number } | undefined;
  owner: string;
}) {
  const text =
    size !== undefined && Number.isInteger(size.cols) && Number.isInteger(size.rows)
      ? `${size.cols}×${size.rows}`
      : '';
  return (
    <span
      className="inline-block min-w-[11ch] whitespace-nowrap tabular-nums text-muted-foreground"
      title={`Sized to ${plain(owner) || 'the owner'}'s window`}
      data-testid="view-size"
    >
      {text !== '' && (
        <>
          <span aria-hidden="true">· </span>
          <span className="sr-only">Sized to the owner&apos;s window: </span>
          {text}
        </>
      )}
    </span>
  );
}

/** The line under a shared terminal's pane head; nothing for any other tab. */
export function SharedLine({ tab, shown }: { tab: Tab; shown: boolean }) {
  const dialogs = useDialogs();
  const { session } = useLem();
  const mine = useSharedByMe(tab);
  const p = usePresence(tab, shown);
  const shares = useActiveShares(tab.machineId, tab.ref.id, mine);
  const conn = useConn(tab);
  const g = tab.guest;
  if (g === undefined && !mine) return null;
  const ownerId = g === undefined ? session.user.id : g.ownerId;
  const typing = someoneTypes(p, ownerId);
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/70 px-3 py-1 text-xs"
      data-testid="shared-line"
    >
      {g !== undefined ? (
        <>
          <GuestMarker />
          <span className="flex min-w-0 shrink items-center gap-1 whitespace-nowrap">
            Shared by <Text value={g.ownerName} className="max-w-32 font-medium" />
            {g.ownerProvider !== undefined && (
              <span className="whitespace-pre text-muted-foreground">
                {' ('}
                <Text value={g.ownerProvider} className="max-w-24" />)
              </span>
            )}
          </span>
          {g.ownerEmail !== undefined && (
            <Text value={g.ownerEmail} className="max-w-48 text-muted-foreground" />
          )}
          {g.role === 'terminal.viewer' || conn.view === true ? (
            <Badge variant="warning" className="shrink-0" data-testid="view-only">
              <EyeIcon className="size-3" aria-hidden="true" />
              View only
            </Badge>
          ) : (
            <Badge variant="outline" className="shrink-0">
              <KeyboardIcon className="size-3" aria-hidden="true" />
              Can type
            </Badge>
          )}
          {conn.view === true && <ViewSize size={conn.viewSize} owner={g.ownerName} />}
        </>
      ) : (
        <button
          type="button"
          className="inline-flex min-h-6 shrink-0 items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
          onClick={() => dialogs.open({ kind: 'share', machineId: tab.machineId, terminalId: tab.ref.id })}
          aria-label={`Shared: who has ${plain(tab.label)}`}
        >
          <Badge variant={typing ? 'warning' : 'outline'} className="min-h-6">
            <UsersIcon className="size-3" aria-hidden="true" />
            Shared
          </Badge>
        </button>
      )}
      {p !== null && <People p={p} ownerId={ownerId} shares={g === undefined ? shares : []} />}
    </div>
  );
}

/**
 * Full screen hides the pane head: who is connected shows here instead,
 * beside Exit full screen, whenever anyone else is. Amber while someone
 * who can type is; on the owner's side it opens Stop sharing.
 */
export function PresencePill({ tab }: { tab: Tab }) {
  const { session } = useLem();
  const mine = useSharedByMe(tab);
  const p = usePresence(tab, true);
  const shares = useActiveShares(tab.machineId, tab.ref.id, mine);
  const stop = useStopSharing();
  const g = tab.guest;
  if (p === null || p.people.length === 0) return null;
  const ownerId = g === undefined ? session.user.id : g.ownerId;
  // Someone who can type is named first: the one that matters most.
  const first = p.people.find((e) => roleWord(e, ownerId) === 'can type') ?? p.people[0];
  if (first === undefined) return null;
  const typing = someoneTypes(p, ownerId);
  const more = p.people.length - 1;
  const text = `${personName(first)} · ${roleWord(first, ownerId)}`;
  // Never cut off: how many more.
  const plus = more > 0 && <span className="shrink-0">+{more}</span>;
  const all = p.people.map((e) => `${personName(e)} (${roleWord(e, ownerId)})`).join(', ');
  const tone = typing
    ? 'border-amber-300 bg-amber-50 text-amber-950 hover:bg-amber-100'
    : 'border-border bg-surface text-foreground hover:bg-muted';
  const dot = (
    <span
      className={cn('size-2 shrink-0 rounded-full', typing ? 'bg-amber-500' : 'bg-green-600')}
      aria-hidden="true"
    />
  );
  const items = g === undefined ? p.people.flatMap((e) => stopItems(e, shares, (s) => void stop(s))) : [];
  const cls = cn(
    'h-8 max-w-64 rounded-full border px-3 text-xs font-medium shadow-sm max-md:h-11 max-md:max-w-60',
    tone,
  );
  return (
    <div data-testid="presence-pill">
      {items.length > 0 ? (
        <MenuButton
          variant="ghost"
          className={cls}
          menuLabel="Connected now"
          aria-label={`Connected now: ${all}. Stop sharing`}
          items={items}
        >
          {dot}
          <span className="truncate">{text}</span>
          {plus}
        </MenuButton>
      ) : (
        <span
          role="status"
          className={cn('inline-flex items-center gap-1.5', cls)}
          aria-label={`Connected now: ${all}`}
        >
          {dot}
          <span className="truncate">{text}</span>
          {plus}
        </span>
      )}
    </div>
  );
}

/** The tab chip's mark of a shared terminal: people, and how many others
 * are connected, amber while one of them can type. Read slowly while the
 * tab is not shown, so a join is still noticed. */
export function TabPresence({ tab, shown }: { tab: TabLike; shown: boolean }) {
  const { session } = useLem();
  const mine = useSharedByMe(tab);
  const p = usePresence(tab, shown);
  if (tab.guest === undefined && !mine) return null;
  const ownerId = tab.guest === undefined ? session.user.id : tab.guest.ownerId;
  const n = p?.people.length ?? 0;
  const typing = someoneTypes(p, ownerId);
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium',
        typing ? 'text-amber-700' : 'text-muted-foreground',
      )}
      data-testid="tab-presence"
    >
      <UsersIcon className="size-3.5" aria-hidden="true" />
      {n > 0 && <span aria-hidden="true">{n}</span>}
      <span className="sr-only">
        {`Shared${n === 0 ? '' : n === 1 ? ', 1 other person connected' : `, ${n} other people connected`}${typing ? ', someone can type' : ''}`}
      </span>
    </span>
  );
}

/**
 * Says who joined or left a shared terminal of an open tab: a note, read
 * out politely ("Bob Smith joined shell (can type).").
 */
export function PresenceAnnouncer() {
  const store = usePresenceStore();
  const { workspace, session } = useLem();
  const toast = useToast();
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  useEffect(() => {
    if (store === null) return;
    return store.onChange((c) => {
      const tab = tabs.find((t) =>
        c.source.kind === 'share'
          ? t.guest?.shareId === c.source.shareId
          : t.guest === undefined && t.machineId === c.source.machineId && t.ref.id === c.resource,
      );
      if (tab === undefined) return;
      const ownerId = tab.guest === undefined ? session.user.id : tab.guest.ownerId;
      const where = plain(tab.label) === '' ? 'a terminal' : toastName(tab.label);
      // A name is quoted (another person chose it); Lem's own word is not.
      const who =
        c.entry.name !== undefined && plain(c.entry.name) !== '' ? toastName(c.entry.name) : 'Someone';
      const role = roleWord(c.entry, ownerId);
      if (c.change === 'joined')
        toast({
          text: `${who} joined ${where} (${role}).`,
          tone: c.entry.mode === 'control' && role !== 'owner' ? 'warning' : 'default',
        });
      else toast({ text: `${who} left ${where}.` });
    });
  }, [store, tabs, toast, session.user.id]);
  return null;
}

/** The pill's place beside Exit full screen, for any shared tab. */
export function FullPresence({ tab }: { tab: Tab | null }) {
  if (tab === null || tab.ref.kind !== 'terminal') return null;
  if (tab.guest === undefined) return <PresencePill tab={tab} />;
  // A guest's full screen keeps Lem's mark: someone else's terminal.
  return (
    <div className="flex items-start gap-1.5">
      <GuestMarker className="h-8 shadow-sm max-md:h-11" />
      <PresencePill tab={tab} />
    </div>
  );
}

/** Lem's own mark of a terminal shared with the user: fixed words, never
 * the owner's (their name or the terminal's can say anything). */
export function GuestMarker({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-sky-300 bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-950',
        className,
      )}
      data-testid="guest-marker"
    >
      <UsersThreeIcon className="size-3" aria-hidden="true" />
      Someone else&apos;s terminal
    </span>
  );
}
