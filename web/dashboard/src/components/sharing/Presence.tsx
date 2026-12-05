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
 * A shared terminal's line in its pane (docs/design/sharing.md §3.7): on
 * the owner's tab, that it is shared and who is connected now; on a
 * guest's, whose it is, the guest's own access, and who else is there.
 * Presence is read every PRESENCE_POLL_MS while the tab is shown
 * (sharing-api.md §6): the owner's only for a terminal with an active
 * share, so an unshared terminal costs no request.
 */

import { EyeIcon, KeyboardIcon, UsersIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { PresenceEntry, PresenceResponse } from '@/api/types';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { Badge } from '@/components/ui/card';
import { useSharing } from '@/lib/share-store';
import { plain, PRESENCE_POLL_MS } from '@/lib/sharing';
import type { Tab } from '@/runtime/workspace';
import { Text } from './bits';

export interface Presence {
  online: boolean;
  /** Who is connected, the user themselves left out. */
  people: PresenceEntry[];
  /** Others the control plane counts but does not name (a guest's view). */
  others: number;
}

/** The presence answer for one terminal, without the user. */
export function presenceOf(p: PresenceResponse, resource: string, self: string): Presence {
  const here = p.attached_by.filter((e) => e.resource === resource && e.user_id !== self);
  return { online: p.online, people: here, others: p.others ?? 0 };
}

/** Whether a tab's terminal is the user's own with an active share. */
export function useSharedByMe(tab: Pick<Tab, 'machineId' | 'ref' | 'guest'>): boolean {
  const { owned } = useSharing();
  if (tab.guest !== undefined || tab.ref.kind !== 'terminal' || owned.state !== 'ok') return false;
  return owned.value.some(
    (s) => s.state === 'active' && s.machine_id === tab.machineId && s.resource === tab.ref.id,
  );
}

/** Who is connected to the tab's terminal, read while `shown`; null until
 * read, and for a terminal that is not shared. */
export function usePresence(tab: Pick<Tab, 'machineId' | 'ref' | 'guest'>, shown: boolean): Presence | null {
  const { api, session } = useLem();
  const mine = useSharedByMe(tab);
  const shareId = tab.guest?.shareId;
  const [p, setP] = useState<Presence | null>(null);
  const want = shown && (shareId !== undefined || mine);
  useEffect(() => {
    if (!want) {
      setP(null);
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const r =
          shareId !== undefined
            ? await api.sharedPresence(shareId)
            : await api.machinePresence(tab.machineId);
        if (live) setP(presenceOf(r, tab.ref.id, session.user.id));
      } catch {
        // The next read tries again; what was shown stays.
      }
      if (live) timer = setTimeout(() => void tick(), PRESENCE_POLL_MS);
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [want, api, shareId, tab.machineId, tab.ref.id, session.user.id]);
  return p;
}

const modeWord = (m: PresenceEntry['mode']): string => (m === 'control' ? 'can type' : 'viewing');

/** "Bob (can type), Carol (viewing)", each name as untrusted text. */
function People({ p }: { p: Presence }) {
  if (p.people.length === 0 && p.others === 0)
    return (
      <span className="text-muted-foreground">{p.online ? 'No one else connected' : 'Machine offline'}</span>
    );
  return (
    <span className="flex min-w-0 items-center gap-1 truncate">
      <UsersIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="sr-only">Connected now: </span>
      <span className="min-w-0 truncate">
        {p.people.map((e, i) => (
          <span key={`${e.user_id}-${i}`}>
            {i > 0 && ', '}
            <Text
              value={e.name === undefined || plain(e.name) === '' ? 'Someone' : e.name}
              className="max-w-40"
            />{' '}
            <span className="text-muted-foreground">({modeWord(e.mode)})</span>
          </span>
        ))}
        {p.others > 0 && (
          <span>
            {p.people.length > 0 && ', '}
            {p.others === 1 ? '1 other person' : `${p.others} other people`}
          </span>
        )}
      </span>
    </span>
  );
}

/** The line under a shared terminal's pane head; nothing for any other tab. */
export function SharedLine({ tab, shown }: { tab: Tab; shown: boolean }) {
  const dialogs = useDialogs();
  const mine = useSharedByMe(tab);
  const p = usePresence(tab, shown);
  const g = tab.guest;
  if (g === undefined && !mine) return null;
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/70 px-3 py-1 text-xs"
      data-testid="shared-line"
    >
      {g !== undefined ? (
        <>
          <span className="flex min-w-0 shrink items-center gap-1 whitespace-nowrap">
            Shared by <Text value={g.ownerName} className="max-w-32 font-medium" />
          </span>
          {g.role === 'terminal.viewer' ? (
            <Badge variant="warning" className="shrink-0">
              <EyeIcon className="size-3" aria-hidden="true" />
              View only
            </Badge>
          ) : (
            <Badge variant="outline" className="shrink-0">
              <KeyboardIcon className="size-3" aria-hidden="true" />
              Can type
            </Badge>
          )}
        </>
      ) : (
        <button
          type="button"
          className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => dialogs.open({ kind: 'share', machineId: tab.machineId, terminalId: tab.ref.id })}
          aria-label={`Shared: who has ${plain(tab.label)}`}
        >
          <Badge variant="success">
            <UsersIcon className="size-3" aria-hidden="true" />
            Shared
          </Badge>
        </button>
      )}
      {p !== null && <People p={p} />}
    </div>
  );
}
