// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// shadcn/ui's Kbd, in Lem's brand tokens: a key or a shortcut.

import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export function Kbd({ className, ...props }: ComponentProps<'kbd'>) {
  return (
    <kbd
      className={cn(
        'inline-flex h-5 min-w-5 items-center justify-center gap-0.5 rounded border border-border bg-subtle px-1 font-sans text-[11px] font-medium text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}

/** A ⌘/Ctrl shortcut as the user names it: "⌘K" on Apple devices, "Ctrl K" elsewhere. */
export function modShortcut(key: string, nav: Pick<Navigator, 'userAgent'> = navigator): string {
  return /Mac|iPhone|iPad|iPod/.test(nav.userAgent) ? `⌘${key}` : `Ctrl ${key}`;
}
