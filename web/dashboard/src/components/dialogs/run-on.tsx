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

// "Run on": the machine a new terminal or app goes on, for the terminal and
// app dialogs. Only an online machine can take one: offline ones are listed,
// but cannot be chosen.

import { PlusIcon, WifiSlashIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import type { MachineSummary } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Alert, Label, Select, Skeleton } from '@/components/ui/card';
import { useInventory } from '@/lib/inventory';
import { navigate } from '@/lib/router';

export interface RunOn {
  /** Loading, failed, or the machines to offer. */
  state: 'loading' | 'error' | 'ok';
  error: string;
  /** Active machines, online or not. */
  machines: MachineSummary[];
  /** The machine chosen: the preset one if online, else the first online. */
  machine: MachineSummary | undefined;
  choose: (machineId: string) => void;
}

export function useRunOn(preset: string | undefined): RunOn {
  const inv = useInventory();
  const [chosen, setChosen] = useState<string | undefined>(preset);
  const online = inv.active.filter((m) => m.online);
  const machine = online.find((m) => m.machine_id === chosen) ?? online[0];
  return {
    state: inv.machines.state,
    error: inv.machines.state === 'error' ? inv.machines.message : '',
    machines: inv.active,
    machine,
    choose: setChosen,
  };
}

export function RunOnField({ runOn, disabled }: { runOn: RunOn; disabled?: boolean }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="run-on">Run on</Label>
      <Select
        id="run-on"
        value={runOn.machine?.machine_id ?? ''}
        disabled={disabled}
        onChange={(e) => runOn.choose(e.target.value)}
      >
        {runOn.machines.map((m) => (
          <option key={m.machine_id} value={m.machine_id} disabled={!m.online}>
            {m.online ? m.alias : `${m.alias} (offline)`}
          </option>
        ))}
      </Select>
    </div>
  );
}

/** Instead of the form: the machines are loading, unreadable, or none is online. */
export function RunOnUnavailable({ runOn, onLeave }: { runOn: RunOn; onLeave: () => void }) {
  const { reload } = useInventory();
  if (runOn.state === 'loading')
    return (
      <div className="flex flex-col gap-3" role="status" aria-label="Loading machines">
        <Skeleton className="h-9" />
        <Skeleton className="h-9" />
      </div>
    );
  if (runOn.state === 'error')
    return (
      <Alert variant="destructive">
        <p>{runOn.error}</p>
        <Button size="xs" variant="destructive-outline" className="mt-2" onClick={() => void reload()}>
          Try again
        </Button>
      </Alert>
    );
  return (
    <Alert icon={WifiSlashIcon}>
      <p className="font-medium">No machine is online.</p>
      <p className="mt-1">
        {runOn.machines.length === 0
          ? 'Connect a machine first: it runs your terminals and apps.'
          : 'Start Lem on one of your machines, or connect another.'}
      </p>
      <Button
        size="sm"
        className="mt-3"
        onClick={() => {
          onLeave();
          navigate('/enroll');
        }}
      >
        <PlusIcon aria-hidden="true" />
        Connect a machine
      </Button>
    </Alert>
  );
}
