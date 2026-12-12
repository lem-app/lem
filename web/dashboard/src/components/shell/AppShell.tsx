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
 * The signed-in dashboard (docs/design/dashboard-workspace.md §2): the
 * shared inventory and the dialog controller, the sidebar, the top bar, the
 * machine notices and the page of the route. The workspace stays mounted on
 * every page (hidden off it), so its frames never reload.
 */

import { useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { LemContext, useLem, type Lem } from '@/app-context';
import { DialogsProvider } from '@/components/dialogs/DialogHost';
import { EnrollPage } from '@/components/EnrollPage';
import { MachineList } from '@/components/MachineList';
import { MachineNotices } from '@/components/MachineNotices';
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
import { InventoryContext, InventoryStore } from '@/lib/inventory';
import { useViewPrefs } from '@/components/workspace/tiling/view-prefs';
import { canonicalWorkspace, navigate, useRoute, type Route } from '@/lib/router';
import { cn } from '@/lib/utils';
import { useKeyboardViewport } from '@/lib/viewport';
import { ActivitySources } from '@/components/dialogs/ActivityDialog';
import { Sidebar, SidebarRail } from './Sidebar';
import { TopBar } from './TopBar';
import { workspaceCount } from './nav';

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
    case 'enroll':
      return <EnrollPage />;
    case 'settings':
      return <SettingsPage />;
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

/** Shared with me, while sharing is on; with it off, the page is not one of Lem's. */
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

/** A resource's own tab (ADR-0014 §4.2), while own tabs are on; with them
 * off, the page is not one of Lem's. */
export function TabRoute({ label }: { label: string }) {
  const { session } = useLem();
  if (session.own_tab !== true) return <NotFound />;
  return <TabOpenPage label={label} notFound={<NotFound />} />;
}

function Layout() {
  const { workspace, session } = useLem();
  // LEM_PANES (ADR-0015): the view is Workspaces at /workspaces, where
  // /workspace redirects; with it off, the other way.
  const panes = session.panes === true;
  const route = useRoute();
  const onRoute = route.name;
  useEffect(() => {
    if (onRoute === 'workspace') canonicalWorkspace(panes);
  }, [onRoute, panes]);
  const [prefs] = useViewPrefs();
  const workspaces = useSyncExternalStore(workspace.subscribe, () =>
    workspaceCount(workspace.snapshot.tabs.length, workspace.snapshot.tiles?.workspaces.length ?? null),
  );
  const onWorkspace = route.name === 'workspace';
  // The tiling's own chrome: no top bar (the list is in the sidebar, the
  // phone has its own bar), or no sidebar at all (Focus).
  const tiling = panes && onWorkspace;
  const focusView = tiling && prefs.focus;
  // The sidebar collapsed to its rail: on every page, one preference;
  // Focus hides either, and leaving it brings back whichever was set.
  const rail = !focusView && !prefs.sidebar;
  // A tab full screen: the sidebar, the header and the notices leave the
  // page (and the tab order), and the workspace covers the viewport.
  const full =
    useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.full !== null) && onWorkspace;
  const kb = useKeyboardViewport();
  // Typing in a terminal on a phone, the keyboard up: the chrome over the
  // workspace steps aside (WorkspaceView, useChromeAway).
  const away = useChromeAway(onWorkspace, full);
  // A page change reads the inventory again, unless it was just read.
  const inventory = useContext(InventoryContext);
  const page = route.name === 'machine' ? `machine:${route.machineId}` : route.name;
  useEffect(() => inventory?.refresh(), [page, inventory]);
  // A terminal's frame is told whether its engine takes touch scroll, by the
  // engine's version as the inventory last read it.
  useEffect(() => {
    if (inventory === null) return;
    workspace.setEngines((id) => inventory.machine(id)?.engine_version);
    return () => workspace.setEngines(null);
  }, [workspace, inventory]);
  // The home indicator's inset at the bottom, but not with Safari's
  // keyboard up on the workspace: it covers the indicator, so the terminal
  // (and its key bar) reaches down to the keyboard.
  const inset = !(onWorkspace && kb !== null);
  // A new page starts at its top.
  const scroller = useRef<HTMLElement>(null);
  useEffect(() => {
    if (scroller.current !== null) scroller.current.scrollTop = 0;
  }, [page]);
  return (
    // On every page the shell is the viewport, never more: fixed to it, so
    // the document has no height of its own and never scrolls (nor, with
    // overscroll-behavior: none on html and body, rubber-bands). The
    // sidebar and the top bar stay; the page scrolls in <main>. No height
    // from a viewport unit: a sidebar of 100dvh over the shell's bottom
    // inset padding made the document taller than the viewport, and Safari
    // on iPadOS 26, its toolbar over the page, can size 100dvh past the
    // part it shows; either way the whole page scrolled.
    // On the workspace the header, the notices and the workspace stack in
    // it, and the workspace takes what is left (min-h-0 down to the frame),
    // so the terminal never runs past the bottom. Safari on iOS: the
    // keyboard covers the page, so the workspace ends above it
    // (lib/viewport.ts). The safe-area insets keep it off the notch and the
    // home indicator (index.html: viewport-fit=cover); not the bottom one
    // while the keyboard is up, which covers the home indicator, so the
    // terminal (and its key bar) reaches down to the keyboard. With the
    // chrome away the top bar's inset is the page's, and on iOS the page
    // starts where the visible part does (Safari may have scrolled it
    // under the keyboard's push), so the pane head stays
    // on screen and the frame ends at the keyboard, as in full screen.
    // The bottom inset is padding inside the sidebar and <main>, never the
    // shell's own: the shell reaches the screen's bottom edge, the
    // sidebar's colour and the page under the home indicator, and what is
    // in them stays clear of it. As the shell's padding it showed on an iPad
    // as a strip of page under the sidebar.
    <div
      className={cn(
        'fixed inset-0 flex overflow-hidden pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]',
        (away || tiling) && 'pt-[env(safe-area-inset-top)]',
      )}
      style={
        onWorkspace && kb !== null
          ? {
              bottom: 'auto',
              height: kb.top + kb.height,
              ...(away ? { paddingTop: `calc(${kb.top}px + env(safe-area-inset-top))` } : {}),
            }
          : undefined
      }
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
        <TopBar route={route} workspaces={workspaces} className={cn((full || away || tiling) && 'hidden')} />
        <main
          ref={scroller}
          className={cn(
            'flex min-h-0 flex-1 flex-col',
            onWorkspace
              ? cn(
                  tiling ? (focusView ? 'p-0' : prefs.style === 'compact' ? 'p-1' : 'p-2') : 'p-2 md:p-3',
                  inset &&
                    'pb-[calc(env(safe-area-inset-bottom)+0.5rem)] md:pb-[calc(env(safe-area-inset-bottom)+0.75rem)]',
                )
              : 'overflow-y-auto overscroll-contain px-4 pt-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] md:px-8 md:pt-8 md:pb-[calc(env(safe-area-inset-bottom)+2rem)]',
          )}
          data-page-scroll={onWorkspace ? undefined : ''}
        >
          <div className={cn('w-full', onWorkspace ? '' : 'mx-auto max-w-6xl', (full || away) && 'hidden')}>
            <MachineNotices />
          </div>
          <div className={cn('mx-auto w-full max-w-6xl', onWorkspace && 'hidden')}>
            <Page route={route} />
          </div>
          <WorkspaceView visible={onWorkspace} typing={away} />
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

/** The signed-in app: providers, then the layout. */
export function AppShell({ lem }: { lem: Lem }) {
  const store = useMemo(() => new InventoryStore(lem.api), [lem.api]);
  const userId = lem.session.user.id;
  const sharingOn = lem.session.sharing === true;
  // Apps only where the frames are cross-site with the dashboard (ADR-0013 §7.1).
  const appsOn = sharingOn && lem.session.app_sharing === true;
  const sharing = useMemo(
    () =>
      new SharingStore(lem.api, {
        storage: localStorageOrNull(),
        key: `lem-shared-seen:${userId}`,
        on: sharingOn,
        apps: appsOn,
      }),
    [lem.api, userId, sharingOn, appsOn],
  );
  const presence = useMemo(() => new PresenceStore(lem.api, userId), [lem.api, userId]);
  const toasts = useMemo(() => new ToastStore(), []);
  useEffect(() => () => presence.close(), [presence]);
  useEffect(() => () => toasts.close(), [toasts]);
  useEffect(() => {
    store.refresh(); // the first read, unless the page's already started it
    return store.refreshOnFocus();
  }, [store]);
  // Whether sharing is on: asked once (sharing-api.md §1).
  useEffect(() => {
    void sharing.refresh('owned');
    return () => sharing.close();
  }, [sharing]);
  return (
    <LemContext.Provider value={lem}>
      <InventoryContext.Provider value={store}>
        <SharingContext.Provider value={sharing}>
          <PresenceContext.Provider value={presence}>
            <ToastContext.Provider value={toasts}>
              <DialogsProvider>
                <ShareResume />
                <SharingSignals />
                <ActivitySources />
                <PresenceAnnouncer />
                <GuestOriginTidy />
                <OwnTabCopySync />
                <Layout />
                <Toasts />
              </DialogsProvider>
            </ToastContext.Provider>
          </PresenceContext.Provider>
        </SharingContext.Provider>
      </InventoryContext.Provider>
    </LemContext.Provider>
  );
}
