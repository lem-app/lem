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
 * all of it, this tab included. Below it, every machine added or re-keyed in
 * the last 90 days: the machine banner's history, which dismissing the
 * banner does not shorten.
 */

import { LoaderCircle, LogOut, Monitor, ShieldCheck, Smartphone } from 'lucide-react';
import { useState } from 'react';
import { useLem, useLoad } from '@/app-context';
import { PageHeader } from '@/components/brand';
import { MachineChanges } from '@/components/MachineNotices';
import { Button } from '@/components/ui/button';
import { Alert, Badge, Card, CardHeader, Skeleton } from '@/components/ui/card';
import { cn, since } from '@/lib/utils';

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
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <PageHeader
        title="Sign-ins"
        description="Every browser signed in to your Lem account."
        actions={
          !asking && (
            <Button variant="destructive-outline" onClick={() => setAsking(true)}>
              <LogOut aria-hidden="true" />
              Sign out everywhere
            </Button>
          )
        }
      />
      {asking && (
        <Alert variant="destructive" icon={LogOut} role="alertdialog" aria-label="Sign out everywhere">
          <p className="font-medium">Sign out of Lem in every browser, this one included?</p>
          <p className="mt-1">
            Open terminals and apps close everywhere. Anyone using this account elsewhere must sign in again.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="destructive" disabled={busy} onClick={everywhere}>
              {busy && <LoaderCircle className="animate-spin" aria-hidden="true" />}
              {busy ? 'Signing out…' : 'Sign out of every session'}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </div>
        </Alert>
      )}
      {error !== null && <Alert variant="destructive">{error}</Alert>}
      {list.state === 'loading' && (
        <div className="flex flex-col gap-2" role="status" aria-label="Loading sign-ins">
          <Skeleton className="h-16 rounded-xl" />
          <Skeleton className="h-16 rounded-xl" />
        </div>
      )}
      {list.state === 'error' && <Alert variant="destructive">{list.message}</Alert>}
      {list.state === 'ok' && (
        <Card>
          <CardHeader className="flex-row items-center justify-between gap-3 border-b border-border pb-4">
            <p className="flex items-center gap-2 text-sm text-secondary-foreground">
              <ShieldCheck className="size-4 text-muted-foreground" aria-hidden="true" />
              <span>Signed in with {list.value.provider}.</span>
            </p>
            <Badge variant="muted">{list.value.sessions.length} active</Badge>
          </CardHeader>
          <ul className="divide-y divide-border" aria-label="Sessions">
            {list.value.sessions.map((s) => {
              const Icon = /iOS|Android|iPhone|iPad/i.test(s.agent ?? '') ? Smartphone : Monitor;
              return (
                <li key={s.session_id} className="flex items-center gap-3.5 px-5 py-3.5 text-sm">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'grid size-9 shrink-0 place-items-center rounded-lg border',
                      s.current
                        ? 'border-foreground bg-foreground text-background'
                        : 'border-border bg-subtle text-muted-foreground',
                    )}
                  >
                    <Icon className="size-4" />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="font-medium">
                      {s.agent ?? 'Unknown browser'}, from {s.network ?? 'an unknown network'}
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      Signed in {since(s.signed_in_at)} ·{' '}
                      <code className="font-mono text-[11px]">{s.session_id}</code>
                    </span>
                  </div>
                  {s.current && <Badge variant="success">This session</Badge>}
                </li>
              );
            })}
          </ul>
        </Card>
      )}
      {list.state === 'ok' && (
        <MachineChanges
          changes={list.value.machine_changes ?? []}
          more={list.value.machine_changes_more === true}
        />
      )}
    </div>
  );
}
