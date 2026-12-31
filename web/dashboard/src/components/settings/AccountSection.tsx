// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ShieldCheckIcon } from '@phosphor-icons/react';
import { Card } from '@lem/design-system/react/card';
import { useLem } from '@/app-context';
import { SettingsSection } from '@/components/pages/SettingsSection';
import { initials } from '@/components/shell/AccountMenu';

export function AccountSection({ provider }: { provider: string | null }) {
  const { user } = useLem().session;
  return (
    <SettingsSection title="Account" underPageTitle>
      <Card className="flex items-center gap-4 p-5">
        <span
          aria-hidden="true"
          className="grid size-10 shrink-0 place-items-center rounded-full bg-highlight text-sm font-semibold text-foreground"
        >
          {initials(user.name)}
        </span>
        <dl className="flex min-w-0 flex-1 flex-col gap-0.5 text-sm">
          <dt className="sr-only">Name</dt>
          <dd className="truncate font-medium">{user.name}</dd>
          {user.email !== undefined && (
            <>
              <dt className="sr-only">Email</dt>
              <dd className="truncate text-muted-foreground">{user.email}</dd>
            </>
          )}
          {provider !== null && (
            <>
              <dt className="sr-only">Sign-in provider</dt>
              <dd className="flex items-center gap-1.5 text-muted-foreground">
                <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span>Signed in with {provider}.</span>
              </dd>
            </>
          )}
        </dl>
      </Card>
    </SettingsSection>
  );
}
