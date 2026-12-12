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

// shadcn/ui's Card, Input, Label, FieldError, Select, Badge, Alert and Skeleton
// (new-york style), in Lem's brand tokens (index.css).

import { cva, type VariantProps } from 'class-variance-authority';
import { CheckCircleIcon, InfoIcon, WarningCircleIcon, WarningIcon, type Icon } from '@phosphor-icons/react';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export function Card({ className, ...props }: ComponentProps<'section'>) {
  return (
    <section
      className={cn(
        'rounded-xl border border-border bg-surface shadow-[0_1px_2px_rgba(12,12,12,0.04)]',
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('flex flex-col gap-1 p-5 pb-3', className)} {...props} />;
}

export function CardTitle({ className, ...props }: ComponentProps<'h2'>) {
  return <h2 className={cn('text-base font-semibold leading-tight tracking-tight', className)} {...props} />;
}

export function CardDescription({ className, ...props }: ComponentProps<'p'>) {
  return <p className={cn('text-sm text-muted-foreground', className)} {...props} />;
}

export function CardContent({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('p-5 pt-0', className)} {...props} />;
}

/** The text size of anything typed into: 16 px below md, as iOS Safari
 * zooms the page into a focused field set any smaller (and leaves it
 * zoomed); 14 px from md. A smaller size at a call site is md: only
 * (fields.test.tsx). */
export const fieldText = 'text-base md:text-sm';

const field = cn(
  'w-full rounded-lg border border-input bg-surface px-3 text-foreground shadow-[inset_0_1px_1px_rgba(12,12,12,0.03)] transition-colors placeholder:text-muted-foreground/70 focus-visible:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 aria-invalid:border-red-300',
  fieldText,
);

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input className={cn('flex h-9 py-1', field, className)} {...props} />;
}

export function Select({ className, ...props }: ComponentProps<'select'>) {
  return <select className={cn('h-9 cursor-pointer pr-8', field, className)} {...props} />;
}

export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return <textarea className={cn('py-2', field, className)} {...props} />;
}

export function Label({ className, ...props }: ComponentProps<'label'>) {
  return (
    <label
      className={cn('text-[13px] font-medium leading-none text-secondary-foreground', className)}
      {...props}
    />
  );
}

/** What is wrong with a field, under it. The field points to it
 * (aria-describedby) and is marked aria-invalid. */
export function FieldError({ className, ...props }: ComponentProps<'p'>) {
  return <p className={cn('text-xs leading-snug text-red-700', className)} {...props} />;
}

const badgeVariants = cva(
  'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-primary-foreground',
        success: 'border-green-200 bg-green-50 text-green-800',
        warning: 'border-amber-200 bg-amber-50 text-amber-800',
        outline: 'border-input bg-surface text-secondary-foreground',
        muted: 'border-transparent bg-muted text-secondary-foreground',
        destructive: 'border-red-200 bg-red-50 text-red-700',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export function Badge({
  className,
  variant,
  ...props
}: ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

type AlertVariant = 'default' | 'destructive' | 'warning' | 'success';

const alertStyle: Record<AlertVariant, string> = {
  default: 'border-border bg-subtle text-foreground [&_svg]:text-secondary-foreground',
  destructive: 'border-red-200 bg-red-50 text-red-900 [&_svg]:text-red-600',
  warning: 'border-amber-300 bg-amber-50 text-amber-950 [&_svg]:text-amber-600',
  success: 'border-green-200 bg-green-50 text-green-950 [&_svg]:text-green-700',
};

const alertIcon: Record<AlertVariant, Icon> = {
  default: InfoIcon,
  destructive: WarningCircleIcon,
  warning: WarningIcon,
  success: CheckCircleIcon,
};

/**
 * A callout. Its role is `alert` when destructive and `status` otherwise,
 * unless the caller gives one. `icon` replaces the variant's icon; null
 * shows none.
 */
export function Alert({
  className,
  variant = 'default',
  icon,
  children,
  ...props
}: ComponentProps<'div'> & { variant?: AlertVariant; icon?: Icon | null }) {
  const Icon = icon === undefined ? alertIcon[variant] : icon;
  return (
    <div
      role={variant === 'destructive' ? 'alert' : 'status'}
      className={cn(
        'flex gap-3 rounded-lg border px-3.5 py-3 text-sm leading-relaxed',
        alertStyle[variant],
        className,
      )}
      {...props}
    >
      {Icon !== null && <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function Skeleton({ className, ...props }: ComponentProps<'div'>) {
  return <div aria-hidden="true" className={cn('animate-pulse rounded-md bg-muted', className)} {...props} />;
}
