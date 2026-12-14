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

// No Radix: style-src 'self' forbids the inline styles its popper writes.
// The open menu is a manual popover in the top layer, so no ancestor clips it and no frame slot
// paints over it.
// While a menu is open or just closed, frame slots take no pointer: neither an item's click nor the
// closing press reaches a frame under it.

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

function itemsOf(menu: HTMLElement | null): HTMLElement[] {
  return Array.from(
    menu?.querySelectorAll<HTMLElement>(
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
    ) ?? [],
  );
}

export const MENU_SETTLE_MS = 300;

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

export function menusSettled(): boolean {
  return openMenus.size === 0 && !menusSettling;
}
const shielded = () => !menusSettled();

export function useMenuOpen(): boolean {
  return useSyncExternalStore(watch, anyOpen, () => false);
}

export function useMenuShield(): boolean {
  return useSyncExternalStore(watch, shielded, () => false);
}

export function closeMenus(): void {
  for (const close of [...openMenus]) close();
}

const GAP = 4;
const EDGE = 8;

export interface MenuPlace {
  left: number;
  top: number;
  maxHeight: number;
}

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

function portalHost(button: HTMLElement | null): HTMLElement {
  const dialog = button?.closest('dialog[open]');
  if (dialog instanceof HTMLElement) return dialog;
  const d = document as Document & { webkitFullscreenElement?: Element | null };
  const fs = document.fullscreenElement ?? d.webkitFullscreenElement ?? null;
  if (fs instanceof HTMLElement && button !== null && fs.contains(button)) return fs;
  return document.body;
}

function hasTopLayer(): boolean {
  return typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';
}

function raise(el: HTMLElement): void {
  try {
    el.showPopover();
  } catch {
    // Not connected yet: placed as it is.
  }
}

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
  description?: string;
  disabled?: boolean;
  kind?: 'radio' | 'checkbox';
  checked?: boolean;
  title?: string;
  section?: string;
  badge?: string;
}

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
  children: ReactNode;
  menuLabel: string;
  align?: 'start' | 'end';
  wrapClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const top = hasTopLayer();
  // Taken once at the open: a fullscreen that ends while it is open must not move it.
  const [host, setHost] = useState<HTMLElement | null>(null);
  const show = () => {
    setHost(top ? null : portalHost(trigger.current));
    setOpen(true);
  };

  const close = (focus: boolean) => {
    setOpen(false);
    if (focus) trigger.current?.focus();
  };

  // Counted open before it is drawn, so the frames lose the pointer before the menu can lie over
  // one.
  useLayoutEffect(() => {
    if (!open) return;
    const shut = () => setOpen(false);
    menuOpened(shut);
    return () => menuClosed(shut);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const m = menu.current;
    const t = trigger.current;
    if (m === null || t === null) return;
    if (typeof m.showPopover === 'function') raise(m);
    const fit = () => {
      // Measured at 0, 0: where that lands is its origin, the window's corner unless an ancestor
      // makes another.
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

  // Its button gone from the page: the menu closes rather than float where it was.
  useLayoutEffect(() => {
    const t = trigger.current;
    if (open && t !== null && typeof t.checkVisibility === 'function' && !t.checkVisibility()) setOpen(false);
  }, [open, items]);

  useEffect(() => {
    if (!open) return;
    itemsOf(menu.current)[0]?.focus({ preventScroll: true });
    // Capture phase: a press that something under it stops still closes the menu.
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
        // From the portal, the focus goes back to the button first, so Tab goes on from there.
        if (!top) trigger.current?.focus({ preventScroll: true });
        return close(false);
    }
  };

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
      // From the portal its DOM is outside the button's [data-no-drag], yet its events bubble
      // through the header's
      // React tree: without this a press on an item would give that pane the keys.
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
