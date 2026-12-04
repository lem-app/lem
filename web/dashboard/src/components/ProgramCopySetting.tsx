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
 * clipboard (runtime/program-copy.ts), to review and change: Ask first,
 * Allowed or Off. This browser's decision, so it says so. Shown once an
 * engine of the machine said it carries program copies (or a frame here
 * asked): until then the setting would promise nothing.
 */

import { useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import type { CopyMode } from '@/runtime/program-copy';

const MODES: Record<CopyMode, { label: string; detail: string }> = {
  ask: {
    label: 'Ask first',
    detail: 'The first time a program in a terminal here copies, you are asked.',
  },
  allow: {
    label: 'Allowed',
    detail:
      'Anything printed in a terminal on this machine, including hosts you connect to from it, can replace your clipboard while you are using that terminal. Each copy is shown.',
  },
  off: {
    label: 'Off',
    detail: 'Programs here cannot copy to this clipboard, and the machine does not watch for their copies.',
  },
};

const ORDER: readonly CopyMode[] = ['ask', 'allow', 'off'];

export function ProgramCopySetting({ machineId }: { machineId: string }) {
  const { workspace } = useLem();
  const copy = workspace.copy;
  const mode = useSyncExternalStore(copy.subscribe, () => copy.mode(machineId));
  const known = useSyncExternalStore(copy.subscribe, () => copy.known(machineId));
  if (!known) return null;
  const current = MODES[mode];
  return (
    <section
      aria-label="Program copy"
      className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex flex-col gap-0.5">
        <h2 className="text-sm font-semibold">
          Programs can copy to this device&apos;s clipboard: {current.label}
        </h2>
        <p className="text-sm text-muted-foreground">{current.detail} This browser only.</p>
      </div>
      <div role="group" aria-label="Program copy mode" className="flex gap-1 self-start sm:self-auto">
        {ORDER.map((m) => (
          <Button
            key={m}
            variant={m === mode ? 'default' : 'outline'}
            size="sm"
            aria-pressed={m === mode}
            onClick={() => copy.set(machineId, m)}
          >
            {MODES[m].label}
          </Button>
        ))}
      </div>
    </section>
  );
}
