// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// No Radix: its popper writes inline styles, which style-src 'self' forbids.

import { useState, type FocusEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

const hovers = (e: { pointerType: string }) => e.pointerType !== 'touch';

// jsdom may not know the selector.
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
  children: ReactNode;
  hidden?: boolean;
  className?: string;
  testId?: string;
}) {
  const [over, setOver] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const shown = (over || focused) && !dismissed && !hidden;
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
