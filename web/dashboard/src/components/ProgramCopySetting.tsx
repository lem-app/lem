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
 * A machine's page: whether programs on it may copy to this device's
 * clipboard (runtime/program-copy.ts), to review and change. This browser's
 * decision, so it says so. Shown only once a terminal frame here has asked
 * for the machine (or it is allowed): until then no program copy has
 * reached this browser from it, and the setting would promise nothing.
 */

import { useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';

export function ProgramCopySetting({ machineId }: { machineId: string }) {
  const { workspace } = useLem();
  const copy = workspace.copy;
  const allowed = useSyncExternalStore(copy.subscribe, () => copy.allowed(machineId));
  const asked = useSyncExternalStore(copy.subscribe, () => copy.asked(machineId));
  if (!asked) return null;
  return (
    <section
      aria-label="Program copy"
      className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex flex-col gap-0.5">
        <h2 className="text-sm font-semibold">
          Programs can copy to this device&apos;s clipboard: {allowed ? 'Allowed' : 'Ask'}
        </h2>
        <p className="text-sm text-muted-foreground">
          {allowed
            ? 'Anything printed in a terminal on this machine, including hosts you connect to from it, can replace your clipboard while you are using that terminal. Each copy is shown.'
            : 'The first time a program in a terminal here copies, you are asked.'}{' '}
          This browser only.
        </p>
      </div>
      <Button
        variant="outline"
        className="self-start sm:self-auto"
        onClick={() => copy.set(machineId, !allowed)}
      >
        {allowed ? 'Ask first' : 'Allow'}
      </Button>
    </section>
  );
}
