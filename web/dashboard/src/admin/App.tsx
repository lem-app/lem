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

// The admin dashboard (ADR-0012 §4, docs/design/admin.md): a separate
// bundle at /admin/, reached only through an SSH tunnel to the control
// plane's loopback listener. Read-only: every request is a GET, and each
// carries the access token; without one, the token prompt shows in place
// of the page asked for.

import { useEffect } from 'react';
import { AdminShell } from './components/Shell';
import { NotFoundCard } from './components/states';
import { TokenPrompt } from './components/TokenPrompt';
import { useResource } from './lib/resource';
import { tokens, useTokenState, type TokenStore } from './lib/token';
import { AuditPage } from './pages/Audit';
import { EnrollmentsPage } from './pages/Enrollments';
import { MachinePage } from './pages/Machine';
import { MachinesPage } from './pages/Machines';
import { OverviewPage } from './pages/Overview';
import { RelayPage } from './pages/Relay';
import { ReportsPage } from './pages/Reports';
import { SignupsPage } from './pages/Signups';
import { SystemPage } from './pages/System';
import { UserPage } from './pages/User';
import { UsersPage } from './pages/Users';
import { BASE, title, useRoute, type Route } from './router';

function Page({ route }: { route: Route }) {
  switch (route.name) {
    case 'overview':
      return <OverviewPage />;
    case 'users':
      return <UsersPage />;
    case 'user':
      // Keyed by id: another user's page starts empty, never with this one's data.
      return <UserPage key={route.id} id={route.id} />;
    case 'machines':
      return <MachinesPage />;
    case 'machine':
      return <MachinePage key={route.id} id={route.id} />;
    case 'enrollments':
      return <EnrollmentsPage />;
    case 'signups':
      return <SignupsPage />;
    case 'reports':
      return <ReportsPage />;
    case 'relay':
      return <RelayPage />;
    case 'audit':
      return <AuditPage />;
    case 'system':
      return <SystemPage />;
    case 'not-found':
      return (
        <NotFoundCard text="There is no such admin page." back={`${BASE}/`} backLabel="Go to the overview" />
      );
  }
}

function Signed({ route, store }: { route: Route; store: TokenStore }) {
  // The origin and version for the shell: cheap, and not audited.
  const service = useResource('service', (api, s) => api.service(s));
  return (
    <AdminShell route={route} service={service.data?.service ?? null} onForget={() => store.clear()}>
      <Page route={route} />
    </AdminShell>
  );
}

export function App({ store = tokens }: { store?: TokenStore }) {
  const route = useRoute();
  const { token, expired } = useTokenState(store);
  const prompt = token === null;
  useEffect(() => {
    document.title = prompt ? 'Access token · Lem admin' : title(route);
  }, [route, prompt]);
  if (prompt) return <TokenPrompt store={store} expired={expired} />;
  return <Signed route={route} store={store} />;
}
