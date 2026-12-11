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
// when it closes. Items may be radio or checkbox ones (the check where the
// icon goes), in sections: a line between them, and a section's name over it.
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
// Firefox before 125; jsdom) the open menu is drawn in a portal instead:
// into the top layer its button is in (an open modal dialog, the fullscreen
// element: anywhere else it would be under it, and inert beside a modal
// dialog), else at the end of the body; placed the same way, fixed, at
// z-40: above the Workspaces view's panes, headers and dividers (a drag,
// whose cover is higher, closes it first), and out of every clipping
// ancestor. Its events still pass through the button's React tree, so it is
// marked data-no-drag as its button is; Tab from it goes on from the
// button, as from the menu in the page.
//
// The menu takes the pointer whatever its ancestors say (pointer-events is
// inherited, the top layer too): a pane header takes none through the
// settle, and a menu opened from the keys then must not let a press through.
//
// useMenuShield says whether any menu is open or one closed less than
// MENU_SETTLE_MS ago (and no press is down since): every frame slot takes no
// pointer then (Panes.tsx FrameSlot, both views), so neither a click on an
// item, the press outside that closes a menu, nor a double click's second
// after either reaches a frame the menu lay over (ADR-0015 §5.2, the settle).
// menusSettled says the same outside React; closeMenus closes them all.

import { CheckIcon } from '@phosphor-icons/react';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Eyebrow } from '@/components/brand';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** The menu's items, in order (plain, radio and checkbox ones). */
function itemsOf(menu: HTMLElement | null): HTMLElement[] {
  return Array.from(
    menu?.querySelectorAll<HTMLElement>(
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
    ) ?? [],
  );
}

/** How long after the last menu closes, and the last press ends, the frames stay off (§5.2). */
export const MENU_SETTLE_MS = 300;

// The open menus (each one's close), and the settle after the last closes.
const openMenus = new Set<() => void>();
let menusSettling = false;
let menusClosedAt = 0;
let pressDown = false;
let pressEndedAt = 0;
let settleTimer = 0;
let listening = false;
const watchers = new Set<() => void>();
const tell = () => {
  for (const w of watchers) w();
};

/** Whether a press is down in this document, and when the last ended. */
function listen(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  const up = () => {
    if (pressDown) pressEndedAt = performance.now();
    pressDown = false;
  };
  window.addEventListener(
    'pointerdown',
    () => {
      pressDown = true;
    },
    true,
  );
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  window.addEventListener('blur', up);
}

function checkSettle(): void {
  window.clearTimeout(settleTimer);
  if (!menusSettling) return;
  const quiet = performance.now() - Math.max(menusClosedAt, pressEndedAt);
  if (!pressDown && quiet >= MENU_SETTLE_MS) {
    menusSettling = false;
    tell();
    return;
  }
  settleTimer = window.setTimeout(checkSettle, pressDown ? 50 : MENU_SETTLE_MS - quiet);
}

function menuOpened(close: () => void): void {
  listen();
  openMenus.add(close);
  tell();
}

function menuClosed(close: () => void): void {
  if (!openMenus.delete(close)) return;
  if (openMenus.size === 0) {
    // Its closing uncovers what was under it: the settle.
    menusClosedAt = performance.now();
    menusSettling = true;
    checkSettle();
  }
  tell();
}

const watch = (w: () => void) => {
  listen();
  watchers.add(w);
  return () => {
    watchers.delete(w);
  };
};
const anyOpen = () => openMenus.size > 0;

/** Whether a menu is open, or one closed and the settle after it runs. */
export function menusSettled(): boolean {
  return openMenus.size === 0 && !menusSettling;
}
const shielded = () => !menusSettled();

/** Whether any menu is open. */
export function useMenuOpen(): boolean {
  return useSyncExternalStore(watch, anyOpen, () => false);
}

