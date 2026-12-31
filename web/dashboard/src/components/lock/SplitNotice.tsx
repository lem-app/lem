// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Button } from '@lem/design-system/react/button';
import { Alert } from '@lem/design-system/react/card';
import { useLem } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import { sameKey } from '@/lock/state';
import type { Passkey } from '@/lock/statements';
import { useActive, useLockRows, useSides, type Side } from './MachineNames';
import { addedOn, keeperName } from '@/lock/passkey-kind';

export const SPLIT_TEXT = {
  title: 'Your machines have different passkeys',
  here: 'This browser',
  onlyHere: 'only here',
  gone: 'Not in your account',
  next: 'Keep the list you recognise. Remove the other machines and add them again from a browser that shows that list.',
  // Only where every machine this browser knows is proven to be on another side.
  alone:
    "If this browser's list is the wrong one, clear this site's data in it, then sign in and unlock again.",
};

// Two browsers changed the lock while different machines were away, or somebody else did. No browser can tell
// which side is the owner's, this one's own included, so the person is shown both and says.
export function SplitNotice() {
  const sides = useSides();
  const rows = useLockRows();
  if (sides.length === 0) return null;
  const alone = rows.every((r) => r.branch !== null);
  return (
    <Alert variant="warning" data-testid="split-machines">
      <p className="font-medium">{SPLIT_TEXT.title}</p>
      <ul aria-label="Lists of passkeys" className="flex flex-col gap-3 py-3">
        {sides.map((s) => (
          <SideRow key={s.id} side={s} others={sides.filter((o) => o !== s)} />
        ))}
      </ul>
      <p>{SPLIT_TEXT.next}</p>
      {alone && <p className="pt-2">{SPLIT_TEXT.alone}</p>}
    </Alert>
  );
}

function SideRow({ side, others }: { side: Side; others: readonly Side[] }) {
  const { lock } = useLem();
  const active = new Set(useActive().map((m) => m.machine_id));
  const listed = side.machines.filter((m) => active.has(m.id));
  const gone = side.machines.filter((m) => !active.has(m.id));
  const shared = (p: Passkey) => others.some((o) => o.passkeys.some((q) => sameKey(p, q)));
  return (
    <li className="flex min-w-0 flex-col gap-1 rounded-md border border-current/20 p-3">
      {side.id === null && <p className="text-xs">{SPLIT_TEXT.here}</p>}
      {listed.length > 0 && (
        <ul aria-label="Machines">
          {listed.map((m) => (
            <li key={m.id} className="inline after:content-[',_'] last:after:content-none">
              <Text wrap value={m.name} className="font-medium" />
            </li>
          ))}
        </ul>
      )}
      {gone.length > 0 && (
        <ul aria-label={SPLIT_TEXT.gone} className="flex flex-col gap-1">
          {gone.map((m) => (
            <li key={m.id} className="flex min-w-0 flex-wrap items-center gap-x-2">
              <Text wrap value={m.name} className="font-medium" />
              <span>{SPLIT_TEXT.gone}</span>
              <Button
                size="xs"
                variant="outline"
                aria-label={`Forget ${m.name}`}
                onClick={() => void lock.forget(m.id).catch(() => {})}
              >
                Forget
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ul aria-label="Passkeys" className="list-disc pl-5">
        {side.passkeys.map((p, i) => (
          <li key={i}>
            {keeperName(p)} · added {addedOn(p)}
            {!shared(p) && ` · ${SPLIT_TEXT.onlyHere}`}
          </li>
        ))}
      </ul>
    </li>
  );
}
