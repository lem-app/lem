// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { SignOutIcon } from '@phosphor-icons/react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';

/** What can be done about the sign-in of this browser: on its own row, and without one while there is none. */
export function ThisBrowser() {
  const { signOut } = useLem();
  return (
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" onClick={signOut}>
        <SignOutIcon aria-hidden="true" />
        Sign out of this browser
      </Button>
    </div>
  );
}
