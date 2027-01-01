// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, PlusIcon } from '@phosphor-icons/react';
import { useId, useState, type FormEvent } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert, FieldError, Input, Label } from '@lem/design-system/react/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import { serviceCreate, type ListenerApproval } from '@/api/operations';
import { AllowanceNote } from '@/components/dialogs/AllowanceNote';
import { listenerText, parsePort } from '@/components/dialogs/AppDialog';
import type { DialogProps } from '@/components/dialogs/controller';
import { useOperate } from '@/components/dialogs/operate';
import { useLive } from '@/components/dialogs/use-live';
import { rowName } from '@/components/lock/standing';
import { Text } from '@/components/sharing/bits';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { whyNotNamed } from './names';
import { operateTrouble } from './use-access';

export function AddServiceDialog({ request: { machineId }, close }: DialogProps<'add-service'>) {
  const operate = useOperate();
  const inv = useInventory();
  const live = useLive();
  const [name, setName] = useState('');
  const [port, setPort] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [other, setOther] = useState<ListenerApproval | null>(null);
  const id = useId();
  const machine = inv.machine(machineId);
  const list = inv.resources[machineId];
  const clash = busy ? null : whyNotNamed(name, (list?.state === 'ok' && list.value.services) || []);
  const n = parsePort(port);
  const isBadPort = port !== '' && n === null;
  const { armed, guard, say } = useArming(JSON.stringify(other), other === null);
  if (machine === undefined) return null;

  const add = async (listener?: ListenerApproval) => {
    if (n === null) return;
    setBusy(true);
    setError(null);
    setOther(null);
    const uid = listener === undefined || listener === 'none' ? listener : listener.uid;
    const out = await operate(machineId, serviceCreate(machineId, name, n, uid));
    if (!live.current) return;
    if (out.ok) {
      close();
      return;
    }
    setBusy(false);
    if (out.listener != null) setOther(out.listener);
    else setError(operateTrouble(out));
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name !== '' && clash === null && !busy && other === null) void add();
  };
  return (
    <Dialog open size="sm" onOpenChange={(o) => !o && close()}>
      <form className="contents" onSubmit={submit}>
        <DialogHeader>
          <DialogTitle>Add service</DialogTitle>
          <DialogDescription>
            On <Text value={rowName(machine)} />
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {other !== null ? (
            <Alert variant="warning" role="alert">
              <p className="font-medium">Check who serves port {n}</p>
              <p className="mt-1">
                Port {n} on {rowName(machine)} is served by {listenerText(other)}. Machines with access will
                reach that program.
              </p>
            </Alert>
          ) : (
            <div className="grid grid-cols-[7rem_1fr] gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-port`}>Port</Label>
                <Input
                  id={`${id}-port`}
                  inputMode="numeric"
                  value={port}
                  placeholder="5432"
                  className="font-mono"
                  disabled={busy}
                  aria-invalid={isBadPort}
                  aria-describedby={isBadPort ? `${id}-bad` : undefined}
                  data-autofocus
                  onChange={(e) => setPort(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-name`}>Name</Label>
                <Input
                  id={`${id}-name`}
                  value={name}
                  placeholder="postgres"
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  aria-invalid={clash !== null}
                  aria-describedby={clash !== null ? `${id}-clash` : undefined}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
            </div>
          )}
          {isBadPort && <FieldError id={`${id}-bad`}>The port must be a number from 1 to 65535.</FieldError>}
          {clash !== null && <FieldError id={`${id}-clash`}>{clash}</FieldError>}
          {error !== null && <Alert variant="destructive">{error}</Alert>}
          <AllowanceNote />
        </DialogBody>
        <DialogFooter>
          {other !== null ? (
            <>
              <Button type="button" variant="outline" onClick={() => setOther(null)}>
                Back
              </Button>
              <Button
                type="button"
                data-arm="anyway"
                aria-disabled={!armed}
                onClick={guard('anyway', () => void add(other))}
              >
                {say('anyway', 'Add anyway')}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" onClick={close}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy || name === '' || n === null || clash !== null}>
                {busy ? (
                  <CircleNotchIcon className="animate-spin" aria-hidden="true" />
                ) : (
                  <PlusIcon aria-hidden="true" />
                )}
                Add service
              </Button>
            </>
          )}
        </DialogFooter>
      </form>
    </Dialog>
  );
}
