// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon } from '@phosphor-icons/react';
import { useId, useMemo, useState, type FormEvent } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert, FieldError, Input, Label, Select } from '@lem/design-system/react/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import type { HeldLink } from '@/api/types';
import { useHoldDialog, type DialogProps } from '@/components/dialogs/controller';
import { rowName } from '@/components/lock/standing';
import { Text } from '@/components/sharing/bits';
import { accessOf, type Known, type Lists } from '@/lib/access';
import { setPort } from '@/lib/access-ops';
import { reachRows } from '@/lib/access-view';
import { useInventory } from '@/lib/inventory';
import { useReachName } from './FromOthers';
import { accessTrouble, heldKey, useAccessOps, useKnown, useLists, usePairs } from './use-access';

const MIN_PORT = 1024;
const MAX_PORT = 65535;

function portOf(s: string): number | null {
  const n = /^\d{1,5}$/.test(s.trim()) ? Number(s.trim()) : 0;
  return n >= MIN_PORT && n <= MAX_PORT ? n : null;
}

// What is known to be at a port of the machine already.
function portsAt(k: Known, lists: Lists, at: string): ReadonlySet<number> {
  const list = lists(at);
  const own = [...(list?.resources ?? []), ...(list?.services ?? [])];
  return new Set([
    ...own.flatMap((r) => ('upstream' in r ? [r.upstream.port] : [])),
    ...accessOf(k.lock, at, list).links.flatMap((l) =>
      l.listen === undefined || l.ended === true ? [] : [l.listen.port],
    ),
  ]);
}

export function LocalPortDialog({ request: { machineId, id }, close }: DialogProps<'local-port'>) {
  const known = useKnown();
  const lists = useLists();
  const row = useMemo(
    () => reachRows(known, lists, machineId, true, Date.now()).find((r) => r.link.id === id),
    [known, lists, machineId, id],
  );
  return row === undefined ? null : <Form link={row.link} at={machineId} close={close} />;
}

function Form({ link, at, close }: { link: HeldLink; at: string; close: () => void }) {
  const ops = useAccessOps();
  const known = useKnown();
  const lists = useLists();
  const machine = useInventory().machine(at);
  const pairs = usePairs(useMemo(() => [{ at, link }], [at, link]));
  const name = useReachName(link, pairs.get(heldKey({ at, link })) ?? null);
  const [port, setTyped] = useState(() => {
    const own = lists(link.host.machine)?.services?.find((s) => s.ref.id === link.resource)?.upstream.port;
    const isFree = own !== undefined && portOf(String(own)) !== null && !portsAt(known, lists, at).has(own);
    return isFree ? String(own) : '';
  });
  const [kind, setKind] = useState('tcp');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fieldId = useId();
  useHoldDialog(busy);
  const n = portOf(port);
  const isBad = port.trim().length > 3 && n === null;
  const on = machine === undefined ? 'this machine' : rowName(machine);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (n === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      await setPort(ops, at, link.id, { port: n, kind });
      close();
    } catch (x) {
      setError(accessTrouble(x));
      setBusy(false);
    }
  };
  return (
    <Dialog open size="sm" onOpenChange={(o) => !o && !busy && close()}>
      <form className="contents" onSubmit={(e) => void submit(e)}>
        <DialogHeader>
          <DialogTitle>Local port</DialogTitle>
          <DialogDescription>
            Any program on <Text value={on} /> can reach <Text value={name} />.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="grid grid-cols-[1fr_7rem] gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${fieldId}-port`}>Port</Label>
              <Input
                id={`${fieldId}-port`}
                inputMode="numeric"
                value={port}
                className="font-mono"
                disabled={busy}
                aria-invalid={isBad}
                aria-describedby={isBad ? `${fieldId}-bad` : undefined}
                data-autofocus
                onChange={(e) => setTyped(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${fieldId}-kind`}>Kind</Label>
              <Select
                id={`${fieldId}-kind`}
                value={kind}
                disabled={busy}
                onChange={(e) => setKind(e.target.value)}
              >
                <option value="tcp">TCP</option>
                <option value="http">HTTP</option>
              </Select>
            </div>
          </div>
          {isBad && (
            <FieldError id={`${fieldId}-bad`}>
              The port must be a number from {MIN_PORT} to {MAX_PORT}.
            </FieldError>
          )}
          {error !== null && <Alert variant="destructive">{error}</Alert>}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || n === null}>
            {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
            Turn on
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
