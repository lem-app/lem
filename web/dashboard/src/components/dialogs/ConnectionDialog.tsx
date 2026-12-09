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

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { keysBack, struckSince } from '@/runtime/focus-guard';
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
  // Opened from a pane whose frame had the keys by D's give: they go back to
  // it, by D's give, once the dialog has closed (ADR-0015 §6), unless it was
  // struck meanwhile (an app grabbing while the dialog was open: V5-S3-1).
  const mark = request.keys?.struck ?? null;
  const id = request.tabId;
  const done = useCallback(() => {
    close();
    if (mark === null) return;
    const framed = () => {
      const t = workspace.snapshot.tabs.find((x) => x.id === id);
      return t !== undefined && t.idle === null ? t : null;
    };
    keysBack(
      () => framed()?.host.el ?? null,
      () => {
        if (!struckSince(id, mark)) framed()?.host.focus();
      },
    );
  }, [close, mark, id, workspace]);
  return tab === undefined ? null : <ConnectionDetails tab={tab} close={done} />;
}
