// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/** Terminals (/terminals): every terminal on every active machine. */

import { PlusIcon } from '@phosphor-icons/react';
import { PageHeader } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { ResourceBrowser } from './ResourceBrowser';

export function TerminalsPage() {
  const dialogs = useDialogs();
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Terminals"
        description="Shells on your machines. They keep running when you close the tab."
        actions={
          <Button onClick={() => dialogs.open({ kind: 'terminal' })}>
            <PlusIcon aria-hidden="true" />
            New terminal
          </Button>
        }
      />
      <ResourceBrowser kind="terminals" />
    </div>
  );
}
