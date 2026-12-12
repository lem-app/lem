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
 * Renaming a terminal, an app or a machine (docs/design/dashboard-workspace.md
 * §3): one field, prefilled with the name and selected, Save and Cancel.
 * Enter saves, Escape cancels; Save is disabled while the name is unchanged
 * or blank. A name another terminal (app) on the machine has, or another of
 * the user's machines, is refused here first, as a courtesy (lib/names.ts);
 * the engine's or the control plane's refusal is shown as it comes. Done,
 * the lists are read again, so every place that names it says the new name,
 * and the dialog closes; the focus goes back to where it was.
 *
 * A terminal or app is renamed by its engine, so not while the machine is
 * offline, nor by an engine known to be older than renaming needs. A
 * machine's name is the control plane's: it is renamed whatever its state,
 * but not once removed.
 */

import { CircleNotchIcon } from '@phosphor-icons/react';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ProblemError } from '@/api/client';
import { resourceRename } from '@/api/operations';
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
import { ENGINE_FEATURES, engineHas, engineUpdateSentence, newerEngineNeeded } from '@/lib/engine-features';
import { useInventory } from '@/lib/inventory';
import {
  LABEL_MAX_BYTES,
  machineNameTaken,
  machineNames,
  nameTaken,
  nameTooLong,
  namesOn,
} from '@/lib/names';
import { machineUp } from '@/lib/resource-status';
import { coarseNow } from '@/lib/viewport';
import type { DialogProps } from './controller';
import { useOperate } from './operate';
import { useLive } from './use-live';

interface RenameFormProps {
  title: string;
  description: ReactNode;
  /** The name now; null while it is not known (the field waits). */
  current: string | null;
  /** Why it cannot be renamed now; the field and Save are disabled. */
  blocked: string | null;
  /** The courtesy check: what the field says when `name` is taken. */
  clash: (name: string) => string | null;
  /** Renames to `name` (trimmed); the error to show, or null when done. */
  save: (name: string) => Promise<string | null>;
  close: () => void;
}

