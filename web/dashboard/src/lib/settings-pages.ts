// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { SharingSnapshot } from '@/lib/share-store';
import type { LockView } from '@/lock/keeper';

export const SETTINGS_PATH = '/settings';

export type SettingsPageId = 'account' | 'security' | 'lock' | 'sharing' | 'appearance' | 'notifications';

export interface SettingsFacts {
  lock: LockView;
  // On, or on how many of the machines. Null without any.
  lockedOn: string | null;
  sharing: Pick<SharingSnapshot, 'state' | 'owned'>;
  agentView: boolean;
}

export interface SettingsPageEntry {
  id: SettingsPageId;
  name: string;
  group?: 'This browser';
  // Whether the page has something to show. Without it the page has every time.
  has?: (f: SettingsFacts) => boolean;
  // What the phone's list says beside the name.
  glance?: (f: SettingsFacts) => string | null;
}

// A browser that knows a lock keeps the way to unlock it, or to turn it off, where Lock is not offered.
// One machine that is still locked is told of there too.
export function lockShown(view: LockView): boolean {
  return (
    view.offered ||
    view.account ||
    view.state !== 'off' ||
    view.kept === 'loading' ||
    view.kept === 'unreadable' ||
    [...view.machines.values()].some((m) => m.on)
  );
}

// Off is said only of a lock this browser knew: where it knows none, no machine was asked.
function lockGlance({ lock, lockedOn }: SettingsFacts): string | null {
  if (lock.account || lock.kept !== 'known') return null;
  if (lock.state === 'off') return 'Off';
  return lock.state === 'locked' && lock.mayRetire ? null : lockedOn;
}

function sharingGlance({ sharing: { owned } }: SettingsFacts): string | null {
  const n = owned.state === 'ok' ? owned.value.filter((s) => s.state === 'accepted').length : 0;
  return n === 0 ? null : `${n} waiting for you`;
}

export const SETTINGS_PAGES: readonly SettingsPageEntry[] = [
  { id: 'account', name: 'Account' },
  { id: 'security', name: 'Security' },
  { id: 'lock', name: 'Lock', has: (f) => lockShown(f.lock), glance: lockGlance },
  { id: 'sharing', name: 'Sharing', has: (f) => f.sharing.state === 'on', glance: sharingGlance },
  { id: 'appearance', name: 'Appearance', group: 'This browser' },
  { id: 'notifications', name: 'Notifications', group: 'This browser', has: (f) => f.agentView },
];

export function settingsPath(id?: SettingsPageId): string {
  return id === undefined ? SETTINGS_PATH : `${SETTINGS_PATH}/${id}`;
}

export function settingsPageAt(path: string): SettingsPageEntry | undefined {
  return SETTINGS_PAGES.find((p) => settingsPath(p.id) === path);
}
