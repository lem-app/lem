// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useState } from 'react';
import { serviceRename } from '@/api/operations';
import type { DialogProps } from '@/components/dialogs/controller';
import { useOperate } from '@/components/dialogs/operate';
import { RenameForm } from '@/components/dialogs/RenameDialog';
import { useInventory } from '@/lib/inventory';
import { machineUp } from '@/lib/resource-status';
import { whyNotNamed } from './names';
import { operateTrouble } from './use-access';

export function RenameServiceDialog({ request, close }: DialogProps<'rename-service'>) {
  const { machineId, id } = request;
  const inv = useInventory();
  const operate = useOperate();
  const machine = inv.machine(machineId);
  const list = inv.resources[machineId];
  const services = (list?.state === 'ok' && list.value.services) || [];
  // The list read with the new name comes before the dialog has gone.
  const [current] = useState(() => services.find((s) => s.ref.id === id)?.label ?? null);
  const on = machine?.alias ?? 'its machine';
  const isUp = machine !== undefined && machineUp(machine);
  return (
    <RenameForm
      title="Rename service"
      description={`On ${on}`}
      current={current}
      blocked={isUp ? null : 'The machine is offline: you can rename this service once it is back.'}
      clash={(name) =>
        whyNotNamed(
          name,
          services.filter((s) => s.ref.id !== id),
        )
      }
      save={async (name) => {
        const out = await operate(machineId, serviceRename(id, name));
        return out.ok ? null : operateTrouble(out);
      }}
      close={close}
    />
  );
}
