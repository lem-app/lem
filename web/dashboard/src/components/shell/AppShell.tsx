// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { cn } from '@lem/design-system/react/cn';
import { agentViewOn, LemContext, useLem, type Lem } from '@/app-context';
import { AddMachineResume } from '@/components/dialogs/AddMachineDialog';
import { AccessDelivery } from '@/components/AccessDelivery';
import { EndingSoon } from '@/components/EndingSoon';
import { DialogsProvider } from '@/components/dialogs/DialogHost';
import { AddPage } from '@/components/AddPage';
import { MachineList } from '@/components/MachineList';
import { CopiedMachines, MachineNotices } from '@/components/MachineNotices';
import { MachineView } from '@/components/MachineView';
import { NotFoundPage } from '@/components/NotFound';
import { OwnTabCopySync } from '@/components/own-tab/OwnTab';
import { AppsPage } from '@/components/pages/AppsPage';
import { HomePage } from '@/components/pages/HomePage';
import { TabOpenPage } from '@/components/pages/TabOpenPage';
import { TerminalsPage } from '@/components/pages/TerminalsPage';
import { SettingsPage } from '@/components/pages/SettingsPage';
import { useChromeAway, WorkspaceView } from '@/components/WorkspaceView';
import { InvitationPage } from '@/components/sharing/Invitation';
import { ShareResume, SharingSignals } from '@/components/sharing/OwnerSharing';
import { PresenceAnnouncer } from '@/components/sharing/Presence';
import { Toasts } from '@/components/Toasts';
import { PresenceContext, PresenceStore } from '@/lib/presence-store';
import { ToastContext, ToastStore } from '@/lib/toasts';
import { GuestOriginTidy, SharedPage } from '@/components/sharing/SharedPage';
import { SharingContext, SharingStore, useSharing } from '@/lib/share-store';
import { hasAccess } from '@/lock/shares';
import { InventoryContext, InventoryStore } from '@/lib/inventory';
import { LockDelivery } from '@/components/lock/LockDelivery';
import { LockNotice } from '@/components/lock/LockNotice';
import { Reminder } from '@/components/lock/Reminder';
import { BelowPage } from '@/components/shell/BelowPage';
import { useWithoutWorkspace } from '@/components/workspace/sync-status';
import { edgeToEdge, useViewPrefs } from '@/components/workspace/tiling/view-prefs';
import { canonicalWorkspace, navigate, parseRoute, useRoute, type Route } from '@/lib/router';
import type { Workspaces } from '@/runtime/workspace';
import { useKeyboardLayout, useOverhang, useStillWhilePressed } from '@/lib/viewport';
import { useWorkspaceAddress } from '@/components/workspace/address';
import { ActivitySources } from '@/components/dialogs/ActivityDialog';
import { MachineChannels } from '@/runtime/machine-channel';
import { SessionsContext, SessionsStore } from '@/runtime/sessions';
import { MachinesAwaited } from './MachinesAwaited';
import { Sidebar, SidebarRail } from './Sidebar';
import { TopBar } from './TopBar';

function NotFound() {
  return <NotFoundPage onBack={() => navigate('/')} />;
}

function Page({ route }: { route: Route }) {
  switch (route.name) {
    case 'home':
      return <HomePage />;
    case 'apps':
      return <AppsPage />;
    case 'terminals':
      return <TerminalsPage />;
    case 'machines':
      return <MachineList />;
    case 'machine':
      return <MachineView key={route.machineId} machineId={route.machineId} />;
    case 'add':
      return <AddPage />;
    case 'settings':
      return <SettingsPage page={route.page} />;
    case 'shared':
      return <SharedRoute />;
    case 'invitation':
      return <InvitationRoute />;
    case 'tab':
      return <TabRoute key={route.label} label={route.label} />;
    case 'not-found':
      return <NotFound />;
    case 'workspace':
      return null;
  }
}

function SharedRoute() {
  const { state } = useSharing();
  if (state === 'off') return <NotFound />;
  return <SharedPage />;
}

function InvitationRoute() {
  const { state } = useSharing();
  if (state === 'off') return <NotFound />;
  return <InvitationPage />;
}

export function TabRoute({ label }: { label: string }) {
  const { session } = useLem();
  if (session.own_tab !== true) return <NotFound />;
  return <TabOpenPage label={label} notFound={<NotFound />} />;
}

