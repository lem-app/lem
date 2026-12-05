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

// A lem-admin command for the operator to copy and run on the host. The
// control plane quotes every argument, and sends "" instead of a command
// when an argument holds a character a shell could read as code: then the
// reason shows in its place, never something to paste.

import { CommandBox } from '@/components/brand';
import { cn } from '@/lib/utils';
import { CopyButton } from './bits';

export const NO_COMMAND =
  "No command shown: this account's identifiers contain characters a shell could read as code. Run lem-admin by hand, quoting each argument.";

function NoCommand({ className }: { className?: string }) {
  return (
    <p
      className={cn(
        'rounded-lg border border-dashed border-border px-3 py-2 text-xs text-secondary-foreground',
        className,
      )}
    >
      {NO_COMMAND}
    </p>
  );
}

/** A command in a copy box, or the reason there is none. */
export function AdminCommand({ command }: { command: string }) {
  if (command === '') return <NoCommand />;
  return <CommandBox command={command} />;
}

/** The same, compact, for a table cell. */
export function AdminCommandInline({ command }: { command: string }) {
  if (command === '') return <NoCommand className="max-w-72 border-none p-0 whitespace-normal" />;
  return (
    <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
      <span className="max-w-56 truncate" title={command}>
        {command}
      </span>
      <CopyButton text={command} label="Copy the command" />
    </span>
  );
}
