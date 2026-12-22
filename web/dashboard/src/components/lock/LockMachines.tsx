// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Where each machine stands. The standing is the machine's own signed word; its name and whether it is
// on the account's list are the control plane's.

import { CircleNotchIcon, HardDrivesIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { useLem, useLock } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogBody, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { LockView } from '@/lock/keeper';
import { failure } from './attempt';
import { useListed, useLockRows } from './MachineNames';
import { Names } from './Names';
import { standingText, type LockRow } from './standing';
import { UnlockCard } from './UnlockCard';
import { VerifyDialog } from './VerifyMachine';

type Act = 'lock' | 'verify' | 'unlock' | 'forget';
const LABEL: Record<Act, string> = { lock: 'Lock', verify: 'Verify', unlock: 'Unlock', forget: 'Forget' };

// It was away while a lock was turned off, and has the present one not yet: what it would still take is
// no passkey of this one.
const inOldLock = (view: LockView, id: string): boolean =>
  view.machines.get(id)?.acceptsRemoved === true &&
  view.pending === null &&
  !view.passkeys.some((p) => p.acceptedBy.includes(id));

// At most one, and none that could not work now.
export function actionOf(view: LockView, id: string, listed: boolean): Act | null {
  const m = view.machines.get(id);
  // Gone from the account, or left off the list by a control plane that lies: while it would still take
  // a removed passkey it stays in sight.
  if (!listed) return m?.acceptsRemoved === true ? null : 'forget';
  switch (m?.stands) {
    case 'behind':
      return view.state === 'open' && m.reached && inOldLock(view, id) ? 'lock' : null;
    case 'never':
      return view.state === 'open' && m.reached ? 'lock' : null;
    case 'key':
      return 'verify';
    case 'other':
      return 'unlock';
    default:
      return null;
  }
}

// What the person can do away from this row. Only where it applies.
export function noteOf(view: LockView, id: string): string | null {
  const m = view.machines.get(id);
  if (inOldLock(view, id)) return 'Still under a lock you turned off.';
  if (m?.acceptsRemoved === true) return 'Still takes a passkey you removed.';
  switch (m?.stands) {
    case 'never':
      if (view.state !== 'open') return 'Unlock this browser to lock it.';
      return m.reached ? null : 'You can lock it once it is online.';
    case 'unlocked':
      return 'To lock it again, remove it and add it again.';
    case 'fork':
    case 'unreadable':
      return 'Run lem unlock on it. Any browser signed in as you can open it then, until you remove it and add it again.';
    case 'key':
      return 'Run lem lock status on it, then verify its machine key.';
    case 'unwritable':
      return 'Its disk is full or failing.';
    default:
      return null;
  }
}

export function LockMachines() {
  const view = useLock();
  const rows = useLockRows();
  const active = new Set(
    useListed()
      .filter((m) => m.status === 'active')
      .map((m) => m.machine_id),
  );
  const [dialog, setDialog] = useState<{ act: 'verify' | 'unlock'; row: LockRow } | null>(null);
  const close = () => setDialog(null);
  if (view.state === 'off' || rows.length === 0) return null;
  return (
    <Card>
      <p className="flex min-h-13 items-center border-b border-border px-5 py-2.5 text-sm text-secondary-foreground">
        Machines
      </p>
      <ul className="divide-y divide-border" aria-label="Machines and Lock">
        {rows.map((r) => (
          <Row key={r.id} row={r} view={view} listed={active.has(r.id)} open={setDialog} />
        ))}
      </ul>
      {dialog?.act === 'verify' && <VerifyDialog row={dialog.row} close={close} />}
      {dialog?.act === 'unlock' && (
        <Dialog open size="sm" onOpenChange={(o) => !o && close()}>
          <DialogHeader>
            <DialogTitle>Unlock machine</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <Names rows={[['Machine', dialog.row.name]]} />
            <UnlockCard bare machineId={dialog.row.id} onUnlocked={close} />
          </DialogBody>
        </Dialog>
      )}
    </Card>
  );
}

function Row({
  row,
  view,
  listed,
  open,
}: {
  row: LockRow;
  view: LockView;
  listed: boolean;
  open: (d: { act: 'verify' | 'unlock'; row: LockRow }) => void;
}) {
  const { lock } = useLem();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const act = actionOf(view, row.id, listed);
  const note = noteOf(view, row.id);
  const go = () => {
    if (act === 'verify' || act === 'unlock') return open({ act, row });
    setBusy(true);
    setFailed(null);
    (act === 'lock' ? lock.lockMachine(row.id) : lock.forget(row.id))
      .catch((e: unknown) => setFailed(failure(e)))
      .finally(() => setBusy(false));
  };
  return (
    <li className="flex items-center gap-3.5 px-5 py-3.5 text-sm">
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-subtle text-muted-foreground"
      >
        <HardDrivesIcon className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Text value={row.name} className="font-medium" />
        <span className="text-xs text-muted-foreground">{standingText(row)}</span>
        {note !== null && <span className="text-xs text-muted-foreground">{note}</span>}
        {failed !== null && (
          <span role="alert" className="text-xs text-red-700">
            {failed}
          </span>
        )}
      </div>
      {act !== null && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          aria-label={`${LABEL[act]} ${row.name}`}
          onClick={go}
        >
          {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
          {LABEL[act]}
        </Button>
      )}
    </li>
  );
}
