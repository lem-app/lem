// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { PlusIcon } from '@phosphor-icons/react';
import { PageHeader } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { useDialogs } from '@/components/dialogs/controller';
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
