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

// A tooltip in the spirit of shadcn/ui's Tooltip, but without Radix: Lem's
// pages are served with style-src 'self', and Radix's popper writes inline
// styles. It hangs below its trigger (the bars it serves are at the top of
// the page). It shows while a mouse or pen is over the trigger, or while the
// trigger has the keyboard's focus; Escape hides it until the pointer or
// the focus leaves. A touch shows none: a tap is the trigger's own press.
// Its words are the trigger's accessible name already, so it describes
// nothing more to a screen reader.

import { useState, type FocusEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** Whether the focus came from the keyboard (jsdom may not know the
 * selector). */
function keyboardFocus(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return false;
  }
}

export function Tooltip({
  content,
  children,
  hidden = false,
  className,
  testId,
}: {
  content: ReactNode;
  /** The trigger. */
  children: ReactNode;
  /** Kept hidden (while the trigger's own panel is open, say). */
  hidden?: boolean;
  className?: string;
  testId?: string;
}) {
  const [over, setOver] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const shown = (over || focused) && !dismissed && !hidden;
  return (
    <span
      className={cn('relative inline-flex', className)}
      onPointerEnter={(e) => {
        if (e.pointerType === 'touch') return;
        setOver(true);
      }}
      onPointerLeave={() => {
        setOver(false);
        setDismissed(false);
      }}
      onFocus={(e: FocusEvent) => setFocused(keyboardFocus(e.target))}
      onBlur={() => {
        setFocused(false);
        setDismissed(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && shown) setDismissed(true);
      }}
    >
      {children}
      {shown && (
        <span
          role="tooltip"
          className="pointer-events-none absolute left-0 top-full z-50 mt-1.5 w-max max-w-[min(20rem,calc(100vw-1rem))] truncate rounded-md bg-foreground px-2 py-1 text-xs font-normal text-background shadow-sm"
          data-testid={testId}
        >
          {content}
        </span>
      )}
    </span>
  );
}
