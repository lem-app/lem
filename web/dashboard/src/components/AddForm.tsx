// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a machine is added with, on its link's page and in the dialog that shows an install line.

import { CircleNotchIcon, PlusIcon } from '@phosphor-icons/react';
import { useId, useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { FieldError, Input, Label } from '@lem/design-system/react/card';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import {
  freeName,
  LABEL_MAX_BYTES,
  machineNameTaken,
  machineNames,
  nameNotPlain,
  nameTooLong,
} from '@/lib/names';
import { aliasOf } from '@/machine/link';

export interface NewName {
  name: string;
  wrong: string | null;
  setName: (name: string | null) => void;
}

// hostname: what the machine calls itself, offered until the person types another.
export function useNewName(hostname: string | null, first: string | null = null): NewName {
  const { machines } = useInventory();
  const taken = machines.state === 'ok' ? machineNames(machines.value) : [];
  const [typed, setName] = useState(first);
  const name = typed ?? (hostname === null ? '' : freeName(aliasOf(hostname), taken));
  const wrong = nameTooLong(name) ?? nameNotPlain(name) ?? machineNameTaken(name, taken);
  return { name, wrong, setName };
}

export function NameField({ name, wrong, setName, ready }: NewName & { ready: boolean }) {
  const id = useId();
  const said = ready ? wrong : null;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={`${id}-name`}>Name</Label>
      <Input
        id={`${id}-name`}
        value={name}
        maxLength={LABEL_MAX_BYTES}
        disabled={!ready}
        data-arm="add"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        aria-invalid={said !== null}
        aria-describedby={said === null ? undefined : `${id}-wrong`}
        onChange={(e) => setName(e.target.value)}
      />
      {said !== null && <FieldError id={`${id}-wrong`}>{said}</FieldError>}
    </div>
  );
}

export function CodeLine({ code }: { code: string }) {
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <span className="text-[13px] font-medium leading-none text-secondary-foreground">
        Code in its terminal
      </span>
      <span className="font-mono" data-testid="add-code">
        {code}
      </span>
    </div>
  );
}

// ready: it can be pressed. Until then the machine is being added.
export function AddButton({
  name,
  wrong,
  ready,
  action = 'Add',
  size,
  className,
  form,
  onAdd,
}: Omit<NewName, 'setName'> & {
  ready: boolean;
  action?: string;
  size?: 'lg';
  className?: string;
  // The form it is for, where it stands outside of it.
  form?: string;
  onAdd: () => void;
}) {
  const canAdd = ready && wrong === null && name.trim() !== '';
  const { armed, guard, say } = useArming(String(ready), false, 'add');
  return (
    <Button
      type="submit"
      form={form}
      size={size}
      className={className}
      disabled={!canAdd}
      data-arm="add"
      aria-disabled={!armed}
      onClick={guard('add', onAdd)}
    >
      {ready ? (
        say(
          'add',
          <span className="flex items-center justify-center gap-2">
            <PlusIcon aria-hidden="true" />
            {action}
          </span>,
        )
      ) : (
        <>
          <CircleNotchIcon className="animate-spin" aria-hidden="true" />
          Adding…
        </>
      )}
    </Button>
  );
}