/** The dialog both renames share. */
function RenameForm({ title, description, current, blocked, clash, save, close }: RenameFormProps) {
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useLive();
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const value = typed ?? current ?? '';
  const name = value.trim();
  const unchanged = current !== null && name === current.trim();
  const invalid = busy || unchanged ? null : (nameTooLong(value) ?? clash(value));
  const disabled = busy || blocked !== null || current === null;
  const canSave = !disabled && name !== '' && !unchanged && invalid === null;
  const errorId = `${id}-error`;
  const blockedId = `${id}-blocked`;

  // Prefilled and selected once the name is known: typing replaces it. Not
  // on a touch screen, where the focus would raise the keyboard (ui/dialog).
  const selected = useRef(false);
  useEffect(() => {
    if (current === null || selected.current || field.current === null || coarseNow()) return;
    selected.current = true;
    field.current.focus();
    field.current.select();
  }, [current]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setError(null);
    const refused = await save(name);
    if (!live.current) return;
    if (refused === null) {
      close();
      return;
    }
    setBusy(false);
    setError(refused);
    field.current?.focus();
  };

  const described = [invalid !== null && errorId, blocked !== null && blockedId].filter(Boolean).join(' ');
  return (
    <Dialog open size="sm" onOpenChange={(o) => !o && close()}>
      <form className="contents" onSubmit={(e) => void submit(e)}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-name`}>Name</Label>
            <Input
              ref={field}
              id={`${id}-name`}
              value={value}
              maxLength={LABEL_MAX_BYTES}
              disabled={disabled}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={invalid !== null}
              aria-describedby={described === '' ? undefined : described}
              data-autofocus
              onChange={(e) => {
                setTyped(e.target.value);
                setError(null);
              }}
            />
            {invalid !== null && <FieldError id={errorId}>{invalid}</FieldError>}
          </div>
          {blocked !== null && (
            <p id={blockedId} className="text-xs text-muted-foreground">
              {blocked}
            </p>
          )}
          {error !== null && (
            <Alert variant="destructive" role="alert">
              {error}
            </Alert>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" disabled={!canSave}>
            {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** Rename a terminal or an app: terminal.rename or app.rename, by its engine. */
export function RenameDialog({ request, close }: DialogProps<'rename'>) {
  const { cfg } = useLem();
  const inv = useInventory();
  const operate = useOperate();
  const { machineId, ref } = request;
  const machine = inv.machine(machineId);
  const list = inv.resources[machineId];
  const item =
    list?.state === 'ok'
      ? list.value.resources.find((x) => x.ref.kind === ref.kind && x.ref.id === ref.id)
      : undefined;
  const loaded = inv.machines.state === 'ok' && list?.state === 'ok';
  const noun = ref.kind === 'terminal' ? 'terminal' : 'app';
  const on = machine?.alias ?? 'its machine';

  // Held once known: the name the dialog started from, while the list moves.
  const [held, setHeld] = useState<string | null>(null);
  useEffect(() => {
    if (held === null && item !== undefined) setHeld(item.label);
  }, [held, item]);

  let blocked: string | null = null;
  const need = machine === undefined ? null : newerEngineNeeded('rename', machine.engine_version);
  if (machine === undefined || machine.status === 'revoked') {
    if (inv.machines.state === 'ok') blocked = 'Its machine was removed.';
  } else if (loaded && item === undefined) blocked = `This ${noun} is no longer on ${on}.`;
  else if (!machineUp(machine))
    blocked = `The machine is offline: you can rename this ${noun} once it is back.`;
  else if (need !== null)
    blocked = `Renaming needs Lem Engine ${need} or newer. ${engineUpdateSentence(machine.alias, machine.engine_version, cfg.installCommand)}`;

  const save = async (name: string): Promise<string | null> => {
    const out = await operate(machineId, resourceRename(ref, name));
    if (out.ok) return null;
    // An engine without renames refuses it as not_found (it is told an
    // action it does not know); so does one whose terminal is gone.
    if (out.code === 'not_found')
      return machine !== undefined && engineHas('rename', machine.engine_version)
        ? `This ${noun} is no longer on ${on}.`
        : `${on} did not rename it. Renaming needs Lem Engine ${ENGINE_FEATURES.rename} or newer. ${engineUpdateSentence(on, machine?.engine_version, cfg.installCommand)}`;
    return out.message;
  };

  return (
    <RenameForm
      title={ref.kind === 'terminal' ? 'Rename terminal' : 'Rename app'}
      description={`On ${on}`}
      current={held ?? item?.label ?? null}
      blocked={blocked}
      clash={(name) => nameTaken(ref.kind, name, namesOn(inv, machineId, ref.kind, ref.id))}
      save={save}
      close={close}
    />
  );
}

/** Rename a machine: its alias, kept by the control plane. */
export function RenameMachineDialog({ request, close }: DialogProps<'rename-machine'>) {
  const { api } = useLem();
  const inv = useInventory();
  const { machineId } = request;
  const machine = inv.machine(machineId);
  const machines = inv.machines.state === 'ok' ? inv.machines.value : [];

  const [held, setHeld] = useState<string | null>(null);
  useEffect(() => {
    if (held === null && machine !== undefined) setHeld(machine.alias);
  }, [held, machine]);

  const removed = inv.machines.state === 'ok' && (machine === undefined || machine.status === 'revoked');

  const save = async (name: string): Promise<string | null> => {
    try {
      await api.renameMachine(machineId, name);
    } catch (e) {
      if (e instanceof ProblemError && e.problem.code === 'alias_taken')
        return `You already have a machine named ${name}.`;
      if (e instanceof ProblemError && e.problem.code === 'not_found') return 'This machine was removed.';
      return e instanceof Error ? e.message : 'Failed.';
    }
    await inv.reload();
    return null;
  };

  return (
    <RenameForm
      title="Rename machine"
      description="The name you see it by. Its engine and connections are not affected."
      current={held ?? machine?.alias ?? null}
      blocked={removed ? 'This machine was removed.' : null}
      clash={(name) => machineNameTaken(name, machineNames(machines, machineId))}
      save={save}
      close={close}
    />
  );
}
