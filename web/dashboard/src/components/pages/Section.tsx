// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ArrowRightIcon } from '@phosphor-icons/react';
import { useId, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/card';
import { navigate } from '@/lib/router';
import { cn } from '@/lib/utils';

/** A titled part of a page (a region named by its heading), with an action at the right. */
export function Section({
  title,
  count,
  action,
  children,
  className,
}: {
  title: string;
  /** Shown beside the title when above 0. */
  count?: number;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section className={cn('flex flex-col gap-3', className)} aria-labelledby={id}>
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex items-center gap-2">
          <h2 id={id} className="text-base font-semibold tracking-tight">
            {title}
          </h2>
          {count !== undefined && count > 0 && <Badge variant="muted">{count}</Badge>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** A section's link to the page with all of it. */
export function SeeAll({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Button size="sm" variant="ghost" className="-mr-2" onClick={() => navigate(to)}>
      {children}
      <ArrowRightIcon aria-hidden="true" />
    </Button>
  );
}

/** What a section says when it has nothing to show, with what to do about it. */
export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-dashed border-input px-4 py-3.5 text-sm text-muted-foreground">
      <p>{children}</p>
      {action}
    </div>
  );
}
