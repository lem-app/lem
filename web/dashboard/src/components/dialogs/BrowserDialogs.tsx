// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { BrowsersIcon } from '@phosphor-icons/react';
import { useEffect, useId, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useLem } from '@/app-context';
import { CommandBox } from '@/components/brand';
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
import { JOIN_TEXT, JoinFlow, joinOriginText, LINK_TEXT, type JoinState } from '@/device/link';
import { useDialogs, type DialogProps } from './controller';
import { Pending, useFingerprint, useFlow, useFlowState } from './LinkMachineDialog';

export function AddBrowserButton() {
  const dialogs = useDialogs();
  return (
    <Button variant="outline" size="sm" onClick={() => dialogs.open({ kind: 'add-browser' })}>
      <BrowsersIcon aria-hidden="true" />
      Add browser
    </Button>
  );
}

// This browser shows a one-time link; the browser to add takes it, and is added only once the
// person here has seen its fingerprint and said so.
export function AddBrowserDialog({ close }: DialogProps<'add-browser'>) {
  const { workspace } = useLem();
  const device = workspace.device ?? null;
  const [round, setRound] = useState(0);
  const flow = useFlow(device, round, { kind: 'browser' });
  const state = useFlowState(flow);
  const again = () => setRound((n) => n + 1);
  const ended = state.s === 'expired' || state.s === 'bad' || state.s === 'failed';

  return (
    <Dialog open size="sm" onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>Add browser</DialogTitle>
        <DialogDescription>
          {state.s === 'added'
            ? 'Done.'
            : 'In the other browser, sign in to Lem, choose Use another browser and paste this link. It works once, for 10 minutes.'}
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        {device === null ? (
          <Alert variant="destructive">This page can&apos;t add browsers.</Alert>
        ) : (
          <>
            {state.s === 'opening' && <Pending>Making a link…</Pending>}
            {state.s === 'waiting' && (
              <>
                <CommandBox command={state.token} prompt={false} copyLabel="Copy link" />
                <Pending>Waiting for the other browser…</Pending>
              </>
            )}
            {(state.s === 'confirm' || state.s === 'adding' || state.s === 'added') && (
              <div className="flex flex-col gap-1 text-sm" role="status" data-testid="new-browser">
                <p>
                  <span className="text-muted-foreground">Browser: </span>
                  <span className="font-medium">{state.name}</span>
                </p>
                <p>
                  <span className="text-muted-foreground">Fingerprint: </span>
                  <span className="font-mono">{state.fingerprint}</span>
                </p>
                {state.s === 'confirm' && <p>Check that the other browser shows the same fingerprint.</p>}
                {state.s === 'added' && <p>Added.</p>}
              </div>
            )}
            {state.s === 'adding' && <Pending>Adding…</Pending>}
            {state.s === 'expired' && <Alert role="status">This link expired.</Alert>}
            {state.s === 'bad' && <Alert variant="destructive">{LINK_TEXT.badBrowser}</Alert>}
            {state.s === 'failed' && <Alert variant="destructive">{state.text}</Alert>}
          </>
        )}
      </DialogBody>
      <DialogFooter>
        {ended && (
          <Button variant="outline" onClick={again}>
            New link
          </Button>
        )}
        {state.s === 'confirm' && flow !== null && (
          <Button onClick={() => void flow.confirm()}>Add browser</Button>
        )}
        <Button variant={state.s === 'added' ? 'default' : 'outline'} onClick={close}>
          {state.s === 'added' ? 'Done' : 'Close'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

const IDLE: JoinState = { s: 'idle' };
const noop = () => () => {};

// This browser asks to be added by one the account already uses, with the link that one shows.
export function JoinBrowserDialog({ request, close }: DialogProps<'join-browser'>) {
  const { api, workspace } = useLem();
  const device = workspace.device ?? null;
  const fingerprint = useFingerprint(device);
  const id = useId();
  const [text, setText] = useState('');
  const [flow, setFlow] = useState<JoinFlow | null>(null);
  const state = useSyncExternalStore(flow === null ? noop : (fn) => flow.subscribe(fn), () =>
    flow === null ? IDLE : flow.snapshot,
  );
  useEffect(() => () => flow?.stop(), [flow]);

  // Added: every pane waiting for a machine this browser now trusts connects.
  useEffect(() => {
    if (state.s !== 'joined' || device === null) return;
    void device.allPins().then((pins) => {
      for (const m of pins.keys()) workspace.linked(m);
      if (request.machineId !== undefined) workspace.linked(request.machineId);
      close();
    });
  }, [state.s, device, workspace, request.machineId, close]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (device === null) return;
    const f = new JoinFlow(api, device);
    setFlow(f);
    void f.start(text);
  };
  const busy = state.s === 'sending' || state.s === 'waiting' || state.s === 'joined';
  const error =
    state.s === 'invalid' ||
    state.s === 'used' ||
    state.s === 'expired' ||
    state.s === 'bad' ||
    state.s === 'failed' ||
    state.s === 'set-up'
      ? JOIN_TEXT[state.s]
      : state.s === 'origin'
        ? joinOriginText(state.theirs, state.here)
        : null;

  return (
    <Dialog open size="sm" onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>Use another browser</DialogTitle>
        <DialogDescription>
          In a browser you already use with Lem, open Settings, choose Add browser and paste its link here.
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="contents">
        <DialogBody>
          {device === null ? (
            <Alert variant="destructive">This page can&apos;t be added.</Alert>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-link`}>Link</Label>
                <Input
                  id={`${id}-link`}
                  value={text}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => setText(e.target.value)}
                />
              </div>
              {state.s === 'sending' && <Pending>Sending…</Pending>}
              {state.s === 'waiting' && (
                <>
                  <p className="text-sm" data-testid="this-browser">
                    <span className="text-muted-foreground">This browser: </span>
                    <span className="font-medium">{device.name}</span>
                    {fingerprint !== null && (
                      <>
                        {' · '}
                        <span className="font-mono">{fingerprint}</span>
                      </>
                    )}
                  </p>
                  <Pending>Waiting for the other browser to add this one…</Pending>
                </>
              )}
              {error !== null && <Alert variant="destructive">{error}</Alert>}
            </>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>
            Close
          </Button>
          {device !== null && (
            <Button type="submit" disabled={busy || text.trim() === ''}>
              Add this browser
            </Button>
          )}
        </DialogFooter>
      </form>
    </Dialog>
  );
}
