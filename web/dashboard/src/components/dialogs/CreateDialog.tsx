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

/** Create: what to make. Each choice leads to its own dialog, or the enroll page. */

import {
  AppWindowIcon,
  CaretRightIcon,
  HardDrivesIcon,
  TerminalWindowIcon,
  type Icon,
} from '@phosphor-icons/react';
import { Dialog, DialogBody, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { navigate } from '@/lib/router';
import { useDialogs, type DialogProps } from './controller';

function Choice({
  icon: Icon,
  title,
  hint,
  onClick,
}: {
  icon: Icon;
  title: string;
  hint: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="group flex w-full cursor-pointer items-center gap-3.5 rounded-xl border border-border bg-surface p-3.5 text-left transition-colors hover:border-input hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={onClick}
    >
      <span
        aria-hidden="true"
        className="grid size-10 shrink-0 place-items-center rounded-lg border border-border bg-subtle text-secondary-foreground"
      >
        <Icon className="size-[18px]" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">{title}</span>
        <span className="text-xs text-muted-foreground">{hint}</span>
      </span>
      <CaretRightIcon
        className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
        aria-hidden="true"
      />
    </button>
  );
}

export function CreateDialog({ close }: DialogProps<'create'>) {
  const dialogs = useDialogs();
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>Create</DialogTitle>
        <DialogDescription>Choose what to add. You pick the machine next.</DialogDescription>
      </DialogHeader>
      <DialogBody className="gap-2 pb-5">
        <Choice
          icon={TerminalWindowIcon}
          title="New terminal"
          hint="A shell on one of your machines that keeps running when you close it."
          onClick={() => dialogs.open({ kind: 'terminal' })}
        />
        <Choice
          icon={AppWindowIcon}
          title="Connect an app"
          hint="A web app already running on one of your machines."
          onClick={() => dialogs.open({ kind: 'app' })}
        />
        <Choice
          icon={HardDrivesIcon}
          title="Connect a machine"
          hint="Install Lem Engine on a Linux machine or a Mac."
          onClick={() => {
            close();
            navigate('/enroll');
          }}
        />
      </DialogBody>
    </Dialog>
  );
}
