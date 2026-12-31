// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ArrowCircleUpIcon, CircleNotchIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { cn } from '@lem/design-system/react/cn';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import type { MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { engineVersionText } from '@/lib/engine-version';
import { useInventory } from '@/lib/inventory';
import { canUpdate, updates, useMachineUpdate } from '@/lib/machine-update';

function UpdateDialog({ m, to, onClose }: { m: MachineSummary; to: string; onClose: () => void }) {
  const { api, signaling, workspace } = useLem();
  const inv = useInventory();
  const from = engineVersionText(m.engine_version) ?? '';
  return (
    <Dialog open size="sm" onOpenChange={(o) => !o && onClose()}>
      <DialogHeader>
        <DialogTitle>Update {m.alias}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <DialogDescription className="text-foreground">
          Lem Engine on {m.alias} goes from {from} to {to}.
        </DialogDescription>
        <p className="text-sm text-secondary-foreground">
          The machine downloads the release, checks its signature and restarts Lem Engine. Open terminals keep
          running, and this page connects to them again in a few seconds.
        </p>
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" data-autofocus onClick={onClose}>
          Cancel
        </Button>
        <Button
          onClick={() => {
            onClose();
            void updates.start({ api, signaling, operator: workspace, reload: inv.reload }, m, to);
          }}
        >
          <ArrowCircleUpIcon aria-hidden="true" />
          Update to {to}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

// Only for a machine whose engine takes the request, online, with nothing under way.
export function UpdateButton({ m, className }: { m: MachineSummary; className?: string }) {
  const { session } = useLem();
  const state = useMachineUpdate(m.machine_id);
  const [open, setOpen] = useState(false);
  const latest = session.latest_engine_version;
  const busy = state?.phase === 'starting' || state?.phase === 'updating';
  if (latest === undefined || !m.online || busy || !canUpdate(m, latest)) return null;
  return (
    <>
      <Button size="xs" variant="outline" className={className} onClick={() => setOpen(true)}>
        Update
      </Button>
      {open && <UpdateDialog m={m} to={latest} onClose={() => setOpen(false)} />}
    </>
  );
}

// What the machine's update is doing, in the row: a status, never a control.
export function UpdateStatus({ m, className }: { m: MachineSummary; className?: string }) {
  const state = useMachineUpdate(m.machine_id);
  if (state === undefined) return null;
  const base = 'flex min-w-0 items-center gap-1.5 text-xs';
  switch (state.phase) {
    case 'starting':
    case 'updating':
      return (
        <span role="status" className={cn(base, 'text-muted-foreground', className)}>
          <CircleNotchIcon className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
          <span className="truncate">Updating to {state.to}…</span>
        </span>
      );
    case 'done':
      return (
        <span role="status" className={cn(base, 'text-muted-foreground', className)}>
          Updated to {state.to}
        </span>
      );
    case 'failed':
      return (
        <span role="alert" className={cn(base, 'text-destructive', className)}>
          Update to {state.to} failed: {state.message}
        </span>
      );
  }
}
