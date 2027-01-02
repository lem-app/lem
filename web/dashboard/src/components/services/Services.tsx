// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { PlugsIcon, PlusIcon } from '@phosphor-icons/react';
import { Button } from '@lem/design-system/react/button';
import { Card } from '@lem/design-system/react/card';
import type { MachineSummary, ResourceListResponse } from '@/api/types';
import { useDialogs } from '@/components/dialogs/controller';
import { Empty, Section } from '@/components/pages/Section';
import { loopback } from '@/components/ResourceCard';
import { Text } from '@/components/sharing/bits';
import { isNoneInNetwork } from '@/lib/access';
import {
  grantRows,
  hasServices,
  isNetwork,
  isUntold,
  REACHES_NONE,
  soonest,
  whoText,
} from '@/lib/access-view';
import { useInventory } from '@/lib/inventory';
import { machineUp } from '@/lib/resource-status';
import { useKnown } from './use-access';

export function Services({ machine, list }: { machine: MachineSummary; list: ResourceListResponse }) {
  const dialogs = useDialogs();
  const known = useKnown();
  const { active } = useInventory();
  const at = machine.machine_id;
  const services = list.services ?? [];
  if (!hasServices(list) || (active.length < 2 && services.length === 0)) return null;
  const canChange = machineUp(machine) && list.access_rev !== undefined;
  const now = Date.now();
  return (
    <Section
      title="Services"
      count={services.length}
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={!canChange}
          onClick={() => dialogs.open({ kind: 'add-service', machineId: at })}
        >
          <PlusIcon aria-hidden="true" />
          Add service
        </Button>
      }
    >
      {services.length === 0 ? (
        <Empty>No services yet.</Empty>
      ) : (
        <Card>
          <ul className="divide-y divide-border" aria-label="Services">
            {services.map((s) => {
              const rows = grantRows(known, at, list, s.ref.id, now);
              const soon = soonest(rows, now);
              const isToAll = rows.some((r) => r.state === 'given' && isNetwork(r.grant.grantee));
              return (
                <li key={s.ref.id} className="flex min-h-13 items-center gap-3.5 px-5 py-2.5 text-sm">
                  <PlugsIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <Text value={s.label} className="font-medium" />
                    <span className="flex flex-wrap gap-x-1.5 text-xs text-muted-foreground">
                      <code className="font-mono">{loopback(s)}</code>
                      <span aria-hidden="true">·</span>
                      <span>{isUntold(known, at, 'grants') ? 'Could not be checked' : whoText(rows)}</span>
                      {isToAll && isNoneInNetwork(known, at) && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{REACHES_NONE}</span>
                        </>
                      )}
                      {soon !== null && <span className="text-amber-800">{soon}</span>}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    aria-label={`Access: ${s.label}`}
                    onClick={() => dialogs.open({ kind: 'service', machineId: at, id: s.ref.id })}
                  >
                    Access
                  </Button>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </Section>
  );
}
