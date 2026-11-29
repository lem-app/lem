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
 * Recent sign-ins and "Sign out everywhere" (ADR-0007 §3.4): every live
 * session of this account, by its public ID, with when, from which network
 * and in what it signed in, "this session" marked. There is no per-session
 * sign-out: the list shows what is there, and signing out everywhere ends
 * all of it, this tab included.
 */

import { useState } from 'react';
import { useLem, useLoad } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert, Badge, Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { since } from '@/lib/utils';

export function SessionsPage() {
  const { api, signOutEverywhere } = useLem();
  const [list] = useLoad(() => api.sessions(), 'sessions');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const everywhere = () => {
    setBusy(true);
    setError(null);
    signOutEverywhere().catch((e: unknown) => {
      setBusy(false);
      setError(e instanceof Error ? e.message : 'Failed.');
    });
  };

  return (
    <Card className="max-w-2xl">
      <CardHeader className="flex-row items-center justify-between">
        <CardTitle>Recent sign-ins</CardTitle>
        {!asking && (
          <Button size="sm" variant="outline" onClick={() => setAsking(true)}>
            Sign out everywhere
          </Button>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {asking && (
          <Alert variant="destructive" role="alertdialog" aria-label="Sign out everywhere">
            <p>
              Sign out of Lem in every browser, this one included? Open terminals and apps close everywhere.
              Anyone using this account elsewhere must sign in again.
            </p>
            <div className="mt-2 flex gap-2">
              <Button size="sm" disabled={busy} onClick={everywhere}>
                {busy ? 'Signing out…' : 'Sign out of every session'}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setAsking(false)}>
                Cancel
              </Button>
            </div>
          </Alert>
        )}
        {error !== null && <Alert variant="destructive">{error}</Alert>}
        {list.state === 'loading' && <p className="text-sm text-neutral-600">Loading…</p>}
        {list.state === 'error' && <Alert variant="destructive">{list.message}</Alert>}
        {list.state === 'ok' && (
          <>
            <p className="text-sm text-neutral-600">Signed in with {list.value.provider}.</p>
            <ul className="divide-y divide-neutral-200" aria-label="Sessions">
              {list.value.sessions.map((s) => (
                <li key={s.session_id} className="flex items-center justify-between gap-4 py-2 text-sm">
                  <div className="flex min-w-0 flex-col">
                    <span>
                      {s.agent ?? 'Unknown browser'}, from {s.network ?? 'an unknown network'}
                    </span>
                    <span className="text-xs text-neutral-600">
                      Signed in {since(s.signed_in_at)} · <code>{s.session_id}</code>
                    </span>
                  </div>
                  {s.current && <Badge variant="success">This session</Badge>}
                </li>
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}
