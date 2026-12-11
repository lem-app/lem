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

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MENU_SETTLE_MS,
  MenuButton,
  closeMenus,
  menusSettled,
  placeMenu,
  useMenuOpen,
  useMenuShield,
} from './menu';

afterEach(() => {
  cleanup();
  // No press left down for the next test (the store is the module's).
  fireEvent.pointerUp(window);
});

describe('placeMenu', () => {
  const at = (left: number, top: number, w = 24, h = 24) => ({ left, top, right: left + w, bottom: top + h });

  it('below the button, at its right edge, where it fits', () => {
    expect(placeMenu(at(500, 100), 160, 200, 1440, 900)).toEqual({ left: 364, top: 128, maxHeight: 764 });
  });

  it('above the button when it does not fit below and there is more room above', () => {
    // Button at 800-824 in a 900 px window: 64 px below, 788 above.
    const p = placeMenu(at(500, 800), 160, 300, 1440, 900);
    expect(p.top).toBe(800 - 4 - 300);
    expect(p.top + 300).toBeLessThanOrEqual(800);
    expect(p.maxHeight).toBe(788);
  });

  it('where there is more room, its height capped to it, when it fits neither way', () => {
    const p = placeMenu(at(500, 300), 160, 900, 1440, 600);
    // 264 below (600 - 8 - 328), 288 above (300 - 4 - 8): above, 288 high.
    expect(p).toEqual({ left: 364, top: 8, maxHeight: 288 });
  });

  it('moved right to stay inside the window at the left edge, left at the right edge', () => {
    expect(placeMenu(at(10, 100), 200, 100, 1440, 900).left).toBe(8);
    expect(placeMenu(at(1430, 100, 24), 200, 100, 1440, 900).left).toBe(1440 - 8 - 200);
  });
});

function Probe() {
  return (
    <>
      <span data-testid="open">{String(useMenuOpen())}</span>
      <span data-testid="shield">{String(useMenuShield())}</span>
    </>
  );
}

const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

function Harness({ onPick = () => undefined }: { onPick?: () => void }) {
  return (
    <>
      <Probe />
      <MenuButton
        aria-label="More"
        menuLabel="More: shell"
        items={[
          { label: 'Rename…', onSelect: onPick },
          { label: 'Share…', onSelect: () => undefined, disabled: true, description: 'Not yet.' },
          { label: 'Close pane', onSelect: () => undefined },
        ]}
      >
        …
      </MenuButton>
      <button type="button">Elsewhere</button>
    </>
  );
}

