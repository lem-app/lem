// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useId, useRef } from 'react';
import { ArrowLeftIcon } from '@phosphor-icons/react';
import { useLem, useLock } from '@/app-context';
import { CommandBox } from '@/components/brand';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useInventory } from '@/lib/inventory';
import { cn } from '@/lib/utils';
import { STANDING_TEXT } from '@/lock/keeper';
import { isOff, lockRows, standingText, untold, type LockRow } from './standing';

const AGAIN_MS = 5000;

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
          Nobody can unlock for you, Lem included. Lock comes off at each machine.
        </p>
      </div>
      <ol className="flex list-decimal flex-col gap-3 pl-5">
        <li>
          <p className="pb-1.5">In a terminal on the machine, see which passkeys it takes.</p>
          <CommandBox command="lem lock status" copyLabel="Copy lem lock status" />
          <p className="pt-1.5 text-secondary-foreground">
            If one of them still works, stop here: unlock with it, add a new passkey in Settings, then remove
            the lost one.
          </p>
        </li>
        <li>
          <p className="pb-1.5">
            On every machine, take Lock off. Until it is on again, any browser signed in to your account gets
            in.
          </p>
          <CommandBox command="lem unlock" copyLabel="Copy lem unlock" />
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

// Which machines still need the command, by their own signed reports. The names are the control
// plane's. Without one report to go by it would say "Not checked" of each, so it says nothing.
function Machines() {
  const { lock } = useLem();
  const view = useLock();
  const { active } = useInventory();
  // The list is made anew with every answer about a machine's resources: only other machines are news.
  const listed = useRef(active);
  useEffect(() => void (listed.current = active), [active]);
  const ids = active.map((m) => m.machine_id).join(' ');
  // Again and again while it is in front: the person runs the command elsewhere, and a state that stays
  // reads as a command that failed.
  useEffect(() => {
    if (ids === '') return;
    let asking = false;
    const ask = () => {
      if (asking || document.visibilityState !== 'visible') return;
      asking = true;
      const done = () => void (asking = false);
      lock.look(listed.current).then(done, done);
    };
    ask();
    const timer = window.setInterval(ask, AGAIN_MS);
    window.addEventListener('focus', ask);
    document.addEventListener('visibilitychange', ask);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', ask);
      document.removeEventListener('visibilitychange', ask);
    };
  }, [lock, ids]);
  if (untold(view)) return null;
  const rows = lockRows(view, active);
  if (!rows.some((r) => r.reached && r.stands !== 'key' && r.stands !== 'unknown')) return null;
  // Where Lock can be turned on without it, a machine that is not believed is one nobody has checked.
  const says = (r: LockRow): string =>
    view.mayRetire && r.stands === 'key' ? STANDING_TEXT.unknown : standingText(r);
  const left = rows.some((r) => !isOff(r));
  return (
    <div className="flex flex-col gap-2">
      <ul className="divide-y divide-border rounded-lg border border-border" aria-label="Your machines">
        {rows.map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="min-w-0 truncate">{r.name}</span>
            <span className="shrink-0 text-secondary-foreground">{says(r)}</span>
          </li>
        ))}
      </ul>
      {left && (
        // No name in it: a name is the control plane's word, and could go on in Lem's.
        <p data-testid="machines-left">
          {view.mayRetire
            ? 'You can turn on Lock again now, but not every machine above has said that the old one is off.'
            : 'Not every machine above has said that Lock is off.'}
        </p>
      )}
    </div>
  );
}
