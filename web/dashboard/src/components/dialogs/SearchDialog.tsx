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

/** Search every app, terminal and machine (spec §3; ⌘K / Ctrl+K). Placeholder. */

import { Dialog, DialogBody, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { DialogProps } from './controller';

export function SearchDialog({ close }: DialogProps<'search'>) {
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>Search</DialogTitle>
      </DialogHeader>
      <DialogBody className="pb-5">
        <p className="text-sm text-muted-foreground">Coming soon.</p>
      </DialogBody>
    </Dialog>
  );
}
