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

/** One terminal or app: its state, Open, Stop / Delete (spec §3). Placeholder. */

import { Dialog, DialogBody, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useInventory } from '@/lib/inventory';
import type { DialogProps } from './controller';

export function ResourceDialog({ request, close }: DialogProps<'resource'>) {
  const inv = useInventory();
  const r = inv.resources[request.machineId];
  const item = r?.state === 'ok' ? r.value.resources.find((x) => x.ref.id === request.ref.id) : undefined;
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>{item?.label ?? (request.ref.kind === 'app' ? 'App' : 'Terminal')}</DialogTitle>
        <DialogDescription>{inv.machine(request.machineId)?.alias ?? request.machineId}</DialogDescription>
      </DialogHeader>
      <DialogBody className="pb-5">
        <p className="text-sm text-muted-foreground">Coming soon.</p>
      </DialogBody>
    </Dialog>
  );
}
