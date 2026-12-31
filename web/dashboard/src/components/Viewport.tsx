// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { ReactNode } from 'react';
import { cn } from '@lem/design-system/react/cn';

// The document never scrolls, so no viewport unit Safari sizes past what it shows can make it.
export function Viewport({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className="fixed inset-0 overflow-y-auto overscroll-contain" data-page-scroll="">
      <div className={cn('flex min-h-full flex-col items-center justify-center', className)}>{children}</div>
    </div>
  );
}