function Layout() {
  const { workspace } = useLem();
  const route = useRoute();
  const onRoute = route.name;
  useEffect(() => {
    if (onRoute === 'workspace') canonicalWorkspace();
  }, [onRoute]);
  const settled = useWorkspaceAddress(route);
  const [prefs] = useViewPrefs();
  const workspaces = useSyncExternalStore(
    workspace.subscribe,
    () => workspace.snapshot.tiles?.workspaces.length ?? 0,
  );
  const onWorkspace = route.name === 'workspace';
  // With no pane there is no pane header, which is a phone's bar and the way out of the focus view.
  const without = useWithoutWorkspace();
  const bare = onWorkspace && without !== null;
  const focusView = onWorkspace && !bare && prefs.focus;
  const flush = edgeToEdge(prefs);
  const rail = !focusView && !prefs.sidebar;
  const full =
    useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.full !== null) && onWorkspace;
  const over = useOverhang();
  const { kb, away } = useStillWhilePressed(useKeyboardLayout(useChromeAway(onWorkspace, full)));
  const inventory = useContext(InventoryContext);
  const page =
    route.name === 'machine'
      ? `machine:${route.machineId}`
      : route.name === 'settings'
        ? `settings:${route.page ?? ''}`
        : route.name;
  useEffect(() => inventory?.refresh(), [page, inventory]);
  useEffect(() => {
    if (inventory === null) return;
    workspace.setEngines((id) => inventory.machine(id)?.engine_version);
    return () => workspace.setEngines(null);
  }, [workspace, inventory]);
  // Not with Safari's keyboard up on the workspace: it covers the home indicator, so the terminal
  // reaches down to the keyboard.
  const inset = !(onWorkspace && kb !== null);
  const scroller = useRef<HTMLElement>(null);
  useEffect(() => {
    if (scroller.current !== null) scroller.current.scrollTop = 0;
  }, [page]);
  const notices = cn(
    'w-full',
    !onWorkspace
      ? 'mx-auto max-w-6xl'
      : flush
        ? '[&>*]:m-2 [&>*]:w-auto'
        : 'max-md:[&>*]:m-2 max-md:[&>*]:w-auto',
    (full || away) && 'hidden',
  );
  return (
    // Fixed to the viewport, never a viewport-unit height: 100dvh made the document taller than the
    // viewport
    // (Safari on iPadOS can size it past what it shows), and the whole page scrolled.
    // The bottom inset is padding in the sidebar and <main>, not the shell's: as the shell's it
    // showed as a strip on an iPad.
    <div
      className={cn(
        'fixed inset-0 flex overflow-hidden pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]',
        bare ? 'md:pt-[env(safe-area-inset-top)]' : (away || onWorkspace) && 'pt-[env(safe-area-inset-top)]',
      )}
      style={{
        bottom: -over,
        paddingBottom: over,
        ...(onWorkspace &&
          kb !== null && {
            bottom: 'auto',
            height: kb.top + kb.height + over,
            ...(away && { paddingTop: `calc(${kb.top}px + env(safe-area-inset-top))` }),
          }),
      }}
      data-chrome={away ? 'away' : undefined}
    >
      <Sidebar
        route={route}
        workspaces={workspaces}
        className={cn(
          'min-h-0 max-md:hidden',
          inset && 'pb-[env(safe-area-inset-bottom)]',
          (full || focusView || rail) && 'hidden',
        )}
      />
      {rail && (
        <SidebarRail
          route={route}
          workspaces={workspaces}
          className={cn(
            'min-h-0 max-md:hidden',
            inset && 'pb-[calc(env(safe-area-inset-bottom)+0.75rem)]',
            full && 'hidden',
          )}
        />
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <TopBar
          route={route}
          workspaces={workspaces}
          className={cn(bare ? 'md:hidden' : (full || away || onWorkspace) && 'hidden')}
        />
        <main
          ref={scroller}
          className={cn(
            'flex min-h-0 flex-1 flex-col',
            onWorkspace
              ? cn(
                  !flush && 'md:p-2',
                  inset && 'pb-[env(safe-area-inset-bottom)]',
                  inset && !flush && 'md:pb-[calc(env(safe-area-inset-bottom)+0.75rem)]',
                )
              : 'overflow-y-auto overscroll-contain px-4 pt-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] md:px-8 md:pt-8 md:pb-[calc(env(safe-area-inset-bottom)+2rem)]',
          )}
          data-page-scroll={onWorkspace ? undefined : ''}
        >
          <div className={cn(notices, 'max-md:[&>*~*]:hidden')}>
            <LockNotice />
            <EndingSoon />
            <MachineNotices />
            <CopiedMachines />
            <LockNotice count />
          </div>
          <div className={notices}>
            {!full && (
              <div className="mb-4 empty:hidden">
                <Reminder />
              </div>
            )}
          </div>
          <div className={cn('mx-auto w-full max-w-6xl', onWorkspace && 'hidden')}>
            <Page route={route} />
          </div>
          <WorkspaceView visible={onWorkspace} settled={settled} typing={away} without={without} />
        </main>
      </div>
    </div>
  );
}

function localStorageOrNull(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

const STARTS_LATE: ReadonlySet<Route['name']> = new Set<Route['name']>(['workspace', 'tab']);

function useSessionsStore(
  on: boolean,
  workspace: Workspaces,
  inventory: InventoryStore,
): SessionsStore | null {
  const [store, setStore] = useState<SessionsStore | null>(null);
  useEffect(() => {
    if (!on) return;
    const channels = new MachineChannels({
      workspace,
      inventory,
      startLate: STARTS_LATE.has(parseRoute(location.pathname).name),
    });
    const made = new SessionsStore(channels, inventory);
    setStore(made);
    const end = () => made.close();
    workspace.signal.addEventListener('abort', end);
    return () => {
      workspace.signal.removeEventListener('abort', end);
      made.close();
      channels.close();
      setStore(null);
    };
  }, [on, workspace, inventory]);
  return store;
}

export function AppShell({ lem }: { lem: Lem }) {
  const store = useMemo(() => new InventoryStore(lem.api), [lem.api]);
  const userId = lem.session.user.id;
  const sharingOn = lem.session.sharing === true;
  // Apps only where the frames are cross-site with the dashboard.
  const appsOn = sharingOn && lem.session.app_sharing === true;
  const sharing = useMemo(
    () =>
      new SharingStore(lem.api, {
        storage: localStorageOrNull(),
        key: `lem-shared-seen:${userId}`,
        on: sharingOn,
        apps: appsOn,
        access: (s) => hasAccess(s, lem.lock),
      }),
    [lem.api, lem.lock, userId, sharingOn, appsOn],
  );
  const presence = useMemo(() => new PresenceStore(lem.api, userId), [lem.api, userId]);
  const toasts = useMemo(() => new ToastStore(), []);
  useEffect(() => () => presence.close(), [presence]);
  useEffect(() => () => toasts.close(), [toasts]);
  useEffect(() => {
    store.refresh();
    return store.refreshOnFocus();
  }, [store]);
  useEffect(() => lem.names?.subscribe(store.readAgain), [lem.names, store]);
  useEffect(
    () => lem.sealed?.subscribe(() => void store.reloadMachines().catch(() => {})),
    [lem.sealed, store],
  );
  useEffect(() => lem.names?.watchHidden(store.hide), [lem.names, store]);
  useEffect(() => {
    void sharing.refresh('owned');
    return () => sharing.close();
  }, [sharing]);
  // No machine is asked for anything with the Agent view off.
  const asks = agentViewOn(lem.session);
  const sessions = useSessionsStore(asks, lem.workspace, store);
  return (
    <LemContext.Provider value={lem}>
      <InventoryContext.Provider value={store}>
        <SharingContext.Provider value={sharing}>
          <PresenceContext.Provider value={presence}>
            <ToastContext.Provider value={toasts}>
              <SessionsContext.Provider value={sessions}>
                <DialogsProvider>
                  <ShareResume />
                  <AddMachineResume />
                  <SharingSignals />
                  <ActivitySources />
                  <PresenceAnnouncer />
                  <GuestOriginTidy />
                  <OwnTabCopySync />
                  <LockDelivery />
                  <AccessDelivery />
                  <MachinesAwaited />
                  <Layout />
                  <BelowPage />
                  <Toasts />
                </DialogsProvider>
              </SessionsContext.Provider>
            </ToastContext.Provider>
          </PresenceContext.Provider>
        </SharingContext.Provider>
      </InventoryContext.Provider>
    </LemContext.Provider>
  );
}
