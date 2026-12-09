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
// nothing more to a screen reader. Its content lays out its own line and
// cut (a flex row, the parts that may give way min-w-0). It stays inside
// the screen when its trigger is near the left edge.

import { useState, type FocusEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** A pointer that hovers: a mouse or a pen, never a touch (a tap is the
 * trigger's own press). */
const hovers = (e: { pointerType: string }) => e.pointerType !== 'touch';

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
  // Its panel closed with the keyboard's focus still here (Escape): it
  // stays away until the focus or the pointer leaves.
  const [wasHidden, setWasHidden] = useState(hidden);
  if (wasHidden !== hidden) {
    setWasHidden(hidden);
    if (!hidden && focused) setDismissed(true);
  }
  return (
    <span
      className={cn('relative inline-flex', className)}
      onPointerEnter={(e) => {
        if (hovers(e)) setOver(true);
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
          className="pointer-events-none absolute left-0 top-full z-50 mt-1.5 flex w-max max-w-[min(20rem,calc(100vw-4rem))] overflow-hidden whitespace-nowrap rounded-md bg-foreground px-2 py-1 text-xs font-normal text-background shadow-sm"
          data-testid={testId}
        >
          {content}
        </span>
      )}
    </span>
  );
}
