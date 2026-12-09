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

/**
 * A workspace tab's connection (spec §3), in ConnectionDetails, shared with
 * an own tab's bar (ADR-0014 §7). The dialog closes when its tab does.
 */

import { useEffect, useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { ConnectionDetails } from './ConnectionDetails';
import type { DialogProps } from './controller';

export function ConnectionDialog({ request, close }: DialogProps<'connection'>) {
  const { workspace } = useLem();
  const tab = useSyncExternalStore(workspace.subscribe, () =>
    workspace.snapshot.tabs.find((t) => t.id === request.tabId),
  );
  // Its tab closed (or never was): nothing to show.
  useEffect(() => {
    if (tab === undefined) close();
  }, [tab, close]);
  return tab === undefined ? null : <ConnectionDetails tab={tab} close={close} />;
}
