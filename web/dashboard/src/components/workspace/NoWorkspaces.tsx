// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, PlusIcon } from '@phosphor-icons/react';
import { Button } from '@lem/design-system/react/button';
import { useLem } from '@/app-context';
import type { Without } from './sync-status';

function Body({ why }: { why: Without }) {
  const { workspace, workspaceSync } = useLem();
  const again = () => (workspaceSync?.over === true ? location.reload() : workspaceSync?.tryAgain());
  switch (why) {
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
          <Button variant="outline" onClick={again}>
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
  }
}

export function NoWorkspaces({ why }: { why: Without }) {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-4"
      data-testid="no-workspaces"
    >
      <Body why={why} />
    </div>
  );
}
