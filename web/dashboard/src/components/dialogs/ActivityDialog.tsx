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

import {
  ArrowRightIcon,
  BellSimpleIcon,
  CircleNotchIcon,
  EnvelopeSimpleIcon,
  HardDrivesIcon,
  SignInIcon,
  UserCheckIcon,
  UsersThreeIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { MachineNotice, SessionInfo } from '@/api/types';
import { useLem, useLoad } from '@/app-context';
import { Eyebrow } from '@/components/brand';
import { noticeText, useCurrentNames } from '@/components/MachineNotices';
import { NOT_YOU } from '@/components/SecurityLists';
import { canOpenShared, openShared } from '@/components/sharing/SharedPage';
import { Button } from '@/components/ui/button';
import { Alert, Badge } from '@/components/ui/card';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { STATE_ICON } from '@/components/workspace/TabSignals';
import { pollWhileHidden } from '@/lib/hidden-poll';
import { REFRESH_MS, useNotices } from '@/lib/notices';
import { navigate } from '@/lib/router';
import { useSharing, useSharingStore } from '@/lib/share-store';
import { cn, since } from '@/lib/utils';
import { activityFor, type ActivityItem, type ActivitySnapshot } from '@/runtime/activity';
import { keysToTab, notifierFor } from '@/runtime/notify';
import { useDialogs, type DialogProps } from './controller';

export const RECENT_MAX = 20;

function useActivity(): ActivitySnapshot {
  const store = activityFor(useLem().session.user.id);
  return useSyncExternalStore(store.subscribe, store.snapshot);
}

export function useUnseen(): number {
  return useActivity().unseenCount;
}

export function ActivitySources() {
  const { api, session, machineNotices } = useLem();
  const store = activityFor(session.user.id);
  const sharing = useSharing();
  const sharingStore = useSharingStore();
  const { notices } = useNotices();
  const dialogs = useDialogs();
  useEffect(() => store.setSharing(sharing), [store, sharing]);
  useEffect(() => store.setNotices(notices), [store, notices]);
  useEffect(() => {
    let live = true;
    let last = -Infinity;
    const sessions = async (): Promise<'ok'> => {
      const l = await api.sessions();
      if (live) store.setSessions(l.sessions);
      return 'ok';
    };
    const read = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < REFRESH_MS) return;
      last = Date.now();
      void Promise.resolve()
        .then(sessions)
        .catch(() => {});
    };
    read();
    document.addEventListener('visibilitychange', read);
    window.addEventListener('focus', read);
    const stopHidden = pollWhileHidden([
      machineNotices.read,
      sessions,
      ...(sharingStore === null ? [] : [sharingStore.readPolled]),
    ]);
    return () => {
      live = false;
      stopHidden();
      document.removeEventListener('visibilitychange', read);
      window.removeEventListener('focus', read);
    };
  }, [api, store, machineNotices, sharingStore]);
  useEffect(() => store.onOpenRequest(() => dialogs.open({ kind: 'activity' })), [store, dialogs]);
  return null;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-1">
      <Eyebrow id={id} className="px-1">
        {title}
      </Eyebrow>
      <ul className="-mx-1.5 flex flex-col" aria-labelledby={id}>
        {children}
      </ul>
    </section>
  );
}

function Row({
  fresh,
  icon,
  title,
  detail,
  at,
  badge,
  onOpen,
  actions,
}: {
  fresh: boolean;
  icon: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  at?: number | null;
  badge?: ReactNode;
  onOpen?: () => void;
  actions?: ReactNode;
}) {
  const text = (
    <>
      <span
        aria-hidden="true"
        className={cn('mt-[7px] size-1.5 shrink-0 rounded-full', fresh && 'bg-brand')}
        data-fresh={fresh ? 'true' : undefined}
      />
      <span className="mt-0.5 inline-flex shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm [overflow-wrap:anywhere]">
          {title}
          {fresh && <span className="sr-only">, new</span>}
        </span>
        {detail !== undefined && <span className="text-xs text-muted-foreground">{detail}</span>}
      </span>
      {badge}
      {at != null && actions === undefined && (
        <span className="shrink-0 pt-0.5 text-xs text-muted-foreground">{since(at)}</span>
      )}
    </>
  );
  const cls = 'flex min-w-0 flex-1 items-start gap-2.5 rounded-md px-1.5 py-1.5 text-left';
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-1">
      {onOpen === undefined ? (
        <div className={cls}>{text}</div>
      ) : (
        <button
          type="button"
          className={cn(
            cls,
            'cursor-pointer hover:bg-muted focus-visible:bg-muted focus-visible:outline-none',
          )}
          onClick={onOpen}
        >
          {text}
        </button>
      )}
      {actions !== undefined && (
        <div className="flex shrink-0 items-center gap-1.5 py-1 max-md:basis-full max-md:pl-9 [&>*]:max-md:h-9 [&>*]:max-md:px-3.5">
          {actions}
        </div>
      )}
    </li>
  );
}

