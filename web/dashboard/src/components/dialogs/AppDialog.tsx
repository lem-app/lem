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
 * Connect an app: a web app already listening on a machine's loopback port,
 * opened on its own isolated origin. Connected, it opens in the workspace.
 * A name another app on that machine has is refused here, with one to try
 * (lib/names.ts).
 *
 * When another user's program (or one the engine cannot identify) serves
 * the port, the engine refuses and names it; the owner is asked, here, in a
 * second step, and a yes sends a new document naming that listener
 * (ADR-0004 §4.2).
 *
 * Above the port field, an engine that does app.discover lists the ports it
 * could serve (FoundApps); picking one fills the field, and connecting it
 * sends the address the engine reported with it. The field stays.
 */

import { CircleNotchIcon, PlusIcon } from '@phosphor-icons/react';
import { useState, type FormEvent } from 'react';
import type { DiscoveredListener } from '@/api/discover';
import { appCreate, type ListenerApproval } from '@/api/operations';
import type { MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert, FieldError, Input, Label } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useInventory } from '@/lib/inventory';
import { nameTaken, nameTooLong, namesOn } from '@/lib/names';
import { openInWorkspace } from '@/lib/open-resource';
import type { DialogProps } from './controller';
import { useCreateResource } from './create';
import { FoundApps, suggestedName } from './FoundApps';
import { RunOnField, RunOnUnavailable, useRunOn } from './run-on';
import { useLive } from './use-live';

interface Approval {
  machine: MachineSummary;
  label: string;
  port: number;
  addr?: Addr;
  listener: ListenerApproval;
}

type Addr = DiscoveredListener['addr'];

/** The port as typed, or null when it is no port. */
export function parsePort(s: string): number | null {
  if (!/^\d{1,5}$/.test(s.trim())) return null;
  const port = Number(s.trim());
  return port >= 1 && port <= 65535 ? port : null;
}

function listenerText(l: ListenerApproval): string {
  if (l === 'none') return 'no listener the engine can identify (for example a Docker port forward)';
  return `another user, UID ${l.uid}${l.user ? ` (${l.user})` : ''}`;
}

export function AppDialog({ request, close }: DialogProps<'app'>) {
  const { workspace } = useLem();
  const create = useCreateResource();
  const runOn = useRunOn(request.machineId);
  const [label, setLabel] = useState('');
  const [port, setPort] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approval, setApproval] = useState<Approval | null>(null);
  // The listed port picked, with the address the engine reported for it.
  const [picked, setPicked] = useState<{ port: number; addr: Addr } | null>(null);
  const live = useLive();
  const machine = runOn.machine;
  const inv = useInventory();
  const taken = machine === undefined ? [] : namesOn(inv, machine.machine_id, 'app');
  // Not while it is connected: the list read with the new app has its name.
  const clash = busy || approval !== null ? null : (nameTooLong(label) ?? nameTaken('app', label, taken));

  const connect = async (m: MachineSummary, name: string, p: number, uid?: number | 'none', addr?: Addr) => {
    setBusy(true);
    setError(null);
    const out = await create(m.machine_id, appCreate(m.machine_id, name, p, uid, addr));
    if (!live.current) return;
    setBusy(false);
    if (out.kind === 'created') {
      close();
      void openInWorkspace(workspace, m, out.item);
    } else if (out.kind === 'approval')
      setApproval({ machine: m, label: name, port: p, addr, listener: out.listener });
    else setError(out.message);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (machine === undefined || label.trim() === '' || clash !== null) return;
    const p = parsePort(port);
    if (p === null) {
      setError('The port must be a number from 1 to 65535.');
      return;
    }
    void connect(machine, label.trim(), p, undefined, picked?.port === p ? picked.addr : undefined);
  };

  const pick = (l: DiscoveredListener) => {
    setPort(String(l.port));
    setPicked({ port: l.port, addr: l.addr });
    setError(null);
    if (label.trim() === '') setLabel(suggestedName(l));
  };

  const approve = () => {
    if (approval === null) return;
    const { machine: m, label: name, port: p, addr, listener } = approval;
    setApproval(null);
    // A new document with a new key (ADR-0004 §4.2).
    void connect(m, name, p, listener === 'none' ? 'none' : listener.uid, addr);
  };

  const ready = runOn.state === 'ok' && machine !== undefined;
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <form className="contents" onSubmit={submit}>
        <DialogHeader>
          <DialogTitle>Connect an app</DialogTitle>
          <DialogDescription>
            A web app running on one of your machines, opened in this browser.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {approval !== null ? (
            <Alert variant="warning" role="alert">
              <p className="font-medium">Check who serves port {approval.port}</p>
              <p className="mt-1">
                Port {approval.port} on {approval.machine.alias} is served by{' '}
                {listenerText(approval.listener)}. Connecting it sends your requests, cookies included, to
                that program.
              </p>
            </Alert>
          ) : !ready ? (
            <RunOnUnavailable runOn={runOn} onLeave={close} />
          ) : (
            <>
              <RunOnField runOn={runOn} disabled={busy} />
              <FoundApps
                key={machine.machine_id}
                machine={machine}
                picked={parsePort(port)}
                disabled={busy}
                onPick={pick}
              />
              <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="app-name">Name</Label>
                  <Input
                    id="app-name"
                    value={label}
                    maxLength={64}
                    placeholder="e.g. Open WebUI"
                    disabled={busy}
                    aria-invalid={clash !== null}
                    aria-describedby={clash !== null ? 'app-name-error' : undefined}
                    data-autofocus
                    onChange={(e) => setLabel(e.target.value)}
                  />
                  {clash !== null && <FieldError id="app-name-error">{clash}</FieldError>}
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="app-port">Loopback port</Label>
                  <Input
                    id="app-port"
                    inputMode="numeric"
                    value={port}
                    placeholder="8080"
                    className="font-mono"
                    disabled={busy}
                    onChange={(e) => setPort(e.target.value)}
                  />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                The app must already be running. Connecting it does not make it public.
              </p>
            </>
          )}
          {error !== null && <Alert variant="destructive">{error}</Alert>}
        </DialogBody>
        <DialogFooter>
          {approval !== null ? (
            <>
              <Button type="button" variant="outline" onClick={() => setApproval(null)}>
                Back
              </Button>
              <Button type="button" onClick={approve}>
                Connect anyway
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" onClick={close}>
                Cancel
              </Button>
              {ready && (
                <Button
                  type="submit"
                  disabled={busy || label.trim() === '' || port.trim() === '' || clash !== null}
                >
                  {busy ? (
                    <CircleNotchIcon className="animate-spin" aria-hidden="true" />
                  ) : (
                    <PlusIcon aria-hidden="true" />
                  )}
                  {busy ? 'Connecting…' : 'Connect and open'}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </form>
    </Dialog>
  );
}
