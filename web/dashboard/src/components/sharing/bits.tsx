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
 * Small parts the sharing screens share: text from another person (Text),
 * the role and state badges, and a person's identity as the control plane
 * knows it.
 */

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

/**
 * Text that came from another person or their identity provider: a React
 * text node only, its control and bidi characters removed (plain), isolated
 * from the text around it (<bdi>: a right-to-left name does not reorder the
 * sentence it sits in), and cut with an ellipsis where it is too long, the
 * whole of it in the title.
 */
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

/** Each role's icon. A Record, so a new role is a compile error here, never
 * an icon that claims more than the role gives. */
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

/** The state as a badge's colour: waiting (amber), active (green), over (grey). */
export function stateVariant(s: ShareItem): 'warning' | 'success' | 'muted' | 'outline' {
  if (s.state === 'accepted') return 'warning';
  if (s.state === 'active') return 'success';
  if (isPending(s)) return 'outline';
  return 'muted';
}

/** Badge text for a state, short. */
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

/**
 * Who a person is, as the control plane knows them: the name, the email
 * their provider verified or, plainly, that there is none, the provider,
 * and how long the account has existed (a new account is said so). On the
 * confirm screen this is the owner's only check on who accepted a link.
 */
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

/** A titled group of rows with its count; nothing when empty. */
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

/**
 * The focus for a dialog that changes its step: the dialog focuses its
 * first control only when it opens (ui/dialog.tsx), and the control that
 * had the focus goes with the step before. Each new step moves the focus
 * to the element the ref is on (a heading with tabIndex -1, or the step's
 * main control), so the step is read out and the keyboard starts there.
 */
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