/** Whether the frames take no pointer for the menus: one open, or the settle after one. */
export function useMenuShield(): boolean {
  return useSyncExternalStore(watch, shielded, () => false);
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
  align: 'start' | 'end' = 'end',
): MenuPlace {
  const below = vh - EDGE - (at.bottom + GAP);
  const above = at.top - GAP - EDGE;
  const down = h <= below || below >= above;
  const room = Math.max(0, down ? below : above);
  const top = down ? at.bottom + GAP : at.top - GAP - Math.min(h, room);
  const left = Math.max(EDGE, Math.min(align === 'start' ? at.left : at.right - w, vw - EDGE - w));
  return { left, top, maxHeight: room };
}

/** Where the portal goes without the top layer: into the top layer the
 * button is in (an open modal dialog, the fullscreen element), else the body. */
function portalHost(button: HTMLElement | null): HTMLElement {
  const dialog = button?.closest('dialog[open]');
  if (dialog instanceof HTMLElement) return dialog;
  const d = document as Document & { webkitFullscreenElement?: Element | null };
  const fs = document.fullscreenElement ?? d.webkitFullscreenElement ?? null;
  if (fs instanceof HTMLElement && button !== null && fs.contains(button)) return fs;
  return document.body;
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
  /** One of a choice (a radio item) or an on/off (a checkbox item), with the
   * check drawn where the icon goes when `checked`. */
  kind?: 'radio' | 'checkbox';
  checked?: boolean;
  /** The item's tooltip. */
  title?: string;
  /** Starts a section: a line before it (but first), and the section's name,
   * shown over it, when not empty. */
  section?: string;
  /** Something unseen behind it: the brand dot at its right, and these
   * words after its name ("2 new"). */
  badge?: string;
}

/** The items cut into sections (MenuItem.section). */
function sectionsOf(items: readonly MenuItem[]): { label: string; items: MenuItem[] }[] {
  const out: { label: string; items: MenuItem[] }[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last === undefined || item.section !== undefined)
      out.push({ label: item.section ?? '', items: [item] });
    else last.items.push(item);
  }
  return out;
}

const ROLE = { radio: 'menuitemradio', checkbox: 'menuitemcheckbox' } as const;

