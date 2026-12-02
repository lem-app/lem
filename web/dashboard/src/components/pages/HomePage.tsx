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

/** Home (/): what to pick up, the apps, the machines (spec §2 "Home"). */

import { ArrowRight, Plus } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { PageHeader } from '@/components/brand';
import { AddFirstMachine, MachinesSection } from '@/components/MachineList';
import { Button } from '@/components/ui/button';
import { useInventory } from '@/lib/inventory';
import { navigate } from '@/lib/router';
import { ResourceList } from './ResourceList';
import { Unreadable } from './Unreadable';

/** A titled part of a page, with an action at the right. */
export function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="flex flex-col gap-3" aria-labelledby={id}>
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h2 id={id} className="text-base font-semibold tracking-tight">
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function SeeAll({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Button size="sm" variant="ghost" onClick={() => navigate(to)}>
      {children}
      <ArrowRight aria-hidden="true" />
    </Button>
  );
}

export function HomePage() {
  const inv = useInventory();
  const none = inv.machines.state === 'ok' && inv.machines.value.length === 0;
  // Most recently attached first; then the newest.
  const recent = [...inv.terminals]
    .sort(
      (a, b) =>
        (b.item.last_attached_at ?? 0) - (a.item.last_attached_at ?? 0) ||
        b.item.created_at - a.item.created_at,
    )
    .slice(0, 3);
  return (
    <div className="flex flex-col gap-8">
      <PageHeader title="Your environment" description="Open your apps or pick up where you left off." />
      {none ? (
        <AddFirstMachine />
      ) : (
        <>
          <Unreadable />
          <Section title="Continue working" action={<SeeAll to="/workbench">Open workbench</SeeAll>}>
            <ResourceList label="Terminals" entries={recent} empty="No terminals yet." />
          </Section>
          <Section title="Your apps" action={<SeeAll to="/apps">View all</SeeAll>}>
            <ResourceList label="Apps" entries={inv.apps.slice(0, 3)} empty="No apps connected yet." />
          </Section>
          <Section
            title="Your machines"
            action={
              <Button size="sm" variant="outline" onClick={() => navigate('/enroll')}>
                <Plus aria-hidden="true" />
                Add machine
              </Button>
            }
          >
            <MachinesSection />
          </Section>
        </>
      )}
    </div>
  );
}
