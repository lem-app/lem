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

import { BellSimpleIcon, CaretUpDownIcon, GearSixIcon, SignOutIcon } from '@phosphor-icons/react';
import { useLem } from '@/app-context';
import { useUnseen } from '@/components/dialogs/ActivityDialog';
import { useDialogs } from '@/components/dialogs/controller';
import { MenuButton, type MenuItem } from '@/components/ui/menu';
import { useViewPrefs } from '@/components/workspace/tiling/view-prefs';
import { navigate } from '@/lib/router';
import { cn } from '@/lib/utils';

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? '?';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}

function Avatar({ name, dot, className }: { name: string; dot: boolean; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'relative grid size-8 shrink-0 place-items-center rounded-full bg-highlight text-[12px] font-semibold text-foreground',
        className,
      )}
    >
      {initials(name)}
      {dot && (
        <span
          className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-brand ring-2 ring-surface"
          data-testid="account-dot"
        />
      )}
    </span>
  );
}

export function AccountMenu({
  compact = false,
  view = false,
  className,
}: {
  compact?: boolean;
  view?: boolean;
  className?: string;
}) {
  const lem = useLem();
  const { user } = lem.session;
  const [prefs, set] = useViewPrefs();
  const dialogs = useDialogs();
  const unseen = useUnseen();
  const items: MenuItem[] = [
    {
      label: 'Activity',
      icon: <BellSimpleIcon aria-hidden="true" />,
      badge: unseen > 0 ? `${unseen} new` : undefined,
      onSelect: () => dialogs.open({ kind: 'activity' }),
    },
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
      aria-label={`Account menu, ${user.name}${unseen > 0 ? `, ${unseen} new` : ''}`}
      title={user.email ?? user.name}
      menuLabel="Account"
      items={items}
    >
      <Avatar name={user.name} dot={unseen > 0} className={cn(compact && 'size-7 text-[11px]')} />
      {!compact && (
        <>
          <span className="flex min-w-0 flex-1 flex-col leading-tight">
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
