// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useId, useRef } from 'react';
import { ArrowLeftIcon } from '@phosphor-icons/react';
import { CommandBox } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { Card } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { useLock } from '@/app-context';
import { useInventory } from '@/lib/inventory';
import { useAskAgain } from './ask-again';
import { isOff, lockRows, standingText, untold } from './standing';

const AGAIN_MS = 15_000;

// Nothing here acts on a machine or on the lock: the way back is at the machines, and a page that
// offered another would be the way in that Lock closes.
export function AllLost({
  onBack,
  bare = false,
  className,
}: {
  onBack: () => void;
  // Inside something that has a border of its own.
  bare?: boolean;
  className?: string;
}) {
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <Card
      className={cn(
        'flex w-full flex-col gap-4 text-left text-sm',
        bare ? 'border-0 bg-transparent shadow-none' : 'max-w-md p-5',
        className,
      )}
      aria-labelledby={id}
      data-testid="all-lost"
    >
      <div className="flex flex-col gap-1">
        <h2
          id={id}
          ref={title}
          tabIndex={-1}
          className="text-base font-semibold tracking-tight focus:outline-none"
        >
          Every passkey lost
        </h2>
        <p className="text-secondary-foreground">
          There is no reset: only your passkey opens your machines. Without one, turn off Lock at each
          machine.
        </p>
      </div>
      <ol className="flex list-decimal flex-col gap-3 pl-5">
        <li>
          <p className="pb-1.5">In a terminal on the machine, see which passkeys open it.</p>
          <CommandBox command="lem lock status" copyLabel="Copy lem lock status" />
          <p className="pt-1.5 text-secondary-foreground">
            If one of them still works, stop here: unlock with it, add a new passkey in Settings, then remove
            the lost one.
          </p>
        </li>
        <li>
          <p className="pb-1.5">
            On every machine, turn off Lock. Until it is on again, any browser signed in to your account gets
            in.
          </p>
          <CommandBox command="lem lock off" copyLabel="Copy lem lock off" />
        </li>
        <li>In Settings, turn on Lock again.</li>
      </ol>
      <Machines />
      <p className="text-secondary-foreground">Your machines, files and terminals stay.</p>
      <Button variant="outline" size="sm" className="self-start" onClick={onBack}>
        <ArrowLeftIcon aria-hidden="true" />
        Back
      </Button>
    </Card>
  );
}

// Which machines still need the command, by their own signed reports. The names are the control plane's.
// Before one has answered here every row would be a guess.
function Machines() {
  const view = useLock();
  const { active } = useInventory();
  // A state that stays reads as a command that failed.
  useAskAgain(true, AGAIN_MS);
  if (untold(view) || !view.checked) return null;
  const rows = lockRows(view, active);
  return (
    <div className="flex flex-col gap-2">
      <ul className="divide-y divide-border rounded-lg border border-border" aria-label="Your machines">
        {rows.map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="min-w-0 truncate">{r.name}</span>
            <span className="shrink-0 text-secondary-foreground">{standingText(r)}</span>
          </li>
        ))}
      </ul>
      <div role="status">
        {(view.mayRetire || view.state === 'off') && (
          // No name in it: a name is the control plane's word, and could go on in Lem's.
          <p data-testid="may-turn-on">
            You can turn on Lock again now.
            {!rows.every(isOff) && ' Every machine that is not off yet still needs lem lock off.'}
          </p>
        )}
      </div>
    </div>
  );
}
