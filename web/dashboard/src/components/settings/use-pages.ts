// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useMemo } from 'react';
import { useAgentViewOn, useLock } from '@/app-context';
import { useLockRows } from '@/components/lock/MachineNames';
import { lockBrief } from '@/components/lock/standing';
import { SETTINGS_PAGES, type SettingsFacts, type SettingsPageEntry } from '@/lib/settings-pages';
import { useSharing } from '@/lib/share-store';

export function useSettingsPages(): { pages: readonly SettingsPageEntry[]; facts: SettingsFacts } {
  const lock = useLock();
  const rows = useLockRows();
  const sharing = useSharing();
  const agentView = useAgentViewOn();
  return useMemo(() => {
    const lockedOn = rows.length === 0 ? null : lockBrief(rows);
    const facts = { lock, lockedOn, sharing, agentView };
    return { pages: SETTINGS_PAGES.filter((p) => p.has?.(facts) ?? true), facts };
  }, [lock, rows, sharing, agentView]);
}
