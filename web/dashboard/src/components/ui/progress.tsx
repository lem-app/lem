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
