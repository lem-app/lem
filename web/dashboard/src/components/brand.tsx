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
 * Lem's brand pieces and the small shared UI parts built on them: the
 * wordmark (lem.gg's lem-black.svg as inline SVG, drawn in currentColor, so
 * no SVG file and no style element), status dots, page headings and the
 * copyable command.
 */

import { CheckIcon, CopyIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export function LemLogo({ className, title = 'Lem', ...props }: ComponentProps<'svg'> & { title?: string }) {
  return (
    <svg
      viewBox="0 0 1984 832"
      role="img"
      aria-label={title}
      fill="currentColor"
      className={cn('h-5 w-auto', className)}
      {...props}
    >
      <polygon points="0 832 512 832 512 320 256 320 256 0 0 0 0 832" />
      <polygon points="1088 832 1088 576 832 576 832 512 1088 512 1088 320 832 320 832 256 1088 256 1088 0 576 0 576 832 1088 832" />
      <polygon points="1152 832 1408 832 1408 256 1472 256 1472 832 1664 832 1664 256 1728 256 1728 832 1984 832 1984 0 1152 0 1152 832" />
    </svg>
  );
}

export type Tone = 'green' | 'amber' | 'red' | 'grey';

const dotTone: Record<Tone, string> = {
  green: 'bg-green-600',
  amber: 'bg-amber-500',
  red: 'bg-red-600',
  grey: 'bg-[#a8a296]',
};

/** A status dot; pulse for a state that is changing. */
export function Dot({ tone, pulse = false, className }: { tone: Tone; pulse?: boolean; className?: string }) {
  return (
    <span aria-hidden="true" className={cn('relative inline-flex size-2 shrink-0', className)}>
      {pulse && (
        <span className={cn('absolute inset-0 animate-ping rounded-full opacity-60', dotTone[tone])} />
      )}
      <span className={cn('relative inline-flex size-2 rounded-full', dotTone[tone])} />
    </span>
  );
}

/** A page's title row: heading, a line under it, and actions on the right. */
export function PageHeader({
  title,
  description,
  actions,
  eyebrow,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  eyebrow?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
      <div className="flex min-w-0 flex-col gap-1">
        {eyebrow}
        <h1 className="truncate text-2xl font-semibold tracking-tight">{title}</h1>
        {description !== undefined && <div className="text-sm text-muted-foreground">{description}</div>}
      </div>
      {actions !== undefined && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** A small monospace label, as lem.gg marks its sections. */
export function Eyebrow({ className, ...props }: ComponentProps<'p'>) {
  return (
    <p
      className={cn(
        'font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}

/** A shell command to copy, with a Copy button. */
export function CommandBox({ command, className }: { command: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const code = useRef<HTMLElement>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const copy = () => {
    const done = () => {
      setCopied(true);
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    };
    // Without clipboard access the command is selected, ready to copy.
    const select = () => {
      const el = code.current;
      if (el === null) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    };
    if (navigator.clipboard === undefined) select();
    else navigator.clipboard.writeText(command).then(done, select);
  };
  return (
    <div
      className={cn(
        'flex items-center gap-2 rounded-lg border border-[#2a2826] bg-[#0c0c0c] py-1.5 pl-3.5 pr-1.5 text-[#fcfbf7]',
        className,
      )}
    >
      <span aria-hidden="true" className="select-none font-mono text-sm text-[#8d877b]">
        $
      </span>
      <code
        ref={code}
        className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap py-1 font-mono text-[13px]"
      >
        {command}
      </code>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        className="text-[#d8d3c8] hover:bg-white/10 hover:text-white"
        onClick={copy}
        aria-label={copied ? 'Copied' : 'Copy command'}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
        <span aria-hidden="true">{copied ? 'Copied' : 'Copy'}</span>
      </Button>
    </div>
  );
}

/** What a Mac needs before the install command: Homebrew's tmux and
 * minisign (ADR-0008; the system openssl cannot verify the signature). */
export function MacNote() {
  return (
    <p className="text-xs text-muted-foreground">
      On a Mac (Apple silicon, macOS 15 or later), first run{' '}
      <code className="whitespace-nowrap font-mono text-[13px]">brew install tmux minisign</code>.
    </p>
  );
}
