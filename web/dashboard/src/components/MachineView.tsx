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

import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { useLem, useLoad } from '@/app-context';
import {
  appCreate,
  appDelete,
  awaitInventory,
  listenerApproval,
  runOperation,
  terminalCreate,
  terminalStop,
  type ListenerApproval,
} from '@/api/operations';
import type { AppItem, InventoryItem, OperationDoc, TerminalItem } from '@/api/types';
import { ProblemError, stepUpUrl } from '@/api/client';
import { WireError } from '@/api/wire';
import { Button } from '@/components/ui/button';
import { Alert, Badge, Card, CardContent, CardHeader, CardTitle, Input, Label } from '@/components/ui/card';
import { navigate } from '@/lib/router';

const isTerminal = (r: InventoryItem): r is TerminalItem => r.ref.kind === 'terminal';
const isApp = (r: InventoryItem): r is AppItem => r.ref.kind === 'app';

export function MachineView({ machineId }: { machineId: string }) {
  const { api, signaling, workspace } = useLem();
  const [machines] = useLoad(() => api.machines(), 'machines');
  const [res, reload] = useLoad(() => api.resources(machineId), `res:${machineId}`);
  const [busy, setBusy] = useState<string | null>(null);
  // After an operation: the list is being re-read until it shows the
  // change ('refreshing'), or it never did ('stale'), and says so.
  const [listState, setListState] = useState<'refreshing' | 'stale' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [approval, setApproval] = useState<{
    label: string;
    port: number;
    listener: ListenerApproval;
  } | null>(null);
  const [termLabel, setTermLabel] = useState('shell');
  const [appLabel, setAppLabel] = useState('');
  const [appPort, setAppPort] = useState('');
  const [removing, setRemoving] = useState<'ask' | 'step-up' | 'busy' | null>(null);
  const waiting = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.waiting);

  const machine =
    machines.state === 'ok' ? machines.value.machines.find((m) => m.machine_id === machineId) : undefined;
  const alias = machine?.alias ?? machineId;
  // An open given up because this sign-in ended meanwhile is no error.
  const openAndShow = (r: InventoryItem) =>
    void workspace.open(machineId, alias, r).then(
      () => navigate('/workspace'),
      (e: unknown) => {
        if (!(e instanceof DOMException && e.name === 'AbortError')) throw e;
      },
    );
  const revoked = machine?.status === 'revoked';

  // Removing a machine is final (ADR-0002 §11): the confirmation names it,
  // and the CP wants a recent sign-in, else the step-up comes first.
  async function remove(): Promise<void> {
    setRemoving('busy');
    setError(null);
    try {
      await api.revokeMachine(machineId);
      setRemoving(null);
      navigate('/');
    } catch (e) {
      if (e instanceof ProblemError && e.problem.code === 'reauth_required') {
        setRemoving('step-up');
        return;
      }
      setRemoving(null);
      setError(e instanceof Error ? e.message : 'Failed.');
    }
  }

  async function run(what: string, doc: OperationDoc): Promise<boolean> {
    setBusy(what);
    setError(null);
    try {
      const out = await runOperation(api, signaling, machineId, doc, undefined, { signal: workspace.signal });
      if (out.ok) {
        setListState('refreshing');
        const fresh = await awaitInventory(api, machineId, doc, out.target);
        setListState(fresh ? null : 'stale');
        reload();
        return true;
      }
      const l = doc.kind === 'app.create' ? listenerApproval(out.error) : null;
      if (l !== null && doc.kind === 'app.create')
        setApproval({ label: doc.args.label, port: doc.args.port, listener: l });
      else setError(out.error.message);
      return false;
    } catch (e) {
      setError(
        e instanceof WireError ? 'That value is not allowed.' : e instanceof Error ? e.message : 'Failed.',
      );
      return false;
    } finally {
      setBusy(null);
    }
  }

  const createTerminal = (e: FormEvent) => {
    e.preventDefault();
    void run('terminal', terminalCreate(machineId, termLabel.trim()));
  };
  const publish = (e: FormEvent) => {
    e.preventDefault();
    const port = Number(appPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError('The port must be a number from 1 to 65535.');
      return;
    }
    setApproval(null);
    void run('app', appCreate(machineId, appLabel.trim(), port)).then((ok) => ok && setAppLabel(''));
  };
  const approve = () => {
    if (approval === null) return;
    const uid = approval.listener === 'none' ? 'none' : approval.listener.uid;
    const { label, port } = approval;
    setApproval(null);
    // A new document with a new key (ADR-0004 §4.2).
    void run('app', appCreate(machineId, label, port, uid));
  };

  return (
    <div className="flex flex-col gap-4">
      {waiting > 0 && (
        <p role="status" className="text-sm text-neutral-600">
          Waiting for sign-out clean-up in this browser to finish before opening…
        </p>
      )}
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">{alias}</h1>
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setListState(null);
              reload();
            }}
          >
            Refresh
          </Button>
          {!revoked && removing === null && (
            <Button variant="outline" size="sm" onClick={() => setRemoving('ask')}>
              Remove machine
            </Button>
          )}
        </div>
      </div>
      {revoked && (
        <Alert>
          This machine was removed. Its agent stopped, and it can only come back by enrolling again.
        </Alert>
      )}
      {(removing === 'ask' || removing === 'busy') && (
        <Alert variant="destructive" role="alertdialog" aria-label={`Remove ${alias}`}>
          <p>
            Remove <strong>{alias}</strong>? Its open terminals and apps close now, its agent stops, and this
            cannot be undone: to use it again it must enroll as a new machine.
          </p>
          <div className="mt-2 flex gap-2">
            <Button size="sm" disabled={removing === 'busy'} onClick={() => void remove()}>
              {removing === 'busy' ? 'Removing…' : `Remove ${alias}`}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={removing === 'busy'}
              onClick={() => setRemoving(null)}
            >
              Cancel
            </Button>
          </div>
        </Alert>
      )}
      {removing === 'step-up' && (
        <Alert>
          <p>Removing a machine needs a recent sign-in.</p>
          <Button asChild size="sm" className="mt-2">
            <a href={stepUpUrl(`/machines/${encodeURIComponent(machineId)}`)}>Confirm it is you</a>
          </Button>
        </Alert>
      )}
      {error !== null && <Alert variant="destructive">{error}</Alert>}
      {listState === 'refreshing' && (
        <p role="status" className="text-sm text-neutral-600">
          Refreshing the list…
        </p>
      )}
      {listState === 'stale' && (
        <Alert role="status">
          The machine has not reported this change yet, so the list below may be out of date. Refresh to check
          again.
        </Alert>
      )}
      {res.state === 'loading' && <p className="text-sm text-neutral-600">Loading…</p>}
      {res.state === 'error' && <Alert variant="destructive">{res.message}</Alert>}
      {res.state === 'ok' && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Terminals</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <ul className="divide-y divide-neutral-200" aria-label="Terminals">
                {res.value.resources.filter(isTerminal).map((t) => (
                  <li key={t.ref.id} className="flex items-center justify-between gap-3 py-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{t.label}</span>
                      <Badge variant={t.state === 'running' ? 'success' : 'outline'}>{t.state}</Badge>
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" disabled={t.state !== 'running'} onClick={() => openAndShow(t)}>
                        Open
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy !== null || t.state !== 'running'}
                        onClick={() => void run('stop', terminalStop(t.ref.id))}
                      >
                        Stop
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
              <form className="flex items-end gap-2" onSubmit={createTerminal}>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="term-label">New terminal</Label>
                  <Input
                    id="term-label"
                    value={termLabel}
                    maxLength={64}
                    onChange={(e) => setTermLabel(e.target.value)}
                  />
                </div>
                <Button type="submit" disabled={busy !== null || termLabel.trim() === ''}>
                  {busy === 'terminal' ? 'Creating…' : 'Create terminal'}
                </Button>
              </form>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Apps</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <ul className="divide-y divide-neutral-200" aria-label="Apps">
                {res.value.resources.filter(isApp).map((a) => (
                  <li key={a.ref.id} className="flex items-center justify-between gap-3 py-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{a.label}</span>
                      <span className="text-xs text-neutral-600">
                        {a.upstream.family === 'v6' ? '[::1]' : '127.0.0.1'}:{a.upstream.port}
                      </span>
                      <Badge variant={a.reachability === 'reachable' ? 'success' : 'warning'}>
                        {a.reachability}
                      </Badge>
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" disabled={!a.published} onClick={() => openAndShow(a)}>
                        Open
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy !== null}
                        onClick={() => void run('delete', appDelete(a.ref.id))}
                      >
                        Delete
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
              {approval !== null && (
                <Alert>
                  <p>
                    Port {approval.port} on this machine is served by{' '}
                    {approval.listener === 'none'
                      ? 'no listener the agent can identify (for example a Docker port forward)'
                      : `another user, UID ${approval.listener.uid}${approval.listener.user ? ` (${approval.listener.user})` : ''}`}
                    . Publishing it sends your requests, cookies included, to that program.
                  </p>
                  <div className="mt-2 flex gap-2">
                    <Button size="sm" onClick={approve}>
                      Publish anyway
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => setApproval(null)}>
                      Cancel
                    </Button>
                  </div>
                </Alert>
              )}
              <form className="flex flex-wrap items-end gap-2" onSubmit={publish}>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="app-label">App name</Label>
                  <Input
                    id="app-label"
                    value={appLabel}
                    maxLength={64}
                    onChange={(e) => setAppLabel(e.target.value)}
                  />
                </div>
                <div className="flex w-32 flex-col gap-1">
                  <Label htmlFor="app-port">Loopback port</Label>
                  <Input
                    id="app-port"
                    inputMode="numeric"
                    value={appPort}
                    onChange={(e) => setAppPort(e.target.value)}
                  />
                </div>
                <Button type="submit" disabled={busy !== null || appLabel.trim() === '' || appPort === ''}>
                  {busy === 'app' ? 'Publishing…' : 'Publish app'}
                </Button>
              </form>
            </CardContent>
          </Card>
          {res.value.unknown.length > 0 && (
            <Alert>
              {res.value.unknown.length} resource(s) have not been seen since the machine's state was reset.
            </Alert>
          )}
        </>
      )}
    </div>
  );
}
