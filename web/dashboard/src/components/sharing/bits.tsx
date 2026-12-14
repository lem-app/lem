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

import {
  CursorClickIcon,
  EyeIcon,
  KeyboardIcon,
  SealCheckIcon,
  WarningIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import type { ShareItem, ShareRole } from '@/api/types';
import { Badge, Card } from '@/components/ui/card';
import { accountAge, isOver, isPending, plain, ROLE_LABEL } from '@/lib/sharing';
import { cn } from '@/lib/utils';

// Another person's text: a React text node only, control and bidi characters removed, isolated in
// <bdi> so a right-to-left name does not reorder the sentence around it.
export function Text({
  value,
  className,
  wrap = false,
}: {
  value: string;
  className?: string;
  wrap?: boolean;
}) {
  const t = plain(value);
  return (
    <bdi
      title={t}
      className={cn(
        wrap ? 'break-words [overflow-wrap:anywhere]' : 'inline-block max-w-full truncate align-bottom',
        className,
      )}
    >
      {t}
    </bdi>
  );
}

// A Record, so a new role is a compile error here, never an icon that claims more than the role
// gives.
export const ROLE_ICON: Record<ShareRole, Icon> = {
  'terminal.viewer': EyeIcon,
  'terminal.typist': KeyboardIcon,
  'app.user': CursorClickIcon,
};

export function RoleBadge({ role, className }: { role: ShareRole; className?: string }) {
  const Icon = ROLE_ICON[role];
  return (
    <Badge variant="outline" className={className}>
      <Icon className="size-3" aria-hidden="true" />
      {ROLE_LABEL[role]}
    </Badge>
  );
}

export function stateVariant(s: ShareItem): 'warning' | 'success' | 'muted' | 'outline' {
  if (s.state === 'accepted') return 'warning';
  if (s.state === 'active') return 'success';
  if (isPending(s)) return 'outline';
  return 'muted';
}

export function stateWord(s: ShareItem): string {
  switch (s.state) {
    case 'invited':
      return 'Invited';
    case 'accepted':
      return 'Accepted';
    case 'active':
      return 'Active';
    default:
      return isOver(s) ? 'Ended' : s.state;
  }
}

// On the confirm screen this is the owner's only check on who accepted a link.
export function Identity({
  name,
  email,
  provider,
  since,
  size = 'default',
}: {
  name: string;
  email?: string;
  provider?: string;
  since?: number;
  size?: 'default' | 'large';
}) {
  const fresh = since !== undefined && Date.now() - since < 7 * 24 * 3600 * 1000;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className={cn('min-w-0 font-semibold', size === 'large' ? 'text-lg leading-snug' : 'text-sm')}>
        <Text value={name} wrap />
      </p>
      <p className="flex min-w-0 items-center gap-1.5 text-sm">
        {email !== undefined ? (
          <>
            <SealCheckIcon className="size-4 shrink-0 text-green-700" aria-hidden="true" />
            <span className="sr-only">Verified email: </span>
            <Text value={email} className="font-medium" />
          </>
        ) : (
          <>
            <WarningIcon className="size-4 shrink-0 text-amber-600" aria-hidden="true" />
            <span className="font-medium text-amber-900">No verified email</span>
          </>
        )}
      </p>
      {(provider !== undefined || since !== undefined) && (
        <p className="text-sm text-muted-foreground">
          {provider !== undefined && (
            <>
              Signed in with <Text value={provider} />
            </>
          )}
          {provider !== undefined && since !== undefined && ' · '}
          {since !== undefined && (
            <span className={cn(fresh && 'font-medium text-amber-900')}>{accountAge(since)}</span>
          )}
        </p>
      )}
    </div>
  );
}

export function Group({
  title,
  count,
  children,
  level = 2,
}: {
  title: string;
  count: number;
  children: ReactNode;
  level?: 2 | 3;
}) {
  const id = useId();
  if (count === 0) return null;
  const H = level === 2 ? 'h2' : 'h3';
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <H id={id} className={level === 2 ? 'text-base font-semibold tracking-tight' : 'text-sm font-semibold'}>
        {title} <span className="font-normal text-muted-foreground">({count})</span>
      </H>
      <Card>
        <ul aria-label={title} className="flex flex-col divide-y divide-border px-4">
          {children}
        </ul>
      </Card>
    </section>
  );
}

export function useStepFocus<T extends HTMLElement>(step: string): RefObject<T | null> {
  const ref = useRef<T>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    ref.current?.focus();
  }, [step]);
  return ref;
}
