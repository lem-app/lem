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
 * The account menu: the signed-in user as one button (the sidebar's foot:
 * avatar, name and email; the phone's top bar and the sidebar's strip: the
 * avatar alone), opening Settings & security, the Workspaces view's pane
 * style, Focus and Notifications (with `view`), and Sign out, last.
 */

import { CaretUpDownIcon, GearSixIcon, SignOutIcon } from '@phosphor-icons/react';
import { useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { MenuButton, type MenuItem } from '@/components/ui/menu';
import { useViewPrefs } from '@/components/workspace/tiling/view-prefs';
import { navigate } from '@/lib/router';
import { cn } from '@/lib/utils';
import { notifierFor } from '@/runtime/notify';

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? '?';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}

function Avatar({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid size-8 shrink-0 place-items-center rounded-full bg-highlight text-[12px] font-semibold text-foreground',
        className,
      )}
    >
      {initials(name)}
    </span>
  );
}

export function AccountMenu({
  compact = false,
  view = false,
  className,
}: {
  /** The avatar alone. */
  compact?: boolean;
  /** The Workspaces view's pane style, Focus and Notifications too. */
  view?: boolean;
  /** The wrapper's classes (its width in a row; hidden at a width). */
  className?: string;
}) {
  const lem = useLem();
  const { user } = lem.session;
  const [prefs, set] = useViewPrefs();
  const notifier = notifierFor(user.id);
  const notify = useSyncExternalStore(notifier.subscribe, notifier.snapshot);
  const items: MenuItem[] = [
    {
      label: 'Settings & security',
      icon: <GearSixIcon aria-hidden="true" />,
      onSelect: () => navigate('/settings'),
    },
    ...(view
      ? ([
          {
            section: 'Pane style',
            kind: 'radio',
            label: 'Comfortable',
            checked: prefs.style === 'comfortable',
            onSelect: () => set({ style: 'comfortable' }),
          },
          {
            kind: 'radio',
            label: 'Compact',
            checked: prefs.style === 'compact',
            onSelect: () => set({ style: 'compact' }),
          },
          {
            section: '',
            kind: 'checkbox',
            label: 'Focus',
            checked: prefs.focus,
            onSelect: () => set({ focus: !prefs.focus }),
          },
        ] satisfies MenuItem[])
      : []),
    // Notifications as the tab strip's bell has them (NotifyToggle.tsx): the
    // browser's permission asked in this click; none where the browser has none.
    ...(view && notify !== 'unsupported'
      ? ([
          {
            kind: 'checkbox',
            label: 'Notifications',
            checked: notify === 'on',
            disabled: notify === 'blocked',
            title: notify === 'blocked' ? 'Notifications are blocked in this browser' : undefined,
            onSelect: () => {
              if (notify === 'on') notifier.turnOff();
              else void notifier.turnOn();
            },
          },
        ] satisfies MenuItem[])
      : []),
    { section: '', label: 'Sign out', icon: <SignOutIcon aria-hidden="true" />, onSelect: lem.signOut },
  ];
  return (
    <MenuButton
      variant="ghost"
      size={compact ? 'icon-sm' : 'default'}
      align={compact ? 'end' : 'start'}
      wrapClassName={className}
      className={cn(
        !compact &&
          'h-auto w-full min-w-0 justify-start gap-2.5 px-1.5 py-1 text-left font-normal text-foreground',
      )}
      aria-label={`Account menu, ${user.name}`}
      title={user.email ?? user.name}
      menuLabel="Account"
      items={items}
    >
      <Avatar name={user.name} className={cn(compact && 'size-7 text-[11px]')} />
      {!compact && (
        <>
          <span className="flex min-w-0 flex-1 flex-col leading-tight">
            {/* One text, "Name (email)", shown on two lines. */}
            <span className="truncate text-sm font-medium">
              {user.name}
              {user.email !== undefined && <span className="sr-only"> (</span>}
            </span>
            {user.email !== undefined && (
              <span className="truncate text-xs text-muted-foreground">
                {user.email}
                <span className="sr-only">)</span>
              </span>
            )}
          </span>
          <CaretUpDownIcon aria-hidden="true" className="text-muted-foreground" />
        </>
      )}
    </MenuButton>
  );
}
