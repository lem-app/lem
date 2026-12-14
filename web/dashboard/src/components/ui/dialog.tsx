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

// Native <dialog>, not Radix: style-src 'self' forbids the <style> element Radix's scroll lock
// injects.
// On a coarse pointer the dialog takes the focus, not a field: a focused field raises the keyboard
// over half the dialog.

import { XIcon } from '@phosphor-icons/react';
import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { cn } from '@/lib/utils';
import { coarseNow } from '@/lib/viewport';

const Ids = createContext<{ title: string; description: string }>({ title: '', description: '' });

function show(el: HTMLDialogElement): void {
  if (el.open) return;
  const touch = coarseNow();
  // showModal() focuses an autofocus dialog itself, never a field in it.
  el.toggleAttribute('autofocus', touch);
  if (touch) el.tabIndex = -1;
  else el.removeAttribute('tabindex');
  if (typeof el.showModal === 'function') el.showModal();
  else el.setAttribute('open', '');
  if (touch) {
    el.focus();
    return;
  }
  // React's autoFocus focuses before the dialog is shown, and renders no
  // autofocus attribute for showModal() to honour: data-autofocus does.
  el.querySelector<HTMLElement>('[data-autofocus]')?.focus();
}

function hide(el: HTMLDialogElement): void {
  if (!el.open) return;
  if (typeof el.close === 'function') el.close();
  else el.removeAttribute('open');
}

const sizes = {
  sm: 'md:max-w-sm',
  default: 'md:max-w-lg',
  lg: 'md:max-w-2xl',
} as const;

export function Dialog({
  open,
  onOpenChange,
  children,
  className,
  size = 'default',
  showClose = true,
  dismissOnBackdrop = true,
  ...props
}: Omit<ComponentProps<'dialog'>, 'open' | 'onCancel' | 'onClose' | 'children'> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children?: ReactNode;
  size?: keyof typeof sizes;
  showClose?: boolean;
  dismissOnBackdrop?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();
  // A press that starts inside and ends on the backdrop (selecting text) is not a backdrop click.
  const downOnBackdrop = useRef(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    if (open) show(el);
    else hide(el);
  }, [open]);
  // Closed before unmount, while still in the document, so the focus goes back where it was.
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (el !== null) hide(el);
    };
  }, []);

  return (
    <dialog
      ref={ref}
      // jsdom has no dialog:not([open]) rule.
      hidden={!open}
      aria-labelledby={title}
      aria-describedby={description}
      className={cn(
        'm-auto outline-none max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-hidden rounded-xl border border-border bg-surface p-0 text-foreground shadow-[0_24px_64px_rgba(12,12,12,0.18)] open:flex open:flex-col',
        'max-md:mb-0 max-md:max-h-[calc(100dvh-3rem)] max-md:w-full max-md:max-w-none max-md:rounded-b-none max-md:border-b-0 max-md:pb-[env(safe-area-inset-bottom)]',
        'backdrop:bg-[rgba(12,12,12,0.38)]',
        sizes[size],
        className,
      )}
      onCancel={(e) => {
        e.preventDefault();
        onOpenChange(false);
      }}
      onClose={() => {
        // Closed by the browser itself (Escape pressed twice).
        if (open) onOpenChange(false);
      }}
      onPointerDown={(e) => {
        downOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        // The dialog has no padding of its own: a click on the element
        // itself is a click on the backdrop.
        if (e.target === e.currentTarget && downOnBackdrop.current && dismissOnBackdrop) onOpenChange(false);
        downOnBackdrop.current = false;
      }}
      {...props}
    >
      {open && (
        <Ids.Provider value={{ title, description }}>
          {children}
          {showClose && (
            <button
              type="button"
              aria-label="Close"
              className="absolute top-3.5 right-3.5 grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onOpenChange(false)}
            >
              <XIcon className="size-4" aria-hidden="true" />
            </button>
          )}
        </Ids.Provider>
      )}
    </dialog>
  );
}

export function DialogHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('flex shrink-0 flex-col gap-1 p-5 pr-14 pb-3', className)} {...props} />;
}

export function DialogTitle({ className, ...props }: ComponentProps<'h2'>) {
  const { title } = useContext(Ids);
  return (
    <h2
      id={title}
      className={cn('text-lg font-semibold leading-tight tracking-tight', className)}
      {...props}
    />
  );
}

export function DialogDescription({ className, ...props }: ComponentProps<'p'>) {
  const { description } = useContext(Ids);
  return <p id={description} className={cn('text-sm text-muted-foreground', className)} {...props} />;
}

export function DialogBody({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div className={cn('flex min-h-0 flex-col gap-4 overflow-y-auto px-5 py-2', className)} {...props} />
  );
}

export function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'flex shrink-0 flex-col-reverse gap-2 p-5 pt-4 sm:flex-row sm:items-center sm:justify-end',
        className,
      )}
      {...props}
    />
  );
}
