// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import { useLem, useLock } from '@/app-context';
import { useDialogs, type DialogProps } from '@/components/dialogs/controller';
import { Text } from '@/components/sharing/bits';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { passkeys, STOP_TEXT } from '@/lock/keeper';
import { OUTCOME_TEXT, useAttempt } from './attempt';
import { isOff, lockRows, offTitle, untold, UNTOLD, type LockRow } from './standing';
import { UnlockCard } from './UnlockCard';

export function TurnOff() {
  const dialogs = useDialogs();
  return (
    <Button size="sm" variant="outline" onClick={() => dialogs.open({ kind: 'lock-off' })}>
      Turn off
    </Button>
  );
}

export function TurnOffDialog({ close }: DialogProps<'lock-off'>) {
  const { lock } = useLem();
  const view = useLock();
  const inv = useInventory();
  const { busy, failed, run } = useAttempt();
  const [signed, setSigned] = useState(false);
  const [unlockFirst, setUnlockFirst] = useState(false);
  const { armed, guard, say } = useArming('', busy);

  // Signed, and then another Change took its place: nothing of it happened.
  const lost = signed && view.lost === 'off';
  // From the moment it is signed, by this press or anywhere else, and not only once every machine was
  // asked: one that took it is open to any signed-in browser already, and cancelling stops nothing.
  const over = (signed && !lost) || view.pending === 'off' || (view.kept === 'known' && view.state === 'off');

  const listed = inv.machines;
  // Asked while the person reads, so that a silent machine does not hold up the passkey dialog after the
  // press. What they say comes in the view, and turning off asks for itself, so a failure here is none.
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current || listed.state !== 'ok') return;
    asked.current = true;
    lock.look(listed.value.filter((m) => m.status === 'active')).catch(() => {});
  }, [lock, listed]);

  const off = () => {
    setSigned(false);
    const active = listed.state === 'ok' ? listed.value.filter((m) => m.status === 'active') : [];
    void run((signal) => lock.change({ off: true }, passkeys(signal), active)).then((out) => {
      if (out === 'done') setSigned(true);
      if (out === 'needs-unlock') setUnlockFirst(true);
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      {over ? (
        <Over close={close} />
      ) : unlockFirst && view.state !== 'open' ? (
        <>
          <DialogHeader>
            <DialogTitle>Turn off Lock?</DialogTitle>
          </DialogHeader>
          <DialogBody className="pb-6">
            <UnlockCard bare onUnlocked={() => setUnlockFirst(false)} />
          </DialogBody>
        </>
      ) : (
        <>
          <DialogHeader>
            <DialogTitle>Turn off Lock?</DialogTitle>
            <DialogDescription>
              Any browser signed in to your account can then open your machines, without a passkey. Confirm
              with your passkey.
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <p className="text-sm">A machine that is offline stays locked until it is back.</p>
            {busy && (
              <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
                Turning off Lock…
              </p>
            )}
            {(failed !== null || lost) && (
              <p role="alert" className="text-sm text-red-700">
                {failed ?? OUTCOME_TEXT.lost} Nothing was turned off.
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              data-arm="off"
              disabled={busy}
              aria-disabled={!armed}
              onClick={guard('off', off)}
            >
              {say('off', 'Turn off Lock')}
            </Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}

function Over({ close }: { close: () => void }) {
  const view = useLock();
  const inv = useInventory();
  const rows = lockRows(view, inv.machines.state === 'ok' ? inv.machines.value : []);
  const left = rows.filter((r) => !isOff(r));
  const waiting = left.filter((r) => !r.stuck);
  const stuck = left.filter((r) => r.stuck);
  return (
    <>
      <DialogHeader>
        <DialogTitle>{untold(view) ? UNTOLD : offTitle(rows)}</DialogTitle>
        <DialogDescription role="status">
          {untold(view)
            ? STOP_TEXT[view.unread]
            : // A list that was not read may hold a machine this browser does not know.
              inv.machines.state === 'ok' && rows.length > 0 && left.length === 0
              ? 'You can now delete the passkeys for Lock from your password manager.'
              : 'Keep your passkey until Lock is off on every machine.'}
        </DialogDescription>
      </DialogHeader>
      {left.length > 0 && !untold(view) && (
        <DialogBody>
          {waiting.length > 0 && (
            <>
              <p className="text-sm">
                Waiting for these machines. Open Lem in this browser once they are online:
              </p>
              <Left label="Not off yet" rows={waiting} />
            </>
          )}
          {stuck.length > 0 && (
            <>
              <p className="text-sm">Still locked:</p>
              <Left label="Still locked" rows={stuck} />
            </>
          )}
        </DialogBody>
      )}
      <DialogFooter>
        <Button onClick={close}>Done</Button>
      </DialogFooter>
    </>
  );
}

function Left({ label, rows }: { label: string; rows: readonly LockRow[] }) {
  return (
    <ul className="flex list-disc flex-col gap-1 pl-5 text-sm" aria-label={label}>
      {rows.map((r) => (
        <li key={r.id}>
          <Text value={r.name} className="font-medium" />
        </li>
      ))}
    </ul>
  );
}
