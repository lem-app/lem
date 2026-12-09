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

/**
 * The not-found page, in lem.gg's 404 look: a beige panel under a faint
 * grid, "4", the globe mark, "4", the title in capitals, and one way out.
 * Drawn with Tailwind classes and inline SVG only: no image file, no style
 * attribute, nothing from another origin (the dashboard's CSP).
 */

import { ArrowRightIcon } from '@phosphor-icons/react';
import type { ComponentProps, ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** lem.gg's globe mark (icon-globe.svg), as inline SVG in the brand's colours. */
export function GlobeMark({ className, ...props }: ComponentProps<'svg'>) {
  return (
    <svg viewBox="0 0 65 65" aria-hidden="true" className={cn('size-6', className)} {...props}>
      <rect width="64.36" height="64.36" className="fill-brand" />
      <g className="fill-foreground">
        <path d="M30.1503 18.0795H34.213H38.2154H42.2178V14.0771H38.2154H34.213H30.1503H26.1479H22.1455V18.0795H26.1479H30.1503Z" />
        <path d="M46.2192 18.0811H42.2168V22.0834H46.2192V18.0811Z" />
        <path d="M34.2127 46.2788H30.15H26.1476H22.1452V42.2161V38.2137H26.1476V34.2113H22.1452V30.1486H26.1476V26.1462H30.15V22.1438H26.1476H22.1452V18.0811H18.0825V22.1438H14.0801V26.1462V30.1486V34.2113V38.2137V42.2161H18.0825V46.2788H22.1452V50.2812H26.1476H30.15H34.2127H38.2151H42.2175V46.2788H38.2151H34.2127Z" />
        <path d="M46.2796 22.1436V26.1459H42.2169V22.1436H38.2145V26.1459H34.2121V30.1483H30.1494V34.2111H34.2121H38.2145V38.2134H42.2169V42.2158V46.2786H46.2796V42.2158H50.282V38.2134V34.2111V30.1483V26.1459V22.1436H46.2796Z" />
      </g>
    </svg>
  );
}

export function NotFoundPage({
  title = 'Page not found',
  children,
  backLabel = 'Back to home',
  onBack,
  className,
}: {
  title?: string;
  /** What was not found, where the page can say (an admin id, say). */
  children?: ReactNode;
  backLabel?: string;
  onBack: () => void;
  className?: string;
}) {
  return (
    <section
      data-testid="not-found"
      className={cn(
        'relative mx-auto flex min-h-[min(30rem,70dvh)] w-full max-w-4xl items-center justify-center overflow-hidden rounded-xl border border-border bg-muted',
        className,
      )}
    >
      {/* The grid lem.gg draws behind its 404, faded at the edges. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_right,var(--color-input)_1px,transparent_1px),linear-gradient(to_bottom,var(--color-input)_1px,transparent_1px)] bg-[size:3rem_3rem] opacity-50 [mask-image:radial-gradient(ellipse_at_center,black_20%,transparent_70%)]"
      />
      <div className="relative flex min-w-0 flex-col items-center px-4 py-12 text-center">
        <p
          aria-hidden="true"
          className="flex items-center gap-[0.04em] text-[88px] font-semibold leading-none tracking-[-0.06em] sm:text-[160px]"
        >
          4
          <GlobeMark className="size-[0.62em] translate-y-[0.02em]" />4
        </p>
        <h1 className="mt-6 text-3xl font-semibold uppercase leading-[0.95] tracking-[-0.035em] sm:text-5xl">
          {title}
        </h1>
        {children !== undefined && (
          <p className="mt-4 max-w-sm text-sm text-secondary-foreground [overflow-wrap:anywhere]">
            {children}
          </p>
        )}
        <Button size="lg" className="mt-8 h-12 w-full sm:w-auto" onClick={onBack}>
          {backLabel}
          <ArrowRightIcon weight="bold" aria-hidden="true" />
        </Button>
      </div>
    </section>
  );
}
