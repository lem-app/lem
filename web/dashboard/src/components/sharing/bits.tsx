// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import {
  CursorClickIcon,
  EyeIcon,
  KeyboardIcon,
  SealCheckIcon,
  WarningIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import { Badge, Card } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import type { ShareItem, ShareRole } from '@/api/types';
import { accountAge, isOver, isPending, plain, ROLE_LABEL } from '@/lib/sharing';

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

export function Group({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  const id = useId();
  if (count === 0) return null;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-base font-semibold tracking-tight">
        {title} <span className="font-normal text-muted-foreground">({count})</span>
      </h2>
      <Rows label={title}>{children}</Rows>
    </section>
  );
}

export function Rows({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Card>
      <ul aria-label={label} className="flex flex-col divide-y divide-border px-4">
        {children}
      </ul>
    </Card>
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
