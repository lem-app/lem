// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useRef } from 'react';
import type { ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { Alert, Skeleton } from '@/components/ui/card';
import { navigate } from '@/lib/router';
import { usePoll, useSharing, useSharingStore } from '@/lib/share-store';
import {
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
import { GUEST_LINE } from '@/lock/shares';
import { useOwnedSeen, useReports } from './actions';
import { Group } from './bits';
import { OwnerShareRow } from './OwnerShares';
import { canOpenShared, openShared } from './SharedPage';

function useReview(): (s: ShareItem) => void {
  const dialogs = useDialogs();
  return (s) =>
    dialogs.open({ kind: 'share', machineId: s.machine_id, resourceId: s.resource, confirm: s.id });
}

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

export function SharingSection() {
  const { state } = useSharing();
  return state === 'on' ? <SharingList /> : null;
}

function SharingList() {
  const { apps } = useSharing();
  const owned = useOwnedSeen();
  usePoll('owned');
  const review = useReview();
  const all = owned.state === 'ok' ? owned.value : [];
  const list = all.map((x) => x.share);
  useReports(list.filter((s) => !isOver(s)).map((s) => s.machine_id));
  const waiting = list.filter((s) => s.state === 'accepted');
  const stopped = all.filter((x) => x.on === 'ended').map((x) => x.share);
  const active = list.filter((s) => s.state === 'active' && !stopped.includes(s));
  const invited = list.filter((s) => s.state === 'invited');
  const ended = list.filter(isOver).slice(0, 20);
  const word = (s: ShareItem) => all.find((x) => x.share === s);
  const row = (s: ShareItem) => (
    <OwnerShareRow
      key={`${s.machine_id} ${s.id}`}
      share={s}
      on={word(s)?.on}
      waits={word(s)?.waits}
      showTerminal
      onReview={review}
    />
  );
  const heading = useRef<HTMLHeadingElement>(null);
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
      {owned.state === 'ok' && waiting.length + stopped.length + active.length + invited.length === 0 && (
        <p className="text-sm text-muted-foreground">You aren't sharing anything.</p>
      )}
      <Group level={3} title="Waiting for you" count={waiting.length}>
        {waiting.map(row)}
      </Group>
      <Group level={3} title="Shared" count={active.length}>
        {active.map(row)}
      </Group>
      <Group level={3} title="Ended when Lock changed" count={stopped.length}>
        {stopped.map(row)}
      </Group>
      {stopped.length > 0 && <p className="text-xs text-muted-foreground">{GUEST_LINE}</p>}
      <Group level={3} title="Invitations" count={invited.length}>
        {invited.map(row)}
      </Group>
      <Group level={3} title="History" count={ended.length}>
        {ended.map(row)}
      </Group>
    </section>
  );
}

// Never continued from the address alone: the owner clicks again.
export function ShareResume() {
  const dialogs = useDialogs();
  const { state, owned } = useSharing();
  const done = useRef(false);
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