function BrowserNotifications() {
  const lem = useLem();
  const notifier = notifierFor(lem.session.user.id);
  const state = useSyncExternalStore(notifier.subscribe, notifier.snapshot);
  const id = useId();
  if (state === 'unsupported') return <span />;
  const blocked = state === 'blocked' ? 'Notifications are blocked in this browser' : undefined;
  return (
    <div className="flex items-center gap-2.5" title={blocked}>
      <Switch
        aria-labelledby={id}
        checked={state === 'on'}
        disabled={state === 'blocked'}
        title={blocked}
        onCheckedChange={(on) => {
          if (on) void notifier.turnOn();
          else notifier.turnOff();
        }}
      />
      <span id={id} className={cn('text-sm', blocked !== undefined && 'text-muted-foreground')}>
        Browser notifications
      </span>
    </div>
  );
}

const TERMINAL_ICON = (i: ActivityItem): ReactNode => {
  const state = i.why === 'blocked' || i.why === 'done' || i.why === 'error' ? STATE_ICON[i.why] : null;
  if (state === null) return <BellSimpleIcon aria-hidden="true" />;
  return <state.icon aria-hidden="true" weight="bold" className={state.className} />;
};

const SHARING_ICON: Partial<Record<ActivityItem['kind'], Icon>> = {
  invited: EnvelopeSimpleIcon,
  'invited-more': EnvelopeSimpleIcon,
  accepted: UserCheckIcon,
  joined: UserCheckIcon,
  given: UsersThreeIcon,
  ended: UsersThreeIcon,
};

function useGo(close: () => void): (i: ActivityItem) => void {
  const { workspace } = useLem();
  const dialogs = useDialogs();
  return (i) => {
    const t = i.target;
    switch (t.kind) {
      case 'tab':
        close();
        // The keys go to the tab's own button, never into its frame.
        workspace.show(t.tabId);
        workspace.dropKeys();
        navigate('/workspace');
        requestAnimationFrame(() => keysToTab(t.tabId));
        return;
      case 'invitation':
        dialogs.open({ kind: 'invitation', share: t.share });
        return;
      case 'share':
        dialogs.open({
          kind: 'share',
          machineId: t.share.machine_id,
          resourceId: t.share.resource,
          ...(t.confirm ? { confirm: t.share.id } : {}),
        });
        return;
      case 'open-shared':
        close();
        if (canOpenShared(t.share)) void openShared(workspace, t.share).catch(() => {});
        else navigate('/shared');
        return;
      case 'shared':
        close();
        navigate('/shared');
        return;
      case 'machine':
        close();
        navigate(`/machines/${t.machineId}`);
        return;
      case 'security':
        close();
        navigate('/settings');
        return;
    }
  };
}

function NoticeAnswers({ notice, close }: { notice: MachineNotice; close: () => void }) {
  const { ackThrough } = useNotices();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      {failed && <span className="text-xs text-destructive">Could not save; try again.</span>}
      <Button asChild size="xs" variant="ghost">
        <a
          href="/settings"
          title={NOT_YOU}
          onClick={(e) => {
            e.preventDefault();
            close();
            navigate('/settings');
          }}
        >
          Not you?
        </a>
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setFailed(false);
          ackThrough(notice.seq)
            .catch(() => setFailed(true))
            .finally(() => setBusy(false));
        }}
      >
        {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
        Got it
      </Button>
    </>
  );
}

function NeedsYou({ items, close }: { items: readonly ActivityItem[]; close: () => void }) {
  const go = useGo(close);
  const current = useCurrentNames();
  if (items.length === 0) return null;
  return (
    <Section title="Needs you">
      {items.map((i) => {
        if (i.target.kind === 'tab')
          return (
            <Row
              key={i.id}
              fresh
              icon={TERMINAL_ICON(i)}
              title={i.title}
              detail={i.detail}
              at={i.at}
              onOpen={() => go(i)}
            />
          );
        if (i.notice !== undefined) {
          const now = current(i.notice.machine_id);
          return (
            <Row
              key={i.id}
              fresh
              icon={<HardDrivesIcon aria-hidden="true" />}
              title={noticeText(i.notice, now)}
              onOpen={now === undefined ? undefined : () => go(i)}
              actions={<NoticeAnswers notice={i.notice} close={close} />}
            />
          );
        }
        const I = SHARING_ICON[i.kind] ?? UsersThreeIcon;
        return (
          <Row
            key={i.id}
            fresh
            icon={<I aria-hidden="true" />}
            title={i.title}
            detail={i.detail}
            at={i.at}
            onOpen={() => go(i)}
            // An invitation is answered only in its own dialog, which shows who invites and has
            // Report.
            actions={
              i.kind === 'invited' || i.kind === 'accepted' ? (
                <Button size="xs" variant="outline" onClick={() => go(i)}>
                  Review
                </Button>
              ) : undefined
            }
          />
        );
      })}
    </Section>
  );
}

