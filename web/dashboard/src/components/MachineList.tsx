// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ArrowsClockwiseIcon, PlusIcon } from '@phosphor-icons/react';
import { useEffect } from 'react';
import { Eyebrow, PageHeader } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { Alert, Card, Skeleton } from '@lem/design-system/react/card';
import { Collapsible } from '@/components/Collapsible';
import { MachineRows } from '@/components/MachineRows';
import { Empty } from '@/components/pages/Section';
import { useInventory } from '@/lib/inventory';
import { useDialogs } from '@/components/dialogs/controller';
import { REVIEW_MACHINES_RESUME } from '@/components/dialogs/ReviewMachinesDialog';
import { countMachines, unseen, UNSEEN_DAYS } from '@/lib/unseen';

function Step({ n, children }: { n: number; children: string }) {
  return (
    <li className="flex items-center gap-3 text-sm">
      <span
        aria-hidden="true"
        className="grid size-6 shrink-0 place-items-center rounded-full bg-brand font-mono text-xs font-semibold text-foreground"
      >
        {n}
      </span>
      {children}
    </li>
  );
}

export function AddMachineButton({ size }: { size?: 'sm' | 'default' | 'lg' }) {
  const dialogs = useDialogs();
  return (
    <Button size={size} onClick={() => dialogs.open({ kind: 'add-machine' })}>
      <PlusIcon aria-hidden="true" />
      Add machine
    </Button>
  );
}

export function AddFirstMachine() {
  return (
    <Card className="overflow-hidden">
      <div className="grid gap-8 p-6 md:grid-cols-[1fr_1fr] md:p-10">
        <div className="flex flex-col gap-3">
          <Eyebrow>Get started</Eyebrow>
          <h2 className="text-2xl font-semibold tracking-tight">Add your first machine</h2>
          <p className="text-sm leading-relaxed text-secondary-foreground">
            Lem reaches your machines through Lem Engine, a small program that runs on each one, on Linux or a
            Mac. Its terminals and apps then open in this browser.
          </p>
        </div>
        <div className="flex flex-col justify-center gap-5">
          <ol className="flex flex-col gap-3">
            <Step n={1}>Copy one line</Step>
            <Step n={2}>Run it in a terminal on the machine</Step>
            <Step n={3}>The machine shows up here</Step>
          </ol>
          <div className="md:ml-9">
            <AddMachineButton size="lg" />
          </div>
        </div>
      </div>
    </Card>
  );
}

export function MachinesSection() {
  const inv = useInventory();
  const dialogs = useDialogs();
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
  const online = live.filter((m) => m.online);
  const offline = live.filter((m) => !m.online);
  const old = unseen(live).length;
  const removed = machines.value.filter((m) => m.status === 'revoked');
  return (
    <div className="flex flex-col gap-3">
      {live.length === 0 && <Empty>All your machines were removed.</Empty>}
      {online.length > 0 && <MachineRows machines={online} />}
      {offline.length > 0 && (
        <>
          <h3 className="text-sm font-semibold not-first:mt-3">Offline</h3>
          {old > 0 && (
            <div className="flex min-h-8 items-center justify-between gap-3 text-sm text-secondary-foreground">
              <p>
                {countMachines(old)} not seen for {UNSEEN_DAYS} days
              </p>
              <Button size="sm" variant="outline" onClick={() => dialogs.open({ kind: 'review-machines' })}>
                Review
              </Button>
            </div>
          )}
          <MachineRows machines={offline} label="Offline machines" />
        </>
      )}
      <Collapsible fold="removed" label="Removed" count={removed.length}>
        <MachineRows machines={removed} label="Removed machines" />
      </Collapsible>
    </div>
  );
}

export function MachineList() {
  const inv = useInventory();
  const { open } = useDialogs();
  useEffect(() => {
    if (location.search !== `?${REVIEW_MACHINES_RESUME}`) return;
    history.replaceState(history.state, '', location.pathname);
    open({ kind: 'review-machines' });
  }, [open]);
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
            {!empty && <AddMachineButton />}
          </>
        }
      />
      <MachinesSection />
    </div>
  );
}
