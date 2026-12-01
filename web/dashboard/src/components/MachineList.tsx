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

import { ChevronRight, Plus, RefreshCw, Server, ServerOff } from 'lucide-react';
import type { MachineSummary } from '@/api/types';
import { useLem, useLoad } from '@/app-context';
import { CommandBox, Dot, Eyebrow, MacNote, PageHeader } from '@/components/brand';
import { RelayUsage } from '@/components/RelayUsage';
import { Button } from '@/components/ui/button';
import { Alert, Badge, Card, Skeleton } from '@/components/ui/card';
import { navigate } from '@/lib/router';
import { cn, since } from '@/lib/utils';

/** Online, or offline and when it was last seen. The words are lower case in
 * the text ("online"), capitalised by style. */
export function MachineStatus({ m, className }: { m: MachineSummary; className?: string }) {
  if (m.status === 'revoked')
    return (
      <span className={cn('flex items-center gap-1.5 text-xs text-muted-foreground', className)}>
        <Badge variant="destructive">Removed</Badge>
        {m.last_seen !== undefined && <span>last seen {since(m.last_seen)}</span>}
      </span>
    );
  return (
    <span className={cn('flex items-center gap-1.5 text-xs text-muted-foreground', className)}>
      <Dot tone={m.online ? 'green' : 'grey'} />
      <span className={cn('capitalize', m.online && 'font-medium text-green-800')}>
        {m.online ? 'online' : 'offline'}
      </span>
      {!m.online && (
        <span>· {m.last_seen !== undefined ? `last seen ${since(m.last_seen)}` : 'never seen'}</span>
      )}
    </span>
  );
}

function Step({ n }: { n: number }) {
  return (
    <span
      aria-hidden="true"
      className="grid size-6 shrink-0 place-items-center rounded-full bg-brand font-mono text-xs font-semibold text-foreground"
    >
      {n}
    </span>
  );
}

/** The empty list: how to add a machine, with the command to run. */
function AddFirstMachine() {
  const { cfg } = useLem();
  return (
    <Card className="overflow-hidden">
      <div className="grid gap-8 p-6 md:grid-cols-[1fr_1.15fr] md:p-10">
        <div className="flex flex-col gap-3">
          <Eyebrow>Get started</Eyebrow>
          <h2 className="text-2xl font-semibold tracking-tight">Add your first machine</h2>
          <p className="text-sm leading-relaxed text-secondary-foreground">
            Lem reaches your machines through a small agent that runs on each one. Install it on a Linux
            machine or a Mac, approve it here, and its terminals and apps open in this browser.
          </p>
        </div>
        <div className="flex flex-col gap-5">
          <ol className="flex flex-col gap-5">
            <li className="flex gap-3">
              <Step n={1} />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                {cfg.installCommand !== null ? (
                  <>
                    <p className="text-sm font-medium">On the machine, run this in a terminal</p>
                    <CommandBox command={cfg.installCommand} />
                    <MacNote />
                  </>
                ) : (
                  <p className="text-sm font-medium">On the machine, install the Lem agent</p>
                )}
              </div>
            </li>
            <li className="flex gap-3">
              <Step n={2} />
              <p className="text-sm">
                <span className="font-medium">It shows a code and a link to this site.</span>{' '}
                <span className="text-secondary-foreground">
                  Open the link, or choose I have a code below.
                </span>
              </p>
            </li>
            <li className="flex gap-3">
              <Step n={3} />
              <p className="text-sm">
                <span className="font-medium">Type the code, check the details and approve,</span>{' '}
                <span className="text-secondary-foreground">
                  then type yes in the machine&apos;s terminal.
                </span>
              </p>
            </li>
          </ol>
          <Button className="ml-9 self-start" onClick={() => navigate('/enroll')}>
            I have a code
          </Button>
        </div>
      </div>
    </Card>
  );
}

export function MachineList() {
  const { api } = useLem();
  const [list, reload] = useLoad(() => api.machines(), 'machines');
  const empty = list.state === 'ok' && list.value.machines.length === 0;
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Machines"
        description="Open a machine to use its terminals and apps."
        actions={
          <>
            <Button variant="outline" size="icon" onClick={reload} aria-label="Refresh" title="Refresh">
              <RefreshCw aria-hidden="true" />
            </Button>
            {!empty && (
              <Button onClick={() => navigate('/enroll')}>
                <Plus aria-hidden="true" />
                Add machine
              </Button>
            )}
          </>
        }
      />
      {list.state === 'loading' && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" role="status" aria-label="Loading machines">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-[74px] rounded-xl" />
          ))}
        </div>
      )}
      {list.state === 'error' && (
        <Alert variant="destructive">
          <p>{list.message}</p>
          <Button size="xs" variant="destructive-outline" className="mt-2" onClick={reload}>
            Try again
          </Button>
        </Alert>
      )}
      <RelayUsage />
      {empty && <AddFirstMachine />}
      {list.state === 'ok' && list.value.machines.length > 0 && (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label="Machines">
          {list.value.machines.map((m) => {
            const href = `/machines/${encodeURIComponent(m.machine_id)}`;
            const revoked = m.status === 'revoked';
            return (
              <li key={m.machine_id}>
                <a
                  href={href}
                  className={cn(
                    'group flex items-center gap-3.5 rounded-xl border border-border bg-surface p-4 shadow-[0_1px_2px_rgba(12,12,12,0.04)] transition-all',
                    'hover:border-input hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    revoked && 'bg-subtle shadow-none',
                  )}
                  onClick={(e) => {
                    e.preventDefault();
                    navigate(href);
                  }}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'grid size-10 shrink-0 place-items-center rounded-lg border',
                      m.online && !revoked
                        ? 'border-foreground bg-foreground text-background'
                        : 'border-border bg-subtle text-muted-foreground',
                    )}
                  >
                    {revoked ? <ServerOff className="size-[18px]" /> : <Server className="size-[18px]" />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className={cn('truncate font-medium', revoked && 'text-muted-foreground')}>
                      {m.alias}
                    </span>
                    <MachineStatus m={m} />
                  </span>
                  <ChevronRight
                    className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                    aria-hidden="true"
                  />
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
