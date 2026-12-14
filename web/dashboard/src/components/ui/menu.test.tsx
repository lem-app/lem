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
import { afterEach, describe, expect, it } from 'vitest';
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