export function MenuButton({
  items,
  children,
  menuLabel,
  align = 'end',
  wrapClassName,
  ...button
}: Omit<ComponentProps<typeof Button>, 'onClick' | 'children'> & {
  items: readonly MenuItem[];
  /** The button's content. */
  children: ReactNode;
  /** The menu's accessible name. */
  menuLabel: string;
  /** The menu's edge on the button's: its right (end) or its left (start,
   * at least as wide as the button). */
  align?: 'start' | 'end';
  /** Classes of the button's wrapper (a button that fills a row: its width). */
  wrapClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const top = hasTopLayer();
  // The portal's host, taken once at the open: a fullscreen that ends while
  // it is open must not move it (its placing and focus ran at the open).
  const [host, setHost] = useState<HTMLElement | null>(null);
  const show = () => {
    setHost(top ? null : portalHost(trigger.current));
    setOpen(true);
  };

  const close = (focus: boolean) => {
    setOpen(false);
    if (focus) trigger.current?.focus();
  };

  // Counted open before it is drawn, so the view takes the frames' pointer
  // before the menu can lie over one.
  useLayoutEffect(() => {
    if (!open) return;
    const shut = () => setOpen(false);
    menuOpened(shut);
    return () => menuClosed(shut);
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
      // Measured at 0, 0 (its width is the window's room from its left), its
      // whole height whatever cap it has: where 0, 0 lands is its origin,
      // the window's corner unless an ancestor makes another.
      m.style.left = '0px';
      m.style.top = '0px';
      if (align === 'start') m.style.minWidth = `${t.offsetWidth}px`;
      const o = m.getBoundingClientRect();
      const h = m.scrollHeight + (m.offsetHeight - m.clientHeight);
      const p = placeMenu(
        t.getBoundingClientRect(),
        m.offsetWidth,
        h,
        window.innerWidth,
        window.innerHeight,
        align,
      );
      m.style.left = `${p.left - o.left}px`;
      m.style.top = `${p.top - o.top}px`;
      m.style.maxHeight = `${p.maxHeight}px`;
    };
    fit();
    window.addEventListener('resize', fit);
    document.addEventListener('scroll', fit, true);
    return () => {
      window.removeEventListener('resize', fit);
      document.removeEventListener('scroll', fit, true);
    };
  }, [open, align]);

  // Its button gone from the page (an item kept the menu open and hid it,
  // Focus hiding the sidebar): the menu closes, not left where it was.
  // (Where the browser can say: not jsdom.) At each change of the items.
  useLayoutEffect(() => {
    const t = trigger.current;
    if (open && t !== null && typeof t.checkVisibility === 'function' && !t.checkVisibility()) setOpen(false);
  }, [open, items]);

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

  // With a choice or an on/off among the items: a column for the icons and
  // one for the checks, at the right, so a check never moves a label.
  const checks = items.some((i) => i.kind !== undefined);
  const panel = open && (
    <div
      ref={menu}
      id={id}
      role="menu"
      aria-label={menuLabel}
      popover={top ? 'manual' : undefined}
      className={cn(
        'pointer-events-auto fixed inset-auto m-0 flex min-w-36 max-w-[calc(100vw-1rem)] flex-col overflow-y-auto rounded-lg border border-border bg-surface p-1 text-foreground shadow-[0_8px_24px_rgba(12,12,12,0.14)]',
        !top && 'z-40',
      )}
      onKeyDown={onKeyDown}
      data-layer={top ? 'top' : 'portal'}
      // Not a drag's handle: its events still bubble through the button's
      // React tree (a pane header's, a workspace entry's), and from the
      // portal its DOM is outside the button's [data-no-drag], so a press on
      // an item would be a press on the header: its pane given the keys.
      data-no-drag="menu"
    >
      {sectionsOf(items).map((s, i) => {
        const rows = s.items.map(row);
        return (
          <div key={`${i}:${s.label}`} className="flex shrink-0 flex-col">
            {i > 0 && <div role="separator" className="-mx-1 my-1 h-px shrink-0 bg-border" />}
            {s.label === '' ? (
              rows
            ) : (
              <div role="group" aria-label={s.label} className="flex flex-col">
                <Eyebrow aria-hidden="true" className="px-2.5 pt-1.5 pb-1">
                  {s.label}
                </Eyebrow>
                {rows}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
  function row(item: MenuItem) {
    const blank = <span aria-hidden="true" className="size-3.5 shrink-0" />;
    return (
      <button
        key={item.label}
        type="button"
        role={item.kind === undefined ? 'menuitem' : ROLE[item.kind]}
        aria-checked={item.kind === undefined ? undefined : item.checked === true}
        tabIndex={-1}
        title={item.title}
        aria-disabled={item.disabled === true ? true : undefined}
        aria-label={item.badge === undefined ? undefined : `${item.label}, ${item.badge}`}
        className={cn(
          'flex shrink-0 cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-foreground',
          'hover:bg-muted focus-visible:bg-muted focus-visible:outline-none [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground',
          'max-md:min-h-11',
          item.disabled === true && 'cursor-default text-muted-foreground',
        )}
        onClick={() => {
          if (item.disabled === true) return;
          // A choice or an on/off keeps the menu open, its check moved.
          if (item.kind === undefined) close(true);
          item.onSelect();
        }}
      >
        {checks ? (item.icon ?? blank) : item.icon}
        {item.description === undefined ? (
          <span className={cn((checks || item.badge !== undefined) && 'flex-1')}>{item.label}</span>
        ) : (
          <span className="flex max-w-64 flex-col">
            {item.label}
            <span className="font-normal text-muted-foreground">{item.description}</span>
          </span>
        )}
        {item.badge !== undefined ? (
          <span
            aria-hidden="true"
            className="grid size-3.5 shrink-0 place-items-center"
            data-testid="menu-badge"
          >
            <span className="size-2 rounded-full bg-brand" />
          </span>
        ) : (
          checks &&
          (item.checked === true ? <CheckIcon aria-hidden="true" className="text-foreground!" /> : blank)
        )}
      </button>
    );
  }
  return (
    <span className={cn('relative inline-flex', wrapClassName)}>
      <Button
        ref={trigger}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' || open) return;
          e.preventDefault();
          show();
        }}
        {...button}
      >
        {children}
      </Button>
      {panel !== false && (top ? panel : createPortal(panel, host ?? document.body))}
    </span>
  );
}
