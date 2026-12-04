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
 * Security activity (spec §3; ADR-0007 §3.4): the newest machine changes and
 * sign-ins, read afresh each time it opens (GET /v1/sessions), what to do
 * about a change the user did not make, and the way to Settings & security,
 * which has the whole of both lists and Sign out everywhere. Opening it
 * dismisses nothing: the banner's Dismiss does that.
 */

import { ArrowRightIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { useLem, useLoad } from '@/app-context';
import { MachineChangeList, NOT_YOU, SessionList } from '@/components/SecurityLists';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { navigate } from '@/lib/router';
import type { DialogProps } from './controller';

/** Rows of each list shown here; Settings & security has the rest. */
export const ACTIVITY_ROWS = 5;

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </div>
  );
}

export function ActivityDialog({ close }: DialogProps<'activity'>) {
  const { api } = useLem();
  const [list] = useLoad(() => api.sessions(), 'activity');
  const sessions =
    list.state === 'ok'
      ? [...list.value.sessions].sort((a, b) => b.signed_in_at - a.signed_in_at).slice(0, ACTIVITY_ROWS)
      : [];
  const changes = list.state === 'ok' ? (list.value.machine_changes ?? []).slice(0, ACTIVITY_ROWS) : [];

  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>Security activity</DialogTitle>
        <DialogDescription>Recent machine changes and sign-ins on your account.</DialogDescription>
      </DialogHeader>
      <DialogBody className="gap-5">
        {list.state === 'loading' && (
          <div className="flex flex-col gap-2" role="status" aria-label="Loading security activity">
            <Skeleton className="h-12 rounded-lg" />
            <Skeleton className="h-12 rounded-lg" />
            <Skeleton className="h-12 rounded-lg" />
          </div>
        )}
        {list.state === 'error' && <Alert variant="destructive">{list.message}</Alert>}
        {list.state === 'ok' && (
          <>
            <Part title="Machine changes">
              {changes.length === 0 ? (
                <p className="text-sm text-muted-foreground">None in the last 90 days.</p>
              ) : (
                <div className="overflow-hidden rounded-lg border border-border">
                  <MachineChangeList changes={changes} label="Recent machine changes" compact />
                </div>
              )}
            </Part>
            <Part title="Sign-ins">
              <div className="overflow-hidden rounded-lg border border-border">
                <SessionList sessions={sessions} label="Recent sign-ins" compact />
              </div>
            </Part>
            <p className="text-xs text-muted-foreground">{NOT_YOU}</p>
          </>
        )}
      </DialogBody>
      <DialogFooter className="sm:justify-between">
        <Button asChild variant="ghost">
          <a
            href="/settings"
            onClick={(e) => {
              e.preventDefault();
              close();
              navigate('/settings');
            }}
          >
            Open Settings &amp; security
            <ArrowRightIcon aria-hidden="true" />
          </a>
        </Button>
        <Button data-autofocus onClick={close}>
          Done
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
