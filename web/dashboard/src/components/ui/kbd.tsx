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
