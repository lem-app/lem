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

// No Radix: its popper writes inline styles, which style-src 'self' forbids.
// A clear backdrop takes the closing press, so nothing beneath it acts, a frame's content included.

import { useEffect, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function Popover({
  open,
  onClose,
  align = 'end',
  label,
  className,
  testId,
  backdropTestId,
  children,
}: {
  open: boolean;
  onClose: () => void;
  align?: 'start' | 'end';
  label?: string;
  className?: string;
  testId: string;
  backdropTestId: string;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', key);
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('keydown', key);
      window.removeEventListener('blur', onClose);
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <>
      <div
        className="fixed inset-0 z-30"
        data-testid={backdropTestId}
        // The press stays here: no focus moves, nothing under it acts.
        onPointerDown={(e) => e.preventDefault()}
        onClick={onClose}
      />
      <div
        {...(label === undefined ? {} : { role: 'group', 'aria-label': label })}
        className={cn(
          'absolute top-8 z-40 flex w-56 max-w-[calc(100vw-1rem)] flex-col gap-0.5 rounded-lg border border-border bg-surface p-1 shadow-sm',
          align === 'end' ? 'right-0' : 'left-0',
          className,
        )}
        data-testid={testId}
      >
        {children}
      </div>
    </>
  );
}
