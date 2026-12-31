// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { PlusIcon } from '@phosphor-icons/react';
import { PageHeader } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import type { TerminalItem } from '@/api/types';
import { useDialogs } from '@/components/dialogs/controller';
import { UnlockHere } from '@/components/lock/Reminder';
import { SplitNotice } from '@/components/lock/SplitNotice';
import { AddFirstMachine, MachinesSection } from '@/components/MachineList';
import { HomeSessions } from '@/components/SessionList';
import { useInventory, type InventoryEntry } from '@/lib/inventory';
import { machineUp, stopped } from '@/lib/resource-status';
import { useSessions } from '@/runtime/sessions';
import { ResourceList } from './ResourceList';
import { Section, SeeAll } from './Section';
import { Unreadable } from './Unreadable';

export const HOME_CARDS = 3;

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
  const sessions = useSessions()?.sessions ?? [];
  const up = inv.terminals.filter((e) => machineUp(e.machine));
  // One shown as a session above is not shown again as its terminal.
  const others = up.filter(
    ({ machine, item }) =>
      !sessions.some(
        (s) =>
          s.machine.machine_id === machine.machine_id && s.terminals.some((t) => t.ref.id === item.ref.id),
      ),
  );
  const allAbove = up.length > 0 && others.length === 0;
  const none = inv.machines.state === 'ok' && inv.machines.value.length === 0;
  const failed = inv.machines.state === 'error';
  const machinesSection = (
    <Section
      title="Your machines"
      action={
        !failed && (
          <Button size="sm" variant="outline" onClick={() => dialogs.open({ kind: 'add-machine' })}>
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
      <UnlockHere className="self-center" />
      <SplitNotice />
      <PageHeader title="Your environment" description="Open your apps or pick up where you left off." />
      {none ? (
        <AddFirstMachine />
      ) : failed ? (
        machinesSection
      ) : (
        <>
          <Unreadable />
          <HomeSessions />
          {!allAbove && (
            <Section title="Continue working" action={<SeeAll to="/workspace">Open workspace</SeeAll>}>
              <ResourceList
                label="Terminals"
                entries={recentTerminals(others)}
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
          )}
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
