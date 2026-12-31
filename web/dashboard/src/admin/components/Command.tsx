// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The control plane sends "" instead of a command when an argument holds a character a
// shell could read as code: the reason shows then, never something to paste.

import { CommandBox } from '@lem/design-system/react/brand';
import { cn } from '@lem/design-system/react/cn';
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

export function AdminCommand({ command }: { command: string }) {
  if (command === '') return <NoCommand />;
  return <CommandBox command={command} />;
}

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
