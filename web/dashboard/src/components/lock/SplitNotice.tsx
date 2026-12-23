// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Text } from '@/components/sharing/bits';
import { Alert } from '@/components/ui/card';
import { BROWSER_SPLIT } from '@/lock/keeper';
import { useSplit } from './MachineNames';

// Two browsers changed the lock while different machines were away. Nothing is taken from the other side, so
// a person settles it, at the machine.
export function SplitNotice() {
  const { machines, alone } = useSplit();
  if (machines.length === 0) return null;
  if (alone) return <Alert variant="warning">{BROWSER_SPLIT}</Alert>;
  const one = machines.length === 1;
  return (
    <Alert variant="warning" data-testid="split-machines">
      <p>{one ? 'This machine has different passkeys:' : 'These machines have different passkeys:'}</p>
      <ul aria-label="Machines with different passkeys" className="py-1 font-medium">
        {machines.map((m) => (
          <li key={m.id} className="min-w-0">
            <Text wrap value={m.name} />
          </li>
        ))}
      </ul>
      <p>Run lem lock off in a terminal on {one ? 'it' : 'each'}, then remove it and add it again.</p>
    </Alert>
  );
}
