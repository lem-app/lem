// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, PlusIcon } from '@phosphor-icons/react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { useWithoutWorkspace } from './sync-status';

function Body() {
  const { workspace, workspaceSync } = useLem();
  switch (useWithoutWorkspace()) {
    case 'loading':
      return (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
          Loading…
        </p>
      );
    case 'failed':
      return (
        <>
          <p role="status" className="text-sm text-muted-foreground">
            Failed to load.
          </p>
          <Button variant="outline" onClick={() => workspaceSync?.tryAgain()}>
            Try again
          </Button>
        </>
      );
    case 'none':
      return (
        <>
          <h1 className="text-lg font-semibold tracking-tight">No workspaces</h1>
          <Button onClick={() => void workspace.newWorkspace()}>
            <PlusIcon aria-hidden="true" />
            New workspace
          </Button>
        </>
      );
    case null:
      return null;
  }
}

export function NoWorkspaces() {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-4"
      data-testid="no-workspaces"
    >
      <Body />
    </div>
  );
}
