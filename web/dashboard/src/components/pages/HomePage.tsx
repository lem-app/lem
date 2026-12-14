// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/** Home (/): what to pick up (terminals on online machines only), the apps,
 * the machines. */

import { PlusIcon } from '@phosphor-icons/react';
import type { TerminalItem } from '@/api/types';
import { PageHeader } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { AddFirstMachine, MachinesSection } from '@/components/MachineList';
import { Button } from '@/components/ui/button';
import { useInventory, type InventoryEntry } from '@/lib/inventory';
import { machineUp, stopped } from '@/lib/resource-status';
import { navigate } from '@/lib/router';
import { AcceptedNotice } from '@/components/sharing/OwnerSharing';
import { ResourceList } from './ResourceList';
import { Section, SeeAll } from './Section';
import { Unreadable } from './Unreadable';

/** How many cards Continue working and Your apps show. */
export const HOME_CARDS = 3;

/** Those not stopped first, then most recently attached first (never
 * attached last), then the most recently changed. */
export function recentTerminals(
  terminals: readonly InventoryEntry<TerminalItem>[],
  n = HOME_CARDS,
): InventoryEntry<TerminalItem>[] {
  return [...terminals]
    .sort(
      (a, b) =>
        Number(stopped(a.item)) - Number(stopped(b.item)) ||
        (b.item.last_attached_at ?? -1) - (a.item.last_attached_at ?? -1) ||
        b.item.updated_at - a.item.updated_at,
    )
    .slice(0, n);
}

export function HomePage() {
  const inv = useInventory();
  const dialogs = useDialogs();
  const none = inv.machines.state === 'ok' && inv.machines.value.length === 0;
  const failed = inv.machines.state === 'error';
  const machinesSection = (
    <Section
      title="Your machines"
      action={
        !failed && (
          <Button size="sm" variant="outline" onClick={() => navigate('/enroll')}>
            <PlusIcon aria-hidden="true" />
            Add machine
          </Button>
        )
      }
    >
      <MachinesSection />
    </Section>
  );
  return (
    <div className="flex flex-col gap-8">
      <PageHeader title="Your environment" description="Open your apps or pick up where you left off." />
      <AcceptedNotice />
      {none ? (
        <AddFirstMachine />
      ) : failed ? (
        machinesSection
      ) : (
        <>
          <Unreadable />
          <Section title="Continue working" action={<SeeAll to="/workspace">Open workspace</SeeAll>}>
            <ResourceList
              label="Terminals"
              entries={recentTerminals(inv.terminals.filter((e) => machineUp(e.machine)))}
              loading={inv.loading}
              empty={
                inv.terminals.length > 0 ? 'No terminals on a machine that is online.' : 'No terminals yet.'
              }
              emptyAction={
                <Button size="sm" variant="outline" onClick={() => dialogs.open({ kind: 'terminal' })}>
                  <PlusIcon aria-hidden="true" />
                  New terminal
                </Button>
              }
            />
          </Section>
          <Section title="Your apps" action={<SeeAll to="/apps">View all</SeeAll>}>
            <ResourceList
              label="Apps"
              entries={inv.apps.slice(0, HOME_CARDS)}
              loading={inv.loading}
              empty="No apps connected yet."
              emptyAction={
                <Button size="sm" variant="outline" onClick={() => dialogs.open({ kind: 'app' })}>
                  <PlusIcon aria-hidden="true" />
                  Connect app
                </Button>
              }
            />
          </Section>
          {machinesSection}
        </>
      )}
    </div>
  );
}
