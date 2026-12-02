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

import {
  AppWindow,
  ArrowLeft,
  CircleStop,
  LoaderCircle,
  Plus,
  RefreshCw,
  ServerOff,
  SquareTerminal,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLem } from '@/app-context';
import { appDelete, awaitInventory, runOperation, terminalStop } from '@/api/operations';
import type { AppItem, InventoryItem, OperationDoc, TerminalItem } from '@/api/types';
import { WireError } from '@/api/wire';
import { Dot, PageHeader } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { MachineStatus } from '@/components/MachineRows';
import { REACHABILITY, TERMINAL_TONE } from '@/components/ResourceCard';
import { Button } from '@/components/ui/button';
import {
  Alert,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
} from '@/components/ui/card';
import { useInventory } from '@/lib/inventory';
import { navigate } from '@/lib/router';
import { openInWorkbench } from '@/lib/workbench';

const isTerminal = (r: InventoryItem): r is TerminalItem => r.ref.kind === 'terminal';
const isApp = (r: InventoryItem): r is AppItem => r.ref.kind === 'app';

export function MachineView({ machineId }: { machineId: string }) {
  const { api, signaling, workspace } = useLem();
  const inv = useInventory();
  const dialogs = useDialogs();
  const res = inv.resources[machineId];
  const [busy, setBusy] = useState<string | null>(null);
  // After an operation: the list is being re-read until it shows the
  // change ('refreshing'), or it never did ('stale'), and says so.
  const [listState, setListState] = useState<'refreshing' | 'stale' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<'ask' | 'busy' | null>(null);
  // Stopping a terminal or deleting an app asks first, one at a time; a
  // cancelled question hands the focus back to the button that asked it.
  const [asking, setAsking] = useState<string | null>(null);
  const focusBack = useRef<string | null>(null);
  const cancelAsk = () => {
    focusBack.current = asking;
    setAsking(null);
  };
  const askRef = (id: string) => (el: HTMLButtonElement | null) => {
    if (el !== null && focusBack.current === id) {
      focusBack.current = null;
      el.focus();
    }
  };
  const waiting = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.waiting);

  const machine = inv.machine(machineId);
  const alias = machine?.alias ?? machineId;
  const openAndShow = (r: InventoryItem) =>
    void openInWorkbench(workspace, { machine_id: machineId, alias }, r);
  const revoked = machine?.status === 'revoked';
  // Not in the list: perhaps enrolled since it was read. It is read once
  // more before the page says there is no such machine.
  const [lookedUp, setLookedUp] = useState(false);
  const listed = inv.machines.state === 'ok';
  const { reload } = inv;
  useEffect(() => {
    if (!listed || machine !== undefined || lookedUp) return;
    let live = true;
    void reload().finally(() => live && setLookedUp(true));
    return () => {
      live = false;
    };
  }, [listed, machine, lookedUp, reload]);
  const unknown = listed && machine === undefined && lookedUp;

  // Removing a machine is final (ADR-0002 §11): the confirmation names it.
  // A live session suffices (ADR-0007 §3.3): containment stays one click away.
  async function remove(): Promise<void> {
    setRemoving('busy');
    setError(null);
    try {
      await api.revokeMachine(machineId);
      setRemoving(null);
      void inv.reload();
      navigate('/machines');
    } catch (e) {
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
        await inv.reloadMachine(machineId);
        return true;
      }
      setError(out.error.message);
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

  const terminals = res?.state === 'ok' ? res.value.resources.filter(isTerminal) : [];
  const apps = res?.state === 'ok' ? res.value.resources.filter(isApp) : [];
  const loading = !revoked && !unknown && (res === undefined || res.state === 'loading');

  return (
    <div className="flex flex-col gap-6">
      {waiting > 0 && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          Waiting for sign-out clean-up in this browser to finish before opening…
        </p>
      )}
      <div className="flex flex-col gap-3">
        <a
          href="/machines"
          className="inline-flex items-center gap-1.5 self-start rounded-md text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(e) => {
            e.preventDefault();
            navigate('/machines');
          }}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Machines
        </a>
        <PageHeader
          title={alias}
          description={machine !== undefined ? <MachineStatus m={machine} className="text-sm" /> : undefined}
          actions={
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setListState(null);
                  void inv.reload();
                }}
              >
                <RefreshCw aria-hidden="true" />
                Refresh
              </Button>
              {!revoked && !unknown && removing === null && (
                <Button variant="destructive-outline" size="sm" onClick={() => setRemoving('ask')}>
                  <Trash2 aria-hidden="true" />
                  Remove machine
                </Button>
              )}
            </>
          }
        />
      </div>
      {revoked && (
        <Alert icon={ServerOff}>
          This machine was removed. Its agent stopped, and it can only come back by enrolling again.
        </Alert>
      )}
      {unknown && <Alert variant="destructive">There is no such machine in your account.</Alert>}
      {(removing === 'ask' || removing === 'busy') && (
        <Alert variant="destructive" icon={Trash2} role="alertdialog" aria-label={`Remove ${alias}`}>
          <p className="font-medium">
            Remove <strong>{alias}</strong>?
          </p>
          <p className="mt-1">
            Its open terminals and apps close now, its agent stops, and this cannot be undone: to use it again
            it must enroll as a new machine.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="destructive"
              disabled={removing === 'busy'}
              onClick={() => void remove()}
            >
              {removing === 'busy' && <LoaderCircle className="animate-spin" aria-hidden="true" />}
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
      {error !== null && <Alert variant="destructive">{error}</Alert>}
      {listState === 'refreshing' && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          Refreshing the list…
        </p>
      )}
      {listState === 'stale' && (
        <Alert role="status">
          The machine has not reported this change yet, so the list below may be out of date. Refresh to check
          again.
        </Alert>
      )}
      {loading && (
        <div className="grid gap-6 lg:grid-cols-2" role="status" aria-label="Loading">
          <Skeleton className="h-56 rounded-xl" />
          <Skeleton className="h-56 rounded-xl" />
        </div>
      )}
      {res?.state === 'error' && (
        <Alert variant="destructive">
          <p>{res.message}</p>
          <Button
            size="xs"
            variant="destructive-outline"
            className="mt-2"
            onClick={() => void inv.reloadMachine(machineId)}
          >
            Try again
          </Button>
        </Alert>
      )}
      {res?.state === 'ok' && (
        <>
          <div className="grid items-start gap-6 lg:grid-cols-2">
            <Card>
              <SectionHeader
                icon={SquareTerminal}
                title="Terminals"
                count={terminals.length}
                hint="Shells on this machine. They keep running when you close the tab."
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => dialogs.open({ kind: 'terminal', machineId })}
                  >
                    <Plus aria-hidden="true" />
                    New terminal
                  </Button>
                }
              />
              <CardContent className="flex flex-col gap-4">
                <ul className="flex flex-col divide-y divide-border" aria-label="Terminals">
                  {terminals.map((t) => (
                    <li key={t.ref.id} className="flex flex-col gap-2.5 py-2.5 first:pt-0">
                      <div className="flex items-center gap-3">
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate font-medium">{t.label}</span>
                          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                            <Dot
                              tone={TERMINAL_TONE[t.state]}
                              pulse={t.state === 'starting' || t.state === 'stopping'}
                            />
                            <span className="capitalize">{t.state}</span>
                          </span>
                        </span>
                        <div className="flex shrink-0 gap-1.5">
                          <Button size="sm" disabled={t.state !== 'running'} onClick={() => openAndShow(t)}>
                            Open
                          </Button>
                          {asking !== t.ref.id && (
                            <Button
                              ref={askRef(t.ref.id)}
                              size="sm"
                              variant="ghost"
                              disabled={busy !== null || t.state !== 'running'}
                              onClick={() => setAsking(t.ref.id)}
                            >
                              Stop
                            </Button>
                          )}
                        </div>
                      </div>
                      {asking === t.ref.id && (
                        <Confirm
                          name={`Stop ${t.label}`}
                          icon={CircleStop}
                          question={
                            <>
                              Stop the terminal <strong>{t.label}</strong>?
                            </>
                          }
                          disabled={busy !== null || t.state !== 'running'}
                          onConfirm={() => {
                            setAsking(null);
                            void run('stop', terminalStop(t.ref.id));
                          }}
                          onCancel={cancelAsk}
                        >
                          The programs running in it end and its open tabs close. This cannot be undone.
                        </Confirm>
                      )}
                    </li>
                  ))}
                </ul>
                {terminals.length === 0 && <p className="text-sm text-muted-foreground">No terminals yet.</p>}
              </CardContent>
            </Card>
            <Card>
              <SectionHeader
                icon={AppWindow}
                title="Apps"
                count={apps.length}
                hint="Web apps listening on this machine's loopback, each opened on its own isolated origin."
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => dialogs.open({ kind: 'app', machineId })}
                  >
                    <Plus aria-hidden="true" />
                    Connect app
                  </Button>
                }
              />
              <CardContent className="flex flex-col gap-4">
                <ul className="flex flex-col divide-y divide-border" aria-label="Apps">
                  {apps.map((a) => (
                    <li key={a.ref.id} className="flex flex-col gap-2.5 py-2.5 first:pt-0">
                      <div className="flex items-center gap-3">
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate font-medium">{a.label}</span>
                          <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                            <code className="font-mono">
                              {a.upstream.family === 'v6' ? '[::1]' : '127.0.0.1'}:{a.upstream.port}
                            </code>
                            <span aria-hidden="true">·</span>
                            <Dot tone={a.reachability === 'reachable' ? 'green' : 'amber'} />
                            <span>{REACHABILITY[a.reachability]}</span>
                          </span>
                        </span>
                        <div className="flex shrink-0 gap-1.5">
                          <Button size="sm" disabled={!a.published} onClick={() => openAndShow(a)}>
                            Open
                          </Button>
                          {asking !== a.ref.id && (
                            <Button
                              ref={askRef(a.ref.id)}
                              size="sm"
                              variant="ghost"
                              disabled={busy !== null}
                              onClick={() => setAsking(a.ref.id)}
                            >
                              Delete
                            </Button>
                          )}
                        </div>
                      </div>
                      {asking === a.ref.id && (
                        <Confirm
                          name={`Delete ${a.label}`}
                          icon={Trash2}
                          question={
                            <>
                              Delete the app <strong>{a.label}</strong>?
                            </>
                          }
                          disabled={busy !== null}
                          onConfirm={() => {
                            setAsking(null);
                            void run('delete', appDelete(a.ref.id));
                          }}
                          onCancel={cancelAsk}
                        >
                          It is no longer published and its open tabs close. The program on port{' '}
                          {a.upstream.port} keeps running, and you can publish it again.
                        </Confirm>
                      )}
                    </li>
                  ))}
                </ul>
                {apps.length === 0 && <p className="text-sm text-muted-foreground">No apps connected yet.</p>}
              </CardContent>
            </Card>
          </div>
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