describe('MenuButton', () => {
  it('keeps the menu button pattern: ARIA, the first item focused, arrows, Home, End, Escape', () => {
    render(<Harness />);
    const b = screen.getByRole('button', { name: 'More' });
    expect(b.getAttribute('aria-haspopup')).toBe('menu');
    expect(b.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(b);
    const menu = screen.getByRole('menu', { name: 'More: shell' });
    expect(b.getAttribute('aria-expanded')).toBe('true');
    expect(b.getAttribute('aria-controls')).toBe(menu.id);
    const items = screen.getAllByRole('menuitem');
    expect(items.map((i) => i.tabIndex)).toEqual([-1, -1, -1]);
    expect(items[1]?.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(b);
    // ArrowDown on the button opens it.
    fireEvent.keyDown(b, { key: 'ArrowDown' });
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('with the top layer: a manual popover shown at the open, right after its button (the Tab order)', () => {
    const show = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'showPopover', { value: show, configurable: true });
    try {
      render(<Harness />);
      const b = screen.getByRole('button', { name: 'More' });
      fireEvent.click(b);
      const menu = screen.getByRole('menu');
      expect(b.nextElementSibling).toBe(menu);
      expect(menu.getAttribute('popover')).toBe('manual');
      expect(menu.getAttribute('data-layer')).toBe('top');
      expect(show).toHaveBeenCalledOnce();
      expect(menu.className).toContain('fixed');
      expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0]);
    } finally {
      delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
    }
  });

  it('without the top layer (older browsers): in a portal in the body, fixed above the view, placed, and it works', () => {
    expect(typeof HTMLElement.prototype.showPopover).toBe('undefined');
    const pick = vi.fn();
    // A handle around the button (a pane header's): a press on an item is
    // never its, though the item's events bubble to it through React.
    const handle = vi.fn();
    render(
      <div
        className="overflow-hidden"
        data-testid="clip"
        onPointerDown={(e) => {
          if ((e.target as Element).closest('[data-no-drag]') === null) handle();
        }}
      >
        <Harness onPick={pick} />
      </div>,
    );
    const b = screen.getByRole('button', { name: 'More' });
    b.getBoundingClientRect = () => new DOMRect(500, 100, 24, 24);
    fireEvent.click(b);
    const menu = screen.getByRole('menu', { name: 'More: shell' });
    expect(menu.parentElement).toBe(document.body);
    expect(screen.getByTestId('clip').contains(menu)).toBe(false);
    expect(menu.getAttribute('popover')).toBeNull();
    expect(menu.getAttribute('data-layer')).toBe('portal');
    expect(menu.className).toContain('fixed');
    expect(menu.className).toContain('z-40');
    // Placed from the button: below it (jsdom draws the menu 0 × 0).
    expect(menu.style.top).toBe('128px');
    expect(menu.style.left).toBe('524px');
    expect(b.getAttribute('aria-controls')).toBe(menu.id);
    const items = screen.getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(b);
    // An item: not the handle's press; closed, its action run.
    fireEvent.click(b);
    fireEvent.pointerDown(screen.getByRole('menuitem', { name: 'Rename…' }));
    expect(handle).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    expect(pick).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
    // A press outside closes it; one inside the portal does not.
    fireEvent.click(b);
    fireEvent.pointerDown(screen.getAllByRole('menuitem')[0] as HTMLElement);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Elsewhere' }));
    expect(screen.queryByRole('menu')).toBeNull();
    // Tab: the focus back to the button first, so the Tab goes on from there.
    fireEvent.click(b);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(b);
  });

  it('an item: closed, the focus back on the button, then its action; a disabled one does nothing', () => {
    const pick = vi.fn(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More' }));
    });
    render(<Harness onPick={pick} />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Share/ }));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    expect(pick).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes on a press outside (even one stopped under it), the window losing the focus, and closeMenus', () => {
    render(<Harness />);
    const b = screen.getByRole('button', { name: 'More' });
    const probe = screen.getByTestId('open');
    expect(probe.textContent).toBe('false');
    fireEvent.click(b);
    expect(probe.textContent).toBe('true');
    const other = screen.getByRole('button', { name: 'Elsewhere' });
    const stop = (e: Event) => e.stopPropagation();
    other.addEventListener('pointerdown', stop);
    fireEvent.pointerDown(other);
    other.removeEventListener('pointerdown', stop);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(probe.textContent).toBe('false');

    fireEvent.click(b);
    fireEvent.blur(window);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(b);
    expect(probe.textContent).toBe('true');
    act(() => closeMenus());
    expect(screen.queryByRole('menu')).toBeNull();
    expect(probe.textContent).toBe('false');
  });

  it('unmounted while open: no longer counted open, and the settle still ends', async () => {
    const { rerender } = render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByTestId('open').textContent).toBe('true');
    rerender(<Probe />);
    expect(screen.getByTestId('open').textContent).toBe('false');
    expect(screen.getByTestId('shield').textContent).toBe('true');
    await wait(MENU_SETTLE_MS + 100);
    expect(screen.getByTestId('shield').textContent).toBe('false');
    expect(menusSettled()).toBe(true);
  });

  it('the shield: on while open, on through the settle after the last closes, held while a press is down', async () => {
    render(<Harness />);
    const shield = screen.getByTestId('shield');
    await wait(MENU_SETTLE_MS + 50);
    expect(shield.textContent).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(shield.textContent).toBe('true');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.getByTestId('open').textContent).toBe('false');
    expect(shield.textContent).toBe('true');
    // A press down holds it past the settle; its end starts the wait again.
    fireEvent.pointerDown(window);
    await wait(MENU_SETTLE_MS + 100);
    expect(shield.textContent).toBe('true');
    fireEvent.pointerUp(window);
    await wait(MENU_SETTLE_MS / 2);
    expect(shield.textContent).toBe('true');
    await wait(MENU_SETTLE_MS);
    expect(shield.textContent).toBe('false');
  });

  it('without the top layer, in an open modal dialog: the portal is inside the dialog, not under it', () => {
    render(
      <dialog open data-testid="dlg">
        <Harness />
      </dialog>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const menu = screen.getByRole('menu');
    expect(menu.parentElement).toBe(screen.getByTestId('dlg'));
    expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0]);
  });

  it('without the top layer, in the fullscreen element: the portal is inside it, taken once at the open', () => {
    const tree = (
      <section data-testid="fs">
        <Harness />
      </section>
    );
    const { rerender } = render(tree);
    const fs = screen.getByTestId('fs');
    Object.defineProperty(document, 'fullscreenElement', { value: fs, configurable: true });
    try {
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      expect(screen.getByRole('menu').parentElement).toBe(fs);
      // Full screen ends while it is open: the menu stays where it was
      // placed and focused, not moved to the body unplaced.
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
      rerender(tree);
      expect(screen.getByRole('menu').parentElement).toBe(fs);
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
    }
  });
});
