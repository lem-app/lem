// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useId } from 'react';
import { FieldError, Input, Label } from '@lem/design-system/react/card';
import { LABEL_MAX_BYTES, nameTooLong } from '@/lib/names';
import type { PasskeyView } from '@/lock/keeper';
import { isLabel, sameLabel, tidyLabel } from '@/lock/label';
import { called } from '@/lock/passkey-kind';

const others = (all: readonly PasskeyView[]) => all.filter((p) => p.state !== 'removed');

// Null for one that can be given, and for none at all: a button that is off says that.
export function nameProblem(typed: string, passkeys: readonly PasskeyView[]): string | null {
  const name = tidyLabel(typed);
  if (name === '') return null;
  const long = nameTooLong(name);
  if (long !== null) return long;
  if (!isLabel(name)) return 'A name cannot have # or hidden characters in it.';
  if (others(passkeys).some((p) => sameLabel(called(p), name))) return 'Another passkey has this name.';
  return null;
}

// What a new passkey is to be called. No focus: on a phone it would raise the keyboard over the button.
export function PasskeyNameField({
  value,
  passkeys,
  disabled,
  onChange,
}: {
  value: string;
  // Those it stands beside.
  passkeys: readonly PasskeyView[];
  disabled: boolean;
  onChange: (typed: string) => void;
}) {
  const id = useId();
  const problem = nameProblem(value, passkeys);
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>Name</Label>
      <Input
        id={id}
        value={value}
        maxLength={LABEL_MAX_BYTES}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={problem !== null}
        aria-describedby={problem === null ? undefined : `${id}-error`}
        onChange={(e) => onChange(e.target.value)}
      />
      {problem !== null && <FieldError id={`${id}-error`}>{problem}</FieldError>}
    </div>
  );
}

export const canBeCalled = (typed: string, passkeys: readonly PasskeyView[]): boolean =>
  tidyLabel(typed) !== '' && nameProblem(typed, passkeys) === null;
