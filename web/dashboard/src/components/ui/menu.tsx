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
// style-src 'self', and Radix's popper writes inline styles. The first item
// has the focus, the arrow keys, Home and End move it, Escape and Tab close
// it, and so does a press outside or the page losing the focus (a click
// into a frame). Choosing an item closes the menu and puts the focus back on
// the button first, so a dialog the item opens hands the focus back there
// when it closes.
//
// The open menu is in the top layer (a manual popover, as the dialogs'
// showModal is), so no ancestor's overflow clips it and nothing of the page
// paints over it: a pane's header clipped it and the frame slots painted
// over it (the field report: the More menu could not be seen). It stays
// right after its button in the document, so the Tab order and the events'
// path are what they were. It is placed from the button's rectangle: below
// it at its right edge, above it when there is more room there, moved left
// or right to stay in the window, its height capped to the room there is
// (it scrolls then).
//
// Where the browser has no popover (Safari before 17, Chrome before 114,
// Firefox before 125; jsdom) the open menu is drawn in a portal at the end
// of the body instead, placed the same way, fixed, at z-40: above the
// Workspaces view's panes, headers and dividers (a drag, whose cover is
// higher, closes it first), and out of every clipping ancestor. Its events
// still pass through the button's React tree, so it is marked
// data-no-drag as its button is; Tab from it goes on from the button, as
// from the menu in the page.
//
// useMenuOpen says whether any menu is open, and closeMenus closes them: the
// Workspaces view takes the pointer from every frame while one is open, and
// closes them at a drag's press, the settle, a layout change and a switch.

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** The menu's items, in order. */
function itemsOf(menu: HTMLElement | null): HTMLElement[] {
  return Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
}

// The open menus: each one's close.
const openMenus = new Set<() => void>();
const watchers = new Set<() => void>();
const tell = () => {
  for (const w of watchers) w();
};
const watch = (w: () => void) => {
  watchers.add(w);
  return () => {
    watchers.delete(w);
  };
};
const anyOpen = () => openMenus.size > 0;

/** Whether any menu is open. */
export function useMenuOpen(): boolean {
  return useSyncExternalStore(watch, anyOpen, () => false);
}

/** Closes every open menu (the focus stays where it is). */
export function closeMenus(): void {
  for (const close of [...openMenus]) close();
}

/** The gap between the button and the menu, and the menu and the window's edge (px). */
const GAP = 4;
const EDGE = 8;

export interface MenuPlace {
  left: number;
  top: number;
  /** The room there is: the menu scrolls beyond it. */
  maxHeight: number;
}

/**
 * Where a menu w × h goes for a button at `at`, in a window vw × vh: below
 * the button at its right edge; above it when it does not fit below and
 * there is more room above; moved to stay EDGE inside the window.
 */
export function placeMenu(
  at: { left: number; top: number; right: number; bottom: number },
  w: number,
  h: number,
  vw: number,
  vh: number,
): MenuPlace {
  const below = vh - EDGE - (at.bottom + GAP);
  const above = at.top - GAP - EDGE;
  const down = h <= below || below >= above;
  const room = Math.max(0, down ? below : above);
  const top = down ? at.bottom + GAP : at.top - GAP - Math.min(h, room);
  const left = Math.max(EDGE, Math.min(at.right - w, vw - EDGE - w));
  return { left, top, maxHeight: room };
}

/** Whether the browser has the top layer for a popover. */
function hasTopLayer(): boolean {
  return typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';
}

/** Into the top layer (the element is new at each open: not shown yet). */
function raise(el: HTMLElement): void {
  try {
    el.showPopover();
  } catch {
    // Not connected: placed as it is.
  }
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
  const [place, setPlace] = useState<MenuPlace | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const top = hasTopLayer();

  const close = (focus: boolean) => {
    setOpen(false);
    if (focus) trigger.current?.focus();
  };

  // Counted open before it is drawn, so the view takes the frames' pointer
  // before the menu can lie over one.
  useLayoutEffect(() => {
    if (!open) return;
    const shut = () => setOpen(false);
    openMenus.add(shut);
    tell();
    return () => {
      openMenus.delete(shut);
      setPlace(null);
      tell();
    };
  }, [open]);

  // Into the top layer and placed, before it is painted; again when the
  // window is resized or anything scrolls.
  useLayoutEffect(() => {
    if (!open) return;
    const m = menu.current;
    const t = trigger.current;
    if (m === null || t === null) return;
    if (typeof m.showPopover === 'function') raise(m);
    const fit = () => {
      // Its whole height, whatever cap it has now.
      const h = m.scrollHeight + (m.offsetHeight - m.clientHeight);
      setPlace(placeMenu(t.getBoundingClientRect(), m.offsetWidth, h, window.innerWidth, window.innerHeight));
    };
    fit();
    window.addEventListener('resize', fit);
    document.addEventListener('scroll', fit, true);
    return () => {
      window.removeEventListener('resize', fit);
      document.removeEventListener('scroll', fit, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    itemsOf(menu.current)[0]?.focus({ preventScroll: true });
    // In the capture phase: a press that something under it stops still closes the menu.
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t !== null && (menu.current?.contains(t) || trigger.current?.contains(t))) return;
      setOpen(false);
    };
    const onBlur = () => setOpen(false);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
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
        // From the portal, the focus first back to the button, so the Tab
        // goes on from there.
        if (!top) trigger.current?.focus({ preventScroll: true });
        return close(false);
    }
  };

  const at: CSSProperties | undefined =
    place === null ? undefined : { left: place.left, top: place.top, maxHeight: place.maxHeight };
  const panel = open && (
    <div
      ref={menu}
      id={id}
      role="menu"
      aria-label={menuLabel}
      popover={top ? 'manual' : undefined}
      className={cn(
        'fixed inset-auto m-0 flex min-w-36 max-w-[calc(100vw-1rem)] flex-col overflow-y-auto rounded-lg border border-border bg-surface p-1 text-foreground shadow-[0_8px_24px_rgba(12,12,12,0.14)]',
        !top && 'z-40',
      )}
      style={at}
      onKeyDown={onKeyDown}
      data-layer={top ? 'top' : 'portal'}
      // Not a drag's handle: its events still bubble through the button's
      // React tree (a pane header's, a workspace entry's), and from the
      // portal its DOM is outside the button's [data-no-drag], so a press on
      // an item would be a press on the header: its pane given the keys.
      data-no-drag=""
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          tabIndex={-1}
          aria-disabled={item.disabled === true ? true : undefined}
          className={cn(
            'flex shrink-0 cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-foreground',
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
  );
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
      {panel !== false && (top ? panel : createPortal(panel, document.body))}
    </span>
  );
}
