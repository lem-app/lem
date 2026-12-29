// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// No Radix: style-src 'self' forbids the inline styles its popper writes.
// The open menu is a manual popover in the top layer, so no ancestor clips it and no frame slot
// paints over it.
// While a menu is open or just closed, frame slots take no pointer: neither an item's click nor the
// closing press reaches a frame under it.

import { CaretLeftIcon, CaretRightIcon, CheckIcon } from '@phosphor-icons/react';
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
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { Eyebrow } from '@/components/brand';
import { Button } from '@/components/ui/button';
import { onFrame } from '@/lib/press';
import { cn } from '@/lib/utils';
import { useNarrow } from '@/lib/viewport';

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
    (e) => {
      if (!onFrame(e)) pressDown = true;
    },
    true,
  );
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  window.addEventListener('blur', up);
}

function checkSettle(): void {
  if (typeof window === 'undefined') return;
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

/** Beside its menu, level with its row: on the right, or on the left where the right has no room. */
export function placeSubmenu(
  row: { top: number },
  menu: { left: number; right: number },
  w: number,
  h: number,
  vw: number,
  vh: number,
): MenuPlace {
  const beside = menu.right + w <= vw - EDGE ? menu.right : menu.left - w;
  const left = Math.max(EDGE, Math.min(beside, vw - EDGE - w));
  const top = Math.max(EDGE, Math.min(row.top - GAP, vh - EDGE - h));
  return { left, top, maxHeight: Math.max(0, vh - 2 * EDGE) };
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
  // Where two items of one menu may have the same label.
  id?: string;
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

export interface Submenu {
  label: string;
  icon?: ReactNode;
  items: readonly MenuItem[];
  kind?: undefined;
  section?: string;
}

const isSubmenu = (item: MenuItem | Submenu): item is Submenu => 'items' in item;

// Long enough for the pointer to cut across the rows between a submenu's row and the submenu.
const HOVER_MS = 150;

function sectionsOf<T extends MenuItem | Submenu>(items: readonly T[]): { label: string; items: T[] }[] {
  const out: { label: string; items: T[] }[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last === undefined || item.section !== undefined)
      out.push({ label: item.section ?? '', items: [item] });
    else last.items.push(item);
  }
  return out;
}

const PANEL =
  'pointer-events-auto fixed inset-auto m-0 flex min-w-36 max-w-[calc(100vw-1rem)] flex-col overflow-y-auto rounded-lg border border-border bg-surface p-1 text-foreground shadow-[0_8px_24px_rgba(12,12,12,0.14)]';
const ROW = cn(
  'flex shrink-0 cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-foreground',
  'hover:bg-muted focus-visible:bg-muted focus-visible:outline-none [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground',
  'max-md:min-h-11',
);
const ROLE = { radio: 'menuitemradio', checkbox: 'menuitemcheckbox' } as const;

export function MenuButton({
  items,
  children,
  menuLabel,
  align = 'end',
  wrapClassName,
  opener,
  ...button
}: Omit<ComponentProps<typeof Button>, 'onClick' | 'children'> & {
  items: readonly (MenuItem | Submenu)[];
  children: ReactNode;
  menuLabel: string;
  align?: 'start' | 'end';
  wrapClassName?: string;
  // For a button that is a handle too: whoever tells a press from a drag opens the menu through
  // this. By itself the button then opens it from the keyboard only.
  opener?: RefObject<(() => void) | null>;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const id = useId();
  const top = hasTopLayer();
  const narrow = useNarrow();
  // `focus`: the keys go into the submenu as it opens, or back to its row as it closes.
  const [sub, setSub] = useState<{ label: string; open: boolean; focus: boolean } | null>(null);
  const hover = useRef(0);
  const shownSub =
    open && sub?.open === true
      ? items.find((i): i is Submenu => isSubmenu(i) && i.label === sub.label)
      : undefined;
  // On a phone it takes the menu's place.
  const paged = narrow && shownSub !== undefined;
  // Taken once at the open: a fullscreen that ends while it is open must not move it.
  const [host, setHost] = useState<HTMLElement | null>(null);
  const show = () => {
    setHost(top ? null : portalHost(trigger.current));
    setSub(null);
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (opener === undefined) return;
    opener.current = show;
    return () => {
      opener.current = null;
    };
  });

  const close = (focus: boolean) => {
    setOpen(false);
    if (focus) trigger.current?.focus();
  };

  const openSub = (label: string, focus: boolean) => {
    window.clearTimeout(hover.current);
    setSub({ label, open: true, focus });
  };
  const closeSub = (label: string, focus: boolean) => {
    window.clearTimeout(hover.current);
    setSub({ label, open: false, focus });
  };
  const onHover = (item: MenuItem | Submenu, pointer: string) => {
    if (narrow || pointer === 'touch') return;
    window.clearTimeout(hover.current);
    if (isSubmenu(item)) {
      if (shownSub?.label !== item.label)
        hover.current = window.setTimeout(() => openSub(item.label, false), HOVER_MS);
    } else if (shownSub !== undefined) {
      const { label } = shownSub;
      hover.current = window.setTimeout(
        () => closeSub(label, submenu.current?.contains(document.activeElement) === true),
        HOVER_MS,
      );
    }
  };
  useEffect(() => () => window.clearTimeout(hover.current), [open]);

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
  }, [open, align, paged]);

  useLayoutEffect(() => {
    const m = menu.current;
    if (!open || sub === null || m === null) return;
    const row = [...m.querySelectorAll<HTMLElement>('[data-submenu]')].find(
      (el) => el.dataset.submenu === sub.label,
    );
    if (!sub.open) {
      if (sub.focus) row?.focus({ preventScroll: true });
      return;
    }
    const s = submenu.current;
    if (s === null || row === undefined) {
      itemsOf(m)[0]?.focus({ preventScroll: true });
      return;
    }
    if (typeof s.showPopover === 'function') raise(s);
    const fit = () => {
      s.style.left = '0px';
      s.style.top = '0px';
      const o = s.getBoundingClientRect();
      const p = placeSubmenu(
        row.getBoundingClientRect(),
        m.getBoundingClientRect(),
        s.offsetWidth,
        s.scrollHeight + (s.offsetHeight - s.clientHeight),
        window.innerWidth,
        window.innerHeight,
      );
      s.style.left = `${p.left - o.left}px`;
      s.style.top = `${p.top - o.top}px`;
      s.style.maxHeight = `${p.maxHeight}px`;
    };
    fit();
    // By pointer the keys stay in the menu, on the row: the right arrow goes in from there.
    (sub.focus ? itemsOf(s)[0] : row)?.focus({ preventScroll: true });
    window.addEventListener('resize', fit);
    document.addEventListener('scroll', fit, true);
    return () => {
      window.removeEventListener('resize', fit);
      document.removeEventListener('scroll', fit, true);
    };
  }, [open, sub, narrow]);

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
      if (
        t !== null &&
        (menu.current?.contains(t) || submenu.current?.contains(t) || trigger.current?.contains(t))
      )
        return;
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
    const on = document.activeElement as HTMLElement;
    const inSub = paged || submenu.current?.contains(on) === true;
    const els = itemsOf(inSub && !paged ? submenu.current : menu.current);
    const at = els.indexOf(on);
    const move = (i: number) => {
      e.preventDefault();
      if (shownSub !== undefined && !inSub) closeSub(shownSub.label, false);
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
      case 'ArrowRight':
        if (inSub || on.dataset.submenu === undefined) return;
        e.preventDefault();
        return openSub(on.dataset.submenu, true);
      case 'ArrowLeft':
        if (shownSub === undefined) return;
        e.preventDefault();
        return closeSub(shownSub.label, true);
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        if (shownSub !== undefined) return closeSub(shownSub.label, true);
        return close(true);
      case 'Tab':
        // From the portal, the focus goes back to the button first, so Tab goes on from there.
        if (!top) trigger.current?.focus({ preventScroll: true });
        return close(false);
    }
  };

  const panel = open && (
    <div
      ref={menu}
      id={id}
      role="menu"
      aria-label={paged ? shownSub.label : menuLabel}
      popover={top ? 'manual' : undefined}
      className={cn(PANEL, !top && 'z-40')}
      onKeyDown={onKeyDown}
      data-layer={top ? 'top' : 'portal'}
      // From the portal its DOM is outside the button's [data-no-drag], yet its events bubble
      // through the header's
      // React tree: without this a press on an item would give that pane the keys.
      data-no-drag="menu"
    >
      {paged ? (
        <>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={ROW}
            onClick={() => closeSub(shownSub.label, true)}
          >
            <CaretLeftIcon aria-hidden="true" />
            Back
          </button>
          <div role="separator" className="-mx-1 my-1 h-px shrink-0 bg-border" />
          {sections(shownSub.items)}
        </>
      ) : (
        sections(items)
      )}
    </div>
  );
  const subpanel = shownSub !== undefined && !paged && (
    <div
      ref={submenu}
      id={`${id}-sub`}
      role="menu"
      aria-label={shownSub.label}
      popover={top ? 'manual' : undefined}
      className={cn(PANEL, !top && 'z-40')}
      onKeyDown={onKeyDown}
      onPointerEnter={() => window.clearTimeout(hover.current)}
      data-layer={top ? 'top' : 'portal'}
      data-no-drag="menu"
    >
      {sections(shownSub.items)}
    </div>
  );
  function sections(list: readonly (MenuItem | Submenu)[]) {
    const checks = list.some((i) => i.kind !== undefined);
    return sectionsOf(list).map((s, i) => {
      const rows = s.items.map((item) => (isSubmenu(item) ? subRow(item) : row(item, checks)));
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
    });
  }
  function subRow(item: Submenu) {
    const expanded = shownSub?.label === item.label;
    return (
      <button
        key={item.label}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={expanded}
        aria-controls={expanded ? `${id}-sub` : undefined}
        tabIndex={-1}
        className={cn(ROW, expanded && 'bg-muted')}
        onPointerEnter={(e) => onHover(item, e.pointerType)}
        onClick={() => openSub(item.label, true)}
        data-submenu={item.label}
      >
        {item.icon}
        <span className="flex-1">{item.label}</span>
        <CaretRightIcon aria-hidden="true" />
      </button>
    );
  }
  function row(item: MenuItem, checks: boolean) {
    const blank = <span aria-hidden="true" className="size-3.5 shrink-0" />;
    return (
      <button
        key={item.id ?? item.label}
        type="button"
        role={item.kind === undefined ? 'menuitem' : ROLE[item.kind]}
        aria-checked={item.kind === undefined ? undefined : item.checked === true}
        tabIndex={-1}
        title={item.title}
        aria-disabled={item.disabled === true ? true : undefined}
        aria-label={item.badge === undefined ? undefined : `${item.label}, ${item.badge}`}
        className={cn(ROW, item.disabled === true && 'cursor-default text-muted-foreground')}
        onPointerEnter={(e) => {
          if (items.includes(item)) onHover(item, e.pointerType);
        }}
        onClick={(e) => {
          // A double tap's second lands on the row that took the place of the one tapped.
          if (narrow && e.detail > 1 && items.some(isSubmenu)) return;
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
        onPointerDown={() => {
          if (opener !== undefined) setOpen(false);
        }}
        onClick={(e) => {
          if (opener !== undefined && e.detail !== 0) return;
          if (open) setOpen(false);
          else show();
        }}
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
      {subpanel !== false && (top ? subpanel : createPortal(subpanel, host ?? document.body))}
    </span>
  );
}