type RecentRow =
  | { k: 'item'; at: number; item: ActivityItem }
  | { k: 'change'; at: number; notice: MachineNotice }
  | { k: 'signin'; at: number; session: SessionInfo };

function Recent({
  rows,
  fresh,
  close,
}: {
  rows: readonly RecentRow[];
  fresh: (r: RecentRow) => boolean;
  close: () => void;
}) {
  const go = useGo(close);
  const current = useCurrentNames();
  if (rows.length === 0) return null;
  return (
    <Section title="Recent">
      {rows.map((r) => {
        if (r.k === 'item') {
          const i = r.item;
          const I = SHARING_ICON[i.kind];
          return (
            <Row
              key={i.id}
              fresh={fresh(r)}
              icon={I === undefined ? TERMINAL_ICON(i) : <I aria-hidden="true" />}
              title={i.title}
              detail={i.detail}
              at={i.at}
              onOpen={() => go(i)}
            />
          );
        }
        if (r.k === 'change') {
          const now = current(r.notice.machine_id);
          return (
            <Row
              key={`change:${r.notice.seq}`}
              fresh={fresh(r)}
              icon={<HardDrivesIcon aria-hidden="true" />}
              title={noticeText(r.notice, now)}
              onOpen={
                now === undefined
                  ? undefined
                  : () => {
                      close();
                      navigate(`/machines/${r.notice.machine_id}`);
                    }
              }
            />
          );
        }
        const s = r.session;
        return (
          <Row
            key={s.session_id}
            fresh={fresh(r)}
            icon={<SignInIcon aria-hidden="true" />}
            title={`Signed in on ${s.agent ?? 'an unknown browser'} · ${s.network ?? 'an unknown network'}`}
            badge={s.current ? <Badge variant="success">This session</Badge> : undefined}
            at={s.signed_in_at}
          />
        );
      })}
    </Section>
  );
}

export function ActivityDialog({ close }: DialogProps<'activity'>) {
  const { api, session } = useLem();
  const store = activityFor(session.user.id);
  const sharing = useSharingStore();
  const a = useActivity();
  const { notices } = useNotices();
  const [list] = useLoad(() => api.sessions(), 'activity');
  const [at] = useState(() => {
    const s = store.snapshot();
    return {
      mark: s.seenMark,
      fresh: new Set([...s.recent.filter((i) => i.unseen), ...s.signIns].map((i) => i.id)),
    };
  });
  useEffect(() => {
    sharing?.markSeen();
    store.opened();
  }, [store, sharing]);
  useEffect(() => {
    if (list.state === 'ok') store.setSessions(list.value.sessions, true);
  }, [store, list]);

  const undismissed = new Set(notices.map((n) => n.seq));
  const rows: RecentRow[] = [
    ...a.recent.map((item): RecentRow => ({ k: 'item', at: item.at ?? 0, item })),
    ...(list.state === 'ok'
      ? [
          ...(list.value.machine_changes ?? [])
            .filter((n) => !undismissed.has(n.seq))
            .map((notice): RecentRow => ({ k: 'change', at: notice.at, notice })),
          ...list.value.sessions.map((session): RecentRow => ({
            k: 'signin',
            at: session.signed_in_at,
            session,
          })),
        ]
      : []),
  ]
    .sort((x, y) => y.at - x.at)
    .slice(0, RECENT_MAX);
  const fresh = (r: RecentRow) =>
    r.k === 'item'
      ? at.fresh.has(r.item.id) || r.item.unseen
      : r.at > at.mark || (r.k === 'signin' && at.fresh.has(`signin:${r.session.session_id}`));
  const empty = a.needsYou.length === 0 && rows.length === 0 && list.state !== 'loading';

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && close()}
      className="max-md:m-0 max-md:h-dvh max-md:max-h-dvh max-md:rounded-none max-md:border-0 max-md:pt-[env(safe-area-inset-top)]"
    >
      <DialogHeader>
        <DialogTitle tabIndex={-1} data-autofocus className="focus:outline-none">
          Activity
        </DialogTitle>
      </DialogHeader>
      <DialogBody className="gap-5 pb-3 max-md:flex-1">
        {empty && <p className="text-sm text-muted-foreground">Nothing new.</p>}
        <NeedsYou items={a.needsYou} close={close} />
        {list.state === 'error' && <Alert variant="destructive">{list.message}</Alert>}
        <Recent rows={rows} fresh={fresh} close={close} />
        {list.state === 'loading' && (
          <p className="text-sm text-muted-foreground" role="status" aria-label="Loading security activity">
            Loading…
          </p>
        )}
      </DialogBody>
      <DialogFooter className="flex-row items-center justify-between border-t border-border pt-3 sm:justify-between">
        <BrowserNotifications />
        <a
          href="/settings"
          className="inline-flex items-center gap-1.5 rounded-md text-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(e) => {
            e.preventDefault();
            close();
            navigate('/settings');
          }}
        >
          All security activity
          <ArrowRightIcon aria-hidden="true" className="size-3.5" />
        </a>
      </DialogFooter>
    </Dialog>
  );
}
