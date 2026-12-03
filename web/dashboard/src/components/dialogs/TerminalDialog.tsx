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

/** New terminal: on which machine, its name; created, it opens in the workspace. */

import { LoaderCircle, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { terminalCreate } from '@/api/operations';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert, Input, Label } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { openInWorkspace } from '@/lib/open-resource';
import type { DialogProps } from './controller';
import { useCreateResource } from './create';
import { RunOnField, RunOnUnavailable, useRunOn } from './run-on';
import { useLive } from './use-live';

export function TerminalDialog({ request, close }: DialogProps<'terminal'>) {
  const { workspace } = useLem();
  const create = useCreateResource();
  const runOn = useRunOn(request.machineId);
  const [label, setLabel] = useState('shell');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useLive();
  const machine = runOn.machine;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (machine === undefined || label.trim() === '') return;
    setBusy(true);
    setError(null);
    const out = await create(machine.machine_id, terminalCreate(machine.machine_id, label.trim()));
    // Closed meanwhile: it was made, and shows in the lists; nothing opens.
    if (!live.current) return;
    setBusy(false);
    if (out.kind === 'created') {
      close();
      void openInWorkspace(workspace, machine, out.item);
    } else setError(out.kind === 'error' ? out.message : 'Failed.');
  };

  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <form className="contents" onSubmit={(e) => void submit(e)}>
        <DialogHeader>
          <DialogTitle>New terminal</DialogTitle>
          <DialogDescription>A shell that keeps running when you close its tab.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {runOn.state !== 'ok' || machine === undefined ? (
            <RunOnUnavailable runOn={runOn} onLeave={close} />
          ) : (
            <>
              <RunOnField runOn={runOn} disabled={busy} />
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="terminal-name">Name</Label>
                <Input
                  id="terminal-name"
                  value={label}
                  maxLength={64}
                  disabled={busy}
                  data-autofocus
                  onChange={(e) => setLabel(e.target.value)}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                Runs with your user&apos;s permissions on that machine.
              </p>
            </>
          )}
          {error !== null && <Alert variant="destructive">{error}</Alert>}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>
            Cancel
          </Button>
          {machine !== undefined && runOn.state === 'ok' && (
            <Button type="submit" disabled={busy || label.trim() === ''}>
              {busy ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : (
                <Plus aria-hidden="true" />
              )}
              {busy ? 'Creating…' : 'Create terminal'}
            </Button>
          )}
        </DialogFooter>
      </form>
    </Dialog>
  );
}
