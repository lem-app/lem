// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ArrowsClockwiseIcon, CircleNotchIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert } from '@lem/design-system/react/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import { stepUpUrl } from '@/api/client';
import { terminalsRestart } from '@/api/operations';
import { agentViewOn, useLem } from '@/app-context';
import { useOperate } from '@/components/dialogs/operate';
import { machinePath } from '@/lib/router';
import { leavePage } from '@/lib/sharing';

// Back from a step-up the dialog asked for: it opens again, for one more click.
export const RESTART_TERMINALS_RESUME = 'restart=terminals';

function RestartDialog({
  machineId,
  alias,
  onClose,
}: {
  machineId: string;
  alias: string;
  onClose: () => void;
}) {
  const operate = useOperate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function restart(): Promise<void> {
    setBusy(true);
    setError(null);
    const out = await operate(machineId, terminalsRestart(machineId));
    if (out.ok) {
      onClose();
      return;
    }
    setBusy(false);
    if (out.code === 'reauth_required') {
      leavePage.to(stepUpUrl(`${machinePath(machineId)}?${RESTART_TERMINALS_RESUME}`));
      return;
    }
    setError(out.message);
  }
  return (
    <Dialog open role="alertdialog" size="sm" onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogHeader>
        <DialogTitle>Restart the terminals on {alias}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <DialogDescription className="text-foreground">
          Every terminal open on {alias} closes now, and everything started from them stops, even in the
          background. This cannot be undone.
        </DialogDescription>
        {error !== null && <Alert variant="destructive">{error}</Alert>}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" disabled={busy} data-autofocus onClick={onClose}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={busy} onClick={() => void restart()}>
          {busy ? (
            <CircleNotchIcon className="animate-spin" aria-hidden="true" />
          ) : (
            <ArrowsClockwiseIcon aria-hidden="true" />
          )}
          {busy ? 'Restarting…' : 'Restart terminals'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

// The words the machine sends that a person would miss something by; the rest only draw better.
const BRINGS = new Map([
  ['agents', 'the Agent view'],
  ['folders', 'the files panel'],
]);

export function RestartTerminals({
  machineId,
  alias,
  lack,
  asking,
}: {
  machineId: string;
  alias: string;
  lack: readonly string[];
  asking: boolean;
}) {
  const { session } = useLem();
  const [open, setOpen] = useState(asking);
  const brings = lack
    .filter((l) => l !== 'agents' || agentViewOn(session))
    .flatMap((l) => BRINGS.get(l) ?? [])
    .join(' and ');
  return (
    <>
      <Alert icon={ArrowsClockwiseIcon} role="region" aria-label="Terminals restart">
        <p className="font-medium">Terminals on {alias} need a restart</p>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <p className="text-secondary-foreground">
            Restarting {brings === '' ? 'updates them' : `brings ${brings}`}, and closes the terminals open on{' '}
            {alias}.
          </p>
          <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
            Restart terminals
          </Button>
        </div>
      </Alert>
      {open && <RestartDialog machineId={machineId} alias={alias} onClose={() => setOpen(false)} />}
    </>
  );
}
