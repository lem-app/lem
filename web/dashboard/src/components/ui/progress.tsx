// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// shadcn/ui's Progress (new-york style) without Radix, in Lem's brand tokens.
// The fill's width is set through React's style prop (CSSOM, which
// style-src 'self' allows), never a style attribute in markup.

import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

const fills = {
  default: 'bg-foreground',
  warning: 'bg-amber-500',
  destructive: 'bg-red-600',
} as const;

export function Progress({
  value,
  max = 100,
  tone = 'default',
  className,
  ...props
}: Omit<ComponentProps<'div'>, 'children'> & {
  value: number;
  max?: number;
  tone?: keyof typeof fills;
}) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={Math.min(max, Math.max(0, value))}
      className={cn('relative h-1.5 w-full overflow-hidden rounded-full bg-muted', className)}
      {...props}
    >
      <div
        className={cn('h-full rounded-full transition-[width]', fills[tone])}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}
