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

// shadcn/ui's Dialog API (new-york style) on the native <dialog> element, in
// Lem's brand tokens (index.css). The dashboard is served with
// style-src 'self', so nothing here may inject a <style> element (Radix
// Dialog's react-remove-scroll does): showModal() gives the top layer, the
// focus trap, the inert page behind, Escape and ::backdrop natively, and
// close() hands the focus back to the element that had it.
//
// The children render only while open, so a form inside starts afresh each
// time. Where showModal is missing (jsdom), the open attribute is set instead.
// The element to focus first carries data-autofocus (else the browser
// focuses the first focusable one). On a touch screen (a coarse primary
// pointer) the dialog itself takes the focus instead: a field focused on
// open raises the on-screen keyboard over half the dialog. The dialog is
// named by its title, so a screen reader announces it; the page behind
// stays inert and Escape and the X work as ever. Nothing changes where the
// pointer is fine.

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

/**
 * A modal dialog, named by its DialogTitle. `open` drives showModal() and
 * close(); Escape, the close button and a click on the backdrop call
 * onOpenChange(false), and the caller decides.
 */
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
  /** The X at the top right; on by default. */
  showClose?: boolean;
  /** Whether a click on the backdrop closes it (off while a form has
   * input it would lose); Escape and the X always do. */
  dismissOnBackdrop?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();
  // A press that starts inside and ends on the backdrop (selecting text)
  // is no click on the backdrop.
  const downOnBackdrop = useRef(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    if (open) show(el);
    else hide(el);
  }, [open]);
  // Unmounted while open (its owner went away): closed first, while still
  // in the document, so the focus goes back to where it was.
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (el !== null) hide(el);
    };
  }, []);

  return (
    <dialog
      ref={ref}
      // Closed, it is out of the accessibility tree everywhere (jsdom has
      // no dialog:not([open]) rule).
      hidden={!open}
      aria-labelledby={title}
      aria-describedby={description}
      className={cn(
        // Centred by the user agent (margin: auto); a sheet at the bottom
        // below md. Not displayed while closed (the UA's dialog:not([open])).
        'm-auto outline-none max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-hidden rounded-xl border border-border bg-surface p-0 text-foreground shadow-[0_24px_64px_rgba(12,12,12,0.18)] open:flex open:flex-col',
        'max-md:mb-0 max-md:max-h-[calc(100dvh-3rem)] max-md:w-full max-md:max-w-none max-md:rounded-b-none max-md:border-b-0 max-md:pb-[env(safe-area-inset-bottom)]',
        'backdrop:bg-[rgba(12,12,12,0.38)]',
        sizes[size],
        className,
      )}
      onCancel={(e) => {
        // Escape: the caller closes it (`open` stays the truth).
        e.preventDefault();
        onOpenChange(false);
      }}
      onClose={() => {
        // Closed by the browser itself (Escape pressed twice): say so.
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

/** The part that scrolls when the dialog is taller than the viewport. */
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
