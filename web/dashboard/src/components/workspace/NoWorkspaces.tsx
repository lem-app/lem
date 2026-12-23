// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, PlusIcon } from '@phosphor-icons/react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';

export function NoWorkspaces({ loading }: { loading: boolean }) {
  const { workspace } = useLem();
  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-4"
      data-testid="no-workspaces"
    >
      {loading ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
          Loading…
        </p>
      ) : (
        <>
          <h1 className="text-lg font-semibold tracking-tight">No workspaces</h1>
          <Button onClick={() => void workspace.newWorkspace()}>
            <PlusIcon aria-hidden="true" />
            New workspace
          </Button>
        </>
      )}
    </div>
  );
}
