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
 * anything by itself), and the shell's sharing notes (SharingSignals).
 */

import { UserCheckIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import type { ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/card';
import { navigate } from '@/lib/router';
import { joined, usePoll, useSharing, useSharingStore } from '@/lib/share-store';
import {
  failText,
  granteeName,
  granteeQuoted,
  isHeld,
  isOver,
  machineName,
  ownerName,
  readResume,
  ROLE_LABEL,
  tabStorage,
  takeDraft,
  resourceName,
  toastName,
} from '@/lib/sharing';
import { useToast } from '@/lib/toasts';
import { useStopSharing } from './actions';
import { Group, Text } from './bits';
import { OwnerShareRow } from './OwnerShares';
import { canOpenShared, openShared } from './SharedPage';

/** Opens a share's confirmation in its terminal's dialog. */
function useReview(): (s: ShareItem) => void {
  const dialogs = useDialogs();
  return (s) =>
    dialogs.open({ kind: 'share', machineId: s.machine_id, resourceId: s.resource, confirm: s.id });
}

/**
 * The shell's sharing notes: both lists are read while the user is signed
 * in (slowly, and not while the page is hidden: lib/share-store.ts), so
 * the nav's counts stay right on every page, and a note says when someone
 * accepted an invitation (Review), an invitation arrived, or access was
 * given (Open).
 */
export function SharingSignals() {
  const { state } = useSharing();
  const store = useSharingStore();
  const { workspace } = useLem();
  const dialogs = useDialogs();
  const toast = useToast();
  usePoll('owned', state === 'on');
  usePoll('shared', state === 'on');
  useEffect(() => {
    if (store === null) return;
    return store.onEvent((ev) => {
      const s = ev.share;
      switch (ev.kind) {
        case 'accepted':
          toast({
            text: `Invitation accepted by ${granteeQuoted(s)}: ${toastName(resourceName(s))} on ${toastName(machineName(s))} (${ROLE_LABEL[s.role]}).`,
            action: {
              label: 'Review',
              run: () =>
                dialogs.open({
                  kind: 'share',
                  machineId: s.machine_id,
                  resourceId: s.resource,
                  confirm: s.id,
                }),
            },
          });
          return;
        case 'joined':
          toast({
            text: `${granteeQuoted(s)} accepted and now has access: ${toastName(resourceName(s))} on ${toastName(machineName(s))} (${ROLE_LABEL[s.role]}).`,
            action: {
              label: 'Manage',
              run: () => dialogs.open({ kind: 'share', machineId: s.machine_id, resourceId: s.resource }),
            },
          });
          return;
        case 'invited':
          toast({
            text: `New invitation from ${toastName(ownerName(s))}: ${toastName(resourceName(s))}.`,
            action: { label: 'Review', run: () => dialogs.open({ kind: 'invitation', share: s }) },
          });
          return;
        case 'given':
          toast({
            text: `Access given by ${toastName(ownerName(s))}: ${toastName(resourceName(s))}.`,
            action: canOpenShared(s)
              ? { label: 'Open', run: () => void openShared(workspace, s).catch(() => {}) }
              : { label: 'Shared with me', run: () => navigate('/shared') },
          });
          return;
      }
    });
  }, [store, toast, dialogs, workspace]);
  return null;
}

/**
 * Home: accounts that accepted an invitation and wait for the owner, and
 * shares given on an email invitation's acceptance (ADR-0010 §18). The
 * owner is told of each of those until they dismiss it or stop sharing,
 * here and in the nav's count: the control plane keeps the notice, so it
 * is there after a reload, and on the next visit days later.
 */
export function AcceptedNotice() {
  return (
    <>
      <JoinedNotice />
      <WaitingNotice />
    </>
  );
}

function WaitingNotice() {
  const { owned } = useSharing();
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
              <Text value={resourceName(s)} className="max-w-40 font-medium" /> on{' '}
              <Text value={machineName(s)} className="max-w-40" /> ({ROLE_LABEL[s.role]}).
            </p>
            <Button size="xs" className="max-md:h-11 max-md:px-4" onClick={() => review(s)}>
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

/** Shares given on acceptance whose notice the owner has not dismissed. */
function JoinedNotice() {
  const { api } = useLem();
  const { owned } = useSharing();
  const store = useSharingStore();
  const stop = useStopSharing();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  if (owned.state !== 'ok') return null;
  const given = owned.value.filter(joined);
  if (given.length === 0) return null;
  const dismiss = async (s: ShareItem) => {
    setBusy(s.id);
    try {
      await api.dismissShareNotice(s.id);
    } catch (e) {
      toast({ text: `Couldn't dismiss the notice. ${failText(e)}`, tone: 'warning' });
    } finally {
      setBusy(null);
    }
    void store?.refresh('owned');
  };
  const stopSharing = async (s: ShareItem) => {
    setBusy(s.id);
    try {
      await stop(s);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="flex flex-col gap-2" data-testid="joined-notice">
      {given.slice(0, 3).map((s) => (
        <Alert key={s.id} icon={UserCheckIcon} className="py-2" aria-label="Given access on acceptance">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <p className="min-w-0 flex-1">
              <Text value={granteeName(s)} className="max-w-64 font-medium" /> joined{' '}
              <Text value={resourceName(s)} className="max-w-40 font-medium" /> on{' '}
              <Text value={machineName(s)} className="max-w-40" /> ({ROLE_LABEL[s.role]}).
            </p>
            <div className="flex gap-2">
              <Button
                size="xs"
                variant="outline"
                className="max-md:h-11 max-md:px-4"
                disabled={busy === s.id}
                onClick={() => void stopSharing(s)}
              >
                Stop sharing
              </Button>
              <Button
                size="xs"
                variant="ghost"
                className="max-md:h-11 max-md:px-4"
                disabled={busy === s.id}
                onClick={() => void dismiss(s)}
              >
                Dismiss
              </Button>
            </div>
          </div>
        </Alert>
      ))}
      {given.length > 3 && (
        <p className="text-xs text-muted-foreground">
          And {given.length - 3} more under Settings &amp; security, Sharing.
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
  const { owned, apps } = useSharing();
  usePoll('owned');
  const review = useReview();
  const list = owned.state === 'ok' ? owned.value : [];
  const waiting = list.filter((s) => s.state === 'accepted');
  const active = list.filter((s) => s.state === 'active');
  const invited = list.filter((s) => s.state === 'invited');
  const ended = list.filter(isOver).slice(0, 20);
  const row = (s: ShareItem) => <OwnerShareRow key={s.id} share={s} showTerminal onReview={review} />;
  const heading = useRef<HTMLHeadingElement>(null);
  // Sent here to see every invitation (a limit refusal's link): this
  // section, at once.
  useEffect(() => {
    if (new URLSearchParams(location.search).get('section') !== 'sharing') return;
    history.replaceState(null, '', location.pathname);
    heading.current?.scrollIntoView?.({ block: 'start' });
    heading.current?.focus();
  }, []);
  return (
    <section className="flex flex-col gap-3" aria-labelledby="sharing-title">
      <div className="flex flex-col gap-0.5">
        <h2
          id="sharing-title"
          ref={heading}
          tabIndex={-1}
          className="text-base font-semibold tracking-tight focus:outline-none"
        >
          Sharing
        </h2>
        <p className="text-sm text-muted-foreground">
          {apps
            ? 'Terminals and apps you share, and invitations you sent. Share one from its menu.'
            : 'Terminals you share, and invitations you sent. Share a terminal from its menu.'}
        </p>
      </div>
      {owned.state === 'loading' && <Skeleton className="h-16 rounded-xl" />}
      {owned.state === 'error' && <Alert variant="destructive">{owned.message}</Alert>}
      {owned.state === 'ok' && waiting.length + active.length + invited.length === 0 && (
        <p className="text-sm text-muted-foreground">You aren't sharing anything.</p>
      )}
      <Group level={3} title="Waiting for you" count={waiting.length}>
        {waiting.map(row)}
      </Group>
      <Group level={3} title="Shared" count={active.length}>
        {active.map(row)}
      </Group>
      <Group level={3} title="Invitations" count={invited.length}>
        {invited.map(row)}
      </Group>
      <Group level={3} title="History" count={ended.length}>
        {ended.map(row)}
      </Group>
    </section>
  );
}

/** After a step-up: the form or the confirmation it interrupted, again.
 * After Continue sharing's: that app's Share dialog, its Continue sharing
 * there to click again (never continued from the address alone). */
export function ShareResume() {
  const dialogs = useDialogs();
  const { state, owned } = useSharing();
  const done = useRef(false);
  // Read once, as the page loaded.
  const resume = useRef(readResume(location.search)).current;
  useEffect(() => {
    if (done.current || resume === null) return;
    if (!('share' in resume) && owned.state === 'loading') return;
    done.current = true;
    history.replaceState(null, '', location.pathname);
    if (state !== 'on') return;
    if ('share' in resume) {
      const draft = takeDraft(tabStorage());
      if (draft !== null)
        dialogs.open({ kind: 'share', machineId: draft.machineId, resourceId: draft.resourceId, draft });
      return;
    }
    const id = 'confirm' in resume ? resume.confirm : resume.repin;
    const s = owned.state === 'ok' ? owned.value.find((x) => x.id === id) : undefined;
    if (s === undefined) return;
    if ('confirm' in resume)
      dialogs.open({
        kind: 'share',
        machineId: s.machine_id,
        resourceId: s.resource,
        confirm: s.id,
        signedIn: true,
      });
    else if (isHeld(s)) dialogs.open({ kind: 'share', machineId: s.machine_id, resourceId: s.resource });
  }, [resume, state, owned, dialogs]);
  return null;
}
