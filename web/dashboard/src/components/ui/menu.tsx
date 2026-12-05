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

// A menu button (the WAI-ARIA menu button pattern), in the spirit of
// shadcn/ui's DropdownMenu but without Radix: the dashboard is served with
// style-src 'self', and Radix's popper writes inline styles. The menu opens
// below its button, at the right; the first item has the focus, the arrow
// keys, Home and End move it, Escape and Tab close it, and so does a press
// outside or the page losing the focus (a click into a frame). Choosing an
// item closes the menu and puts the focus back on the button first, so a
// dialog the item opens hands the focus back there when it closes.

import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** The menu's items, in order. */
function itemsOf(menu: HTMLElement | null): HTMLElement[] {
  return Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
}

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
  /** A second line under the label (why it is disabled, say). */
  description?: string;
  /** Shown, focusable, but does nothing (aria-disabled). */
  disabled?: boolean;
}

export function MenuButton({
  items,
  children,
  menuLabel,
  ...button
}: Omit<ComponentProps<typeof Button>, 'onClick' | 'children'> & {
  items: readonly MenuItem[];
  /** The button's content. */
  children: ReactNode;
  /** The menu's accessible name. */
  menuLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();

  const close = (focus: boolean) => {
    setOpen(false);
    if (focus) trigger.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    itemsOf(menu.current)[0]?.focus();
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t !== null && (menu.current?.contains(t) || trigger.current?.contains(t))) return;
      setOpen(false);
    };
    const onBlur = () => setOpen(false);
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('blur', onBlur);
    };
  }, [open]);

  const onKeyDown = (e: KeyboardEvent) => {
    const els = itemsOf(menu.current);
    const at = els.indexOf(document.activeElement as HTMLElement);
    const move = (i: number) => {
      e.preventDefault();
      els[(i + els.length) % els.length]?.focus();
    };
    switch (e.key) {
      case 'ArrowDown':
        return move(at + 1);
      case 'ArrowUp':
        return move(at - 1);
      case 'Home':
        return move(0);
      case 'End':
        return move(els.length - 1);
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        return close(true);
      case 'Tab':
        return close(false);
    }
  };

  return (
    <span className="relative inline-flex">
      <Button
        ref={trigger}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' || open) return;
          e.preventDefault();
          setOpen(true);
        }}
        {...button}
      >
        {children}
      </Button>
      {open && (
        <div
          ref={menu}
          id={id}
          role="menu"
          aria-label={menuLabel}
          className="absolute top-full right-0 z-30 mt-1 flex min-w-36 flex-col rounded-lg border border-border bg-surface p-1 shadow-[0_8px_24px_rgba(12,12,12,0.14)]"
          onKeyDown={onKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              aria-disabled={item.disabled === true ? true : undefined}
              className={cn(
                'flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-foreground',
                'hover:bg-muted focus-visible:bg-muted focus-visible:outline-none [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground',
                'max-md:min-h-11',
                item.disabled === true && 'cursor-default text-muted-foreground',
              )}
              onClick={() => {
                if (item.disabled === true) return;
                close(true);
                item.onSelect();
              }}
            >
              {item.icon}
              {item.description === undefined ? (
                item.label
              ) : (
                <span className="flex max-w-64 flex-col">
                  {item.label}
                  <span className="font-normal text-muted-foreground">{item.description}</span>
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
