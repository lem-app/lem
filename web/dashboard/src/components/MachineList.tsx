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

import { ArrowsClockwiseIcon, PlusIcon } from '@phosphor-icons/react';
import { useLem } from '@/app-context';
import { CommandBox, Eyebrow, MacNote, PageHeader } from '@/components/brand';
import { Collapsible } from '@/components/Collapsible';
import { MachineRows } from '@/components/MachineRows';
import { Empty } from '@/components/pages/Section';
import { Button } from '@/components/ui/button';
import { Alert, Card, Skeleton } from '@/components/ui/card';
import { useInventory } from '@/lib/inventory';
import { navigate } from '@/lib/router';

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

/** No machine yet: how to add one, with the command to run. */
export function AddFirstMachine() {
  const { cfg } = useLem();
  return (
    <Card className="overflow-hidden">
      <div className="grid gap-8 p-6 md:grid-cols-[1fr_1.15fr] md:p-10">
        <div className="flex flex-col gap-3">
          <Eyebrow>Get started</Eyebrow>
          <h2 className="text-2xl font-semibold tracking-tight">Add your first machine</h2>
          <p className="text-sm leading-relaxed text-secondary-foreground">
            Lem reaches your machines through Lem Engine, a small program that runs on each one. Install it on
            a Linux machine or a Mac, approve it here, and its terminals and apps open in this browser.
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
                  <p className="text-sm font-medium">On the machine, install Lem Engine</p>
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

/** The machines, loading, or why they cannot be read; the first-machine
 * card when there is none. The removed ones are folded under "Removed".
 * Shared by Home and Machines. */
export function MachinesSection() {
  const inv = useInventory();
  const { machines } = inv;
  if (machines.state === 'loading')
    return (
      <div className="flex flex-col gap-2" role="status" aria-label="Loading machines">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-14 rounded-xl" />
        ))}
      </div>
    );
  if (machines.state === 'error')
    return (
      <Alert variant="destructive">
        <p>{machines.message}</p>
        <Button size="xs" variant="destructive-outline" className="mt-2" onClick={() => void inv.reload()}>
          Try again
        </Button>
      </Alert>
    );
  if (machines.value.length === 0) return <AddFirstMachine />;
  const live = machines.value.filter((m) => m.status !== 'revoked');
  const removed = machines.value.filter((m) => m.status === 'revoked');
  return (
    <div className="flex flex-col gap-3">
      {live.length > 0 ? <MachineRows machines={live} /> : <Empty>All your machines were removed.</Empty>}
      <Collapsible fold="removed" label="Removed" count={removed.length}>
        <MachineRows machines={removed} label="Removed machines" />
      </Collapsible>
    </div>
  );
}

/** The Machines page (/machines). */
export function MachineList() {
  const inv = useInventory();
  const empty = inv.machines.state === 'ok' && inv.machines.value.length === 0;
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Machines"
        description="Open a machine to use its terminals and apps."
        actions={
          <>
            <Button
              variant="outline"
              size="icon"
              onClick={() => void inv.reload()}
              aria-label="Refresh"
              title="Refresh"
            >
              <ArrowsClockwiseIcon aria-hidden="true" />
            </Button>
            {!empty && (
              <Button onClick={() => navigate('/enroll')}>
                <PlusIcon aria-hidden="true" />
                Add machine
              </Button>
            )}
          </>
        }
      />
      <MachinesSection />
    </div>
  );
}
