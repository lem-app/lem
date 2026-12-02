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
 * The signed-in dashboard (docs/design/dashboard-workbench.md §2): the
 * shared inventory and the dialog controller, the sidebar, the top bar, the
 * machine notices and the page of the route. The workbench stays mounted on
 * every page (hidden off it), so its frames never reload.
 */

import { ArrowLeft } from 'lucide-react';
import { useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import { LemContext, useLem, type Lem } from '@/app-context';
import { Eyebrow } from '@/components/brand';
import { DialogsProvider } from '@/components/dialogs/DialogHost';
import { EnrollPage } from '@/components/EnrollPage';
import { MachineList } from '@/components/MachineList';
import { MachineNotices } from '@/components/MachineNotices';
import { MachineView } from '@/components/MachineView';
import { AppsPage } from '@/components/pages/AppsPage';
import { HomePage } from '@/components/pages/HomePage';
import { TerminalsPage } from '@/components/pages/TerminalsPage';
import { SessionsPage } from '@/components/SessionsPage';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { WorkspaceView } from '@/components/WorkspaceView';
import { InventoryContext, InventoryStore } from '@/lib/inventory';
import { navigate, useRoute, type Route } from '@/lib/router';
import { cn } from '@/lib/utils';
import { useKeyboardViewport } from '@/lib/viewport';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';

function NotFound() {
  return (
    <Card className="mx-auto max-w-md">
      <CardHeader className="items-center p-8 pb-2 text-center">
        <Eyebrow>404</Eyebrow>
        <CardTitle className="text-xl">Nothing here</CardTitle>
        <CardDescription>This address is not a page of Lem.</CardDescription>
      </CardHeader>
      <CardContent className="flex justify-center p-8 pt-4">
        <Button variant="outline" onClick={() => navigate('/')}>
          <ArrowLeft aria-hidden="true" />
          Back to home
        </Button>
      </CardContent>
    </Card>
  );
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
      return <SessionsPage />;
    case 'not-found':
      return <NotFound />;
    case 'workbench':
      return null;
  }
}

function Layout() {
  const { workspace, session } = useLem();
  const route = useRoute();
  const open = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs.length);
  const onWorkbench = route.name === 'workbench';
  // A tab full screen: the sidebar, the header and the notices leave the
  // page (and the tab order), and the workbench covers the viewport.
  const full =
    useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.full !== null) && onWorkbench;
  const kb = useKeyboardViewport();
  // A page change reads the inventory again, unless it was just read.
  const inventory = useContext(InventoryContext);
  const page = route.name === 'machine' ? `machine:${route.machineId}` : route.name;
  useEffect(() => inventory?.refresh(), [page, inventory]);
  return (
    // On the workbench the page is exactly the viewport: the header, the
    // notices and the workbench stack in it, and the workbench takes what
    // is left (min-h-0 down to the frame), so the terminal never runs past
    // the bottom and the page never scrolls. Safari on iOS: the keyboard
    // covers the page, so the workbench ends above it (lib/viewport.ts).
    // The safe-area insets keep it off the notch and the home indicator
    // (index.html: viewport-fit=cover).
    <div
      className={cn(
        'flex pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]',
        onWorkbench ? 'h-dvh' : 'min-h-dvh',
      )}
      style={onWorkbench && kb !== null ? { height: kb.top + kb.height } : undefined}
    >
      <Sidebar
        route={route}
        open={open}
        className={cn(
          'max-md:hidden',
          onWorkbench ? 'min-h-0' : 'sticky top-0 h-dvh self-start',
          full && 'hidden',
        )}
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <TopBar route={route} open={open} className={cn(full && 'hidden')} />
        <main
          className={cn(
            'flex flex-1 flex-col',
            onWorkbench ? 'min-h-0 p-2 md:p-3' : 'px-4 py-6 md:px-8 md:py-8',
          )}
        >
          <div className={cn('w-full', onWorkbench ? '' : 'mx-auto max-w-6xl', full && 'hidden')}>
            <MachineNotices notices={session.notices ?? []} more={session.notices_more === true} />
          </div>
          <div className={cn('mx-auto w-full max-w-6xl', onWorkbench && 'hidden')}>
            <Page route={route} />
          </div>
          <WorkspaceView visible={onWorkbench} />
        </main>
      </div>
    </div>
  );
}

/** The signed-in app: providers, then the layout. */
export function AppShell({ lem }: { lem: Lem }) {
  const store = useMemo(() => new InventoryStore(lem.api), [lem.api]);
  useEffect(() => {
    store.refresh(); // the first read, unless the page's already started it
    return store.refreshOnFocus();
  }, [store]);
  return (
    <LemContext.Provider value={lem}>
      <InventoryContext.Provider value={store}>
        <DialogsProvider>
          <Layout />
        </DialogsProvider>
      </InventoryContext.Provider>
    </LemContext.Provider>
  );
}
