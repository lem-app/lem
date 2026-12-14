// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// shadcn/ui's Separator without Radix: decorative unless told otherwise.

import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export function Separator({
  orientation = 'horizontal',
  decorative = true,
  className,
  ...props
}: ComponentProps<'div'> & { orientation?: 'horizontal' | 'vertical'; decorative?: boolean }) {
  return (
    <div
      role={decorative ? 'none' : 'separator'}
      aria-orientation={decorative ? undefined : orientation}
      className={cn(
        'shrink-0 bg-border',
        orientation === 'horizontal' ? 'h-px w-full' : 'h-full w-px',
        className,
      )}
      {...props}
    />
  );
}
