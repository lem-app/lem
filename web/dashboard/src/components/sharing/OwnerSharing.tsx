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
 * The owner's sharing outside a terminal's own dialog: the notice on Home
 * of people who accepted and wait for the owner (sharing.md §3.5), the
 * Sharing section of Settings & security (§3.8), and the pick-up after a
 * sign-in (ShareResume: ?share=resume reopens the form kept in this tab,
 * ?confirm=<share> reopens that share's confirmation; neither does
 * anything by itself).
 */

import { UserCheckIcon } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';
import type { ShareItem } from '@/api/types';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { Alert, Card, Skeleton } from '@/components/ui/card';
import { usePoll, useSharing } from '@/lib/share-store';
import {
  granteeName,
  isOver,
  machineName,
  readResume,
  tabStorage,
  takeDraft,
  terminalName,
} from '@/lib/sharing';
import { Text } from './bits';
import { OwnerShareRow } from './OwnerShares';

/** Opens a share's confirmation in its terminal's dialog. */
function useReview(): (s: ShareItem) => void {
  const dialogs = useDialogs();
  return (s) =>
    dialogs.open({ kind: 'share', machineId: s.machine_id, terminalId: s.resource, confirm: s.id });
}

/** Home: accounts that accepted an invitation and wait for the owner. */
export function AcceptedNotice() {
  const { state, owned } = useSharing();
  usePoll('owned', state !== 'off');
  const review = useReview();
  if (owned.state !== 'ok') return null;
  const waiting = owned.value.filter((s) => s.state === 'accepted');
  if (waiting.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="accepted-notice">
      {waiting.slice(0, 3).map((s) => (
        <Alert key={s.id} icon={UserCheckIcon} className="py-2" aria-label="Waiting for you to give access">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <p className="min-w-0 flex-1">
              <Text value={granteeName(s)} className="max-w-64 font-medium" /> accepted your invitation to{' '}
              <Text value={terminalName(s)} className="max-w-40 font-medium" /> on{' '}
              <Text value={machineName(s)} className="max-w-40" />.
            </p>
            <Button size="xs" onClick={() => review(s)}>
              Review
            </Button>
          </div>
        </Alert>
      ))}
      {waiting.length > 3 && (
        <p className="text-xs text-muted-foreground">
          And {waiting.length - 3} more under Settings &amp; security, Sharing.
        </p>
      )}
    </div>
  );
}

/** Settings & security → Sharing: every share the user made. */
export function SharingSection() {
  const { state } = useSharing();
  return state === 'on' ? <SharingList /> : null;
}

function SharingList() {
  const { owned } = useSharing();
  usePoll('owned');
  const review = useReview();
  const list = owned.state === 'ok' ? owned.value : [];
  const open = list.filter((s) => !isOver(s));
  const ended = list.filter(isOver).slice(0, 20);
  return (
    <section className="flex flex-col gap-3" aria-labelledby="sharing-title">
      <div className="flex flex-col gap-0.5">
        <h2 id="sharing-title" className="text-base font-semibold tracking-tight">
          Sharing
        </h2>
        <p className="text-sm text-muted-foreground">
          Terminals you share, and invitations you sent. Share a terminal from its menu.
        </p>
      </div>
      {owned.state === 'loading' && <Skeleton className="h-16 rounded-xl" />}
      {owned.state === 'error' && <Alert variant="destructive">{owned.message}</Alert>}
      {owned.state === 'ok' && open.length === 0 && (
        <p className="text-sm text-muted-foreground">You are not sharing anything.</p>
      )}
      {open.length > 0 && (
        <Card>
          <ul aria-label="Shared by you" className="flex flex-col divide-y divide-border px-4">
            {open.map((s) => (
              <OwnerShareRow key={s.id} share={s} showTerminal onReview={review} />
            ))}
          </ul>
        </Card>
      )}
      {ended.length > 0 && (
        <>
          <h3 className="text-sm font-medium text-muted-foreground">History</h3>
          <Card>
            <ul aria-label="Sharing history" className="flex flex-col divide-y divide-border px-4">
              {ended.map((s) => (
                <OwnerShareRow key={s.id} share={s} showTerminal onReview={review} />
              ))}
            </ul>
          </Card>
        </>
      )}
    </section>
  );
}

/** After a step-up: the form or the confirmation it interrupted, again. */
export function ShareResume() {
  const dialogs = useDialogs();
  const { state, owned } = useSharing();
  const done = useRef(false);
  // Read once, as the page loaded.
  const resume = useRef(readResume(location.search)).current;
  useEffect(() => {
    if (done.current || resume === null || state === 'unknown') return;
    if ('confirm' in resume && owned.state === 'loading') return;
    done.current = true;
    history.replaceState(null, '', location.pathname);
    if (state !== 'on') return;
    if ('share' in resume) {
      const draft = takeDraft(tabStorage());
      if (draft !== null)
        dialogs.open({ kind: 'share', machineId: draft.machineId, terminalId: draft.terminalId, draft });
      return;
    }
    const s = owned.state === 'ok' ? owned.value.find((x) => x.id === resume.confirm) : undefined;
    if (s !== undefined)
      dialogs.open({ kind: 'share', machineId: s.machine_id, terminalId: s.resource, confirm: s.id });
  }, [resume, state, owned, dialogs]);
  return null;
}