/**
 * The "are you sure" for one row, in the style of "Remove machine": it names
 * the thing and what happens. Cancel has the focus, and Escape cancels.
 */
function Confirm({
  name,
  icon,
  question,
  disabled,
  onConfirm,
  onCancel,
  children,
}: {
  name: string;
  icon: LucideIcon;
  question: ReactNode;
  disabled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <Alert
      variant="destructive"
      icon={icon}
      role="alertdialog"
      aria-label={name}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      <p className="font-medium">{question}</p>
      <p className="mt-1">{children}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" variant="destructive" disabled={disabled} onClick={onConfirm}>
          {name}
        </Button>
        <Button size="sm" variant="outline" autoFocus onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Alert>
  );
}

function SectionHeader({
  icon: Icon,
  title,
  count,
  hint,
  action,
}: {
  icon: LucideIcon;
  title: string;
  count: number;
  hint: string;
  action?: ReactNode;
}) {
  return (
    <CardHeader className="flex-row items-start gap-3">
      <span
        aria-hidden="true"
        className="grid size-8 shrink-0 place-items-center rounded-lg border border-border bg-subtle text-secondary-foreground"
      >
        <Icon className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <CardTitle className="flex items-center gap-2">
          {title}
          {count > 0 && <Badge variant="muted">{count}</Badge>}
        </CardTitle>
        <CardDescription className="text-xs">{hint}</CardDescription>
      </div>
      {action}
    </CardHeader>
  );
}
