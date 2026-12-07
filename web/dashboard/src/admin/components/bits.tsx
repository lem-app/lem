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

// The small parts every admin page uses: ids (shortened, linked, copied),
// times (relative and UTC), status badges, key-value lists, sections and
// the page header with Refresh (docs/design/admin.md §4).

import { ArrowClockwiseIcon, CheckIcon, CopyIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Dot } from '@/components/brand';
import { Button } from '@/components/ui/button';
import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
} from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { machinePath, navigate, userPath } from '../router';
import { relative, shortId, utc, utcClock } from '../lib/format';

/** Copies `text`, and says "Copied" for 2 s (to the eye and to a screen reader). */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <button
      type="button"
      className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          if (timer.current !== null) clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 2000);
        });
      }}
    >
      {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      <span aria-live="polite" className="sr-only">
        {copied ? 'Copied' : ''}
      </span>
    </button>
  );
}

/** An internal link that navigates without a reload. */
export function Link({ href, className, children, ...props }: ComponentProps<'a'> & { href: string }) {
  return (
    <a
      href={href}
      className={cn(
        'rounded-sm underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        className,
      )}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        navigate(href);
      }}
      {...props}
    >
      {children}
    </a>
  );
}

/** An id: shortened in monospace (the whole id in its title), linked to its
 * page when `href` is given, with a copy button. "–" for none. */
export function Id({ id, href, full = false }: { id: string; href?: string; full?: boolean }) {
  if (id === '') return <span className="text-muted-foreground">–</span>;
  const text = full ? id : shortId(id);
  return (
    <span className="inline-flex items-center gap-0.5 font-mono text-[13px] whitespace-nowrap">
      {href !== undefined ? (
        <Link href={href} title={id}>
          {text}
        </Link>
      ) : (
        <span title={id}>{text}</span>
      )}
      <CopyButton text={id} label={`Copy ${id}`} />
    </span>
  );
}

/** What stands beside an id: a user's email or a machine's name, as text
 * (its owner's words: never markup), cut short with the whole in its
 * title. Nothing when there is none. */
function Beside({ text }: { text: string }) {
  if (text === '') return null;
  return (
    <span className="inline-block max-w-56 truncate align-bottom text-muted-foreground" title={text}>
      {text}
    </span>
  );
}

/** A user's id, linked to their page, and their email beside it (the
 * operator's decision of 2026-12-06); the id alone when the user has no
 * email or is gone, "–" for none. */
export function UserRef({ id, email, full = false }: { id: string; email: string; full?: boolean }) {
  if (id === '') return <Id id="" />;
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      <Id id={id} href={userPath(id)} full={full} />
      <Beside text={email} />
    </span>
  );
}

/** A machine's id, linked to its page, and its name beside it; the id alone
 * when the machine is gone, "–" for none. */
export function MachineRef({ id, name, full = false }: { id: string; name: string; full?: boolean }) {
  if (id === '') return <Id id="" />;
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      <Id id={id} href={machinePath(id)} full={full} />
      <Beside text={name} />
    </span>
  );
}

/** A time relative to the server's now, the UTC time in its title; "never"
 * (or `none`) when null. */
export function Time({ ms, now, none = 'never' }: { ms: number | null; now: number; none?: string }) {
  if (ms === null) return <span className="text-muted-foreground">{none}</span>;
  return (
    <time dateTime={new Date(ms).toISOString()} title={utc(ms)} className="whitespace-nowrap">
      {relative(ms, now)}
    </time>
  );
}

/** "2 Dec 2026, 09:14:03 UTC (2 d ago)": a detail page's time. */
export function FullTime({ ms, now, none = 'never' }: { ms: number | null; now: number; none?: string }) {
  if (ms === null) return <span className="text-muted-foreground">{none}</span>;
  return (
    <time dateTime={new Date(ms).toISOString()}>
      {utc(ms)} <span className="text-muted-foreground">({relative(ms, now)})</span>
    </time>
  );
}

export function StatusBadge({ status }: { status: string }) {
  switch (status) {
    case 'active':
      return <Badge variant="success">Active</Badge>;
    case 'disabled':
      return <Badge variant="muted">Disabled</Badge>;
    case 'revoked':
      return <Badge variant="muted">Removed</Badge>;
    case 'pending':
      return <Badge variant="warning">Pending</Badge>;
    case 'approved':
      return <Badge variant="outline">Approved</Badge>;
    case 'confirmed':
      return <Badge variant="success">Confirmed</Badge>;
    case 'denied':
      return <Badge variant="destructive">Denied</Badge>;
    case 'expired':
      return <Badge variant="muted">Expired</Badge>;
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}

/** A dot and the word: never the colour alone. */
export function Online({ online }: { online: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <Dot tone={online ? 'green' : 'grey'} />
      {online ? 'Online' : 'Offline'}
    </span>
  );
}

export function KeyValues({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-2.5 text-sm sm:grid-cols-[minmax(8rem,auto)_1fr]">
      {rows.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A titled card: the pages' sections. */
export function Section({
  title,
  description,
  actions,
  children,
  className,
  flush = false,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** No padding around the content: a table fills the card. */
  flush?: boolean;
}) {
  return (
    <Card className={cn('min-w-0', className)}>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle>{title}</CardTitle>
          {description !== undefined && <CardDescription>{description}</CardDescription>}
        </div>
        {actions !== undefined && <div className="flex items-center gap-2">{actions}</div>}
      </CardHeader>
      <CardContent className={cn(flush && 'px-0 pb-0')}>{children}</CardContent>
    </Card>
  );
}

/** The page's title row: heading, a line, "Updated …" and Refresh. */
export function PageTop({
  title,
  description,
  loadedAt,
  loading,
  onRefresh,
  actions,
  back,
}: {
  title: ReactNode;
  description?: ReactNode;
  loadedAt?: number | null;
  loading?: boolean;
  onRefresh?: () => void;
  actions?: ReactNode;
  back?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      {back}
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="truncate text-2xl font-semibold tracking-tight">{title}</h1>
          {description !== undefined && <div className="text-sm text-muted-foreground">{description}</div>}
          {loadedAt !== undefined && loadedAt !== null && (
            <p className="text-xs text-muted-foreground">Updated {utcClock(loadedAt)}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {actions}
          {onRefresh !== undefined && (
            <Button variant="outline" size="sm" onClick={onRefresh} disabled={loading === true}>
              <ArrowClockwiseIcon className={cn(loading === true && 'animate-spin')} />
              Refresh
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/** A text filter that writes to the URL 300 ms after typing stops. */
export function FilterInput({
  value,
  onCommit,
  ...props
}: Omit<ComponentProps<'input'>, 'value' | 'onChange'> & { value: string; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  const commit = useRef(onCommit);
  commit.current = onCommit;
  useEffect(() => setText(value), [value]);
  useEffect(() => {
    if (text.trim() === value) return;
    const t = setTimeout(() => commit.current(text.trim()), 300);
    return () => clearTimeout(t);
  }, [text, value]);
  return <Input value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} {...props} />;
}

/** A number for a tile or table: monospace digits, right where it belongs. */
export function Num({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn('font-mono tabular-nums', className)}>{children}</span>;
}
