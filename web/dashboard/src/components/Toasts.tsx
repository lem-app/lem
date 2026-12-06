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

/** The shell's notes (lib/toasts.ts): bottom right (full width on a phone),
 * over the page, read out politely; each with its action and Dismiss. */

import { XIcon } from '@phosphor-icons/react';
import { useContext } from 'react';
import { Button } from '@/components/ui/button';
import { ToastContext, useToasts } from '@/lib/toasts';
import { cn } from '@/lib/utils';

export function Toasts() {
  const list = useToasts();
  const store = useContext(ToastContext);
  return (
    <div
      role="region"
      aria-label="Notifications"
      aria-live="polite"
      aria-relevant="additions text"
      className="pointer-events-none fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+0.75rem)] z-50 flex flex-col items-end gap-2 md:inset-x-auto md:right-6 md:bottom-6 md:w-96"
      data-testid="toasts"
    >
      {list.map((t) => (
        <div
          key={t.id}
          className={cn(
            'pointer-events-auto flex w-full items-center gap-2 rounded-xl border p-2 pl-4 text-sm shadow-[0_12px_32px_rgba(12,12,12,0.16)]',
            t.tone === 'warning'
              ? 'border-amber-300 bg-amber-50 text-amber-950'
              : 'border-border bg-surface text-foreground',
          )}
          data-testid="toast"
        >
          <p className="min-w-0 flex-1 py-1 [overflow-wrap:anywhere]">{t.text}</p>
          {t.action !== undefined && (
            <Button
              size="sm"
              variant="outline"
              className="shrink-0 max-md:h-11"
              onClick={() => {
                t.action?.run();
                store?.dismiss(t.id);
              }}
            >
              {t.action.label}
            </Button>
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            className="shrink-0 max-md:size-11"
            aria-label="Dismiss"
            onClick={() => store?.dismiss(t.id)}
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      ))}
    </div>
  );
}
