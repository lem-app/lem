// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NARROW_QUERY } from '../react/viewport';
import {
  MENU_SETTLE_MS,
  MenuButton,
  closeMenus,
  menusSettled,
  placeMenu,
  placeSubmenu,
  useMenuOpen,
  useMenuShield,
} from '../react/menu';

afterEach(() => {
  cleanup();
  // The press store is module-wide: leave no press down for the next test.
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

describe('placeSubmenu', () => {
  it('on the right of the menu, level with its row; on the left, and moved up, where that has no room', () => {
    expect(placeSubmenu({ top: 200 }, { left: 100, right: 260 }, 160, 200, 1440, 900)).toEqual({
      left: 260,
      top: 196,
      maxHeight: 884,
    });
    expect(placeSubmenu({ top: 800 }, { left: 1200, right: 1400 }, 160, 200, 1440, 900)).toEqual({
      left: 1040,
      top: 692,
      maxHeight: 884,
    });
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

// wait-ok: the times are what is tested: the settle after a menu, and how long a pointer rests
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
    fireEvent.keyDown(b, { key: 'ArrowDown' });
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('with an opener, a pointer opens it only through that: the button is a handle too', () => {
    const opener: { current: (() => void) | null } = { current: null };
    render(
      <MenuButton
        aria-label="shell"
        menuLabel="shell"
        opener={opener}
        items={[{ label: 'Rename…', onSelect: () => undefined }]}
      >
        shell
      </MenuButton>,
    );
    const b = screen.getByRole('button', { name: 'shell' });
    fireEvent.pointerDown(b);
    fireEvent.click(b, { detail: 1 });
    expect(screen.queryByRole('menu'), 'the end of a drag opened it').toBeNull();
    act(() => opener.current?.());
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(b);
    expect(screen.queryByRole('menu'), 'a press on the open menu’s button').toBeNull();
    // Enter and Space come as a click with no press.
    fireEvent.click(b, { detail: 0 });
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

  it('the shield: a press on a frame, whose lift the frame may keep, does not hold it', async () => {
    render(
      <>
        <Harness />
        <iframe title="app" />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.pointerDown(screen.getByTitle('app'));
    await wait(MENU_SETTLE_MS + 100);
    expect(screen.getByTestId('shield').textContent).toBe('false');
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

describe('a submenu', () => {
  const setup = () => {
    const picked = vi.fn();
    render(
      <MenuButton
        aria-label="More"
        menuLabel="More: shell"
        items={[
          { label: 'Rename…', onSelect: () => undefined },
          {
            label: 'Move',
            items: [
              { label: 'Move left', onSelect: picked },
              { label: 'Move right', onSelect: () => undefined },
            ],
          },
          { label: 'Close pane', onSelect: () => undefined },
        ]}
      >
        …
      </MenuButton>,
    );
    const button = screen.getByRole('button', { name: 'More' });
    fireEvent.click(button);
    return { picked, button };
  };
  const item = (name: string) => screen.getByRole('menuitem', { name });
  const sub = () => screen.queryByRole('menu', { name: 'Move' });
  const focused = () => document.activeElement?.textContent;
  const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });
  const enter = (el: Element, pointerType = 'mouse') => {
    const e = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(e, 'pointerType', { value: pointerType });
    fireEvent(el, e);
  };

  it('by pointer: a hover or a click opens it, another row closes it, an item in it closes all and acts', async () => {
    const { picked, button } = setup();
    expect(item('Move').getAttribute('aria-expanded')).toBe('false');
    enter(item('Move'));
    await waitFor(() => expect(sub()).not.toBeNull());
    expect(item('Move').getAttribute('aria-expanded')).toBe('true');
    expect(focused()).toBe('Move');
    // Across another row on the way into it: it stays.
    enter(item('Close pane'));
    enter(item('Move left'));
    await wait(250);
    expect(sub()).not.toBeNull();
    enter(item('Rename…'));
    await waitFor(() => expect(sub()).toBeNull());
    // A finger has no hover: its tap opens it.
    enter(item('Move'), 'touch');
    await wait(250);
    expect(sub()).toBeNull();
    fireEvent.click(item('Move'));
    expect(focused()).toBe('Move left');
    // A press inside it is not a press outside the menu.
    fireEvent.pointerDown(item('Move left'));
    fireEvent.pointerUp(item('Move left'));
    fireEvent.click(item('Move left'));
    expect(picked).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('by keyboard: the right arrow goes in, the left arrow and Escape go back to its row, Escape again closes the menu', () => {
    const { button } = setup();
    press('ArrowRight');
    expect(sub()).toBeNull();
    press('ArrowDown');
    for (const back of ['ArrowLeft', 'Escape']) {
      press('ArrowRight');
      expect(focused()).toBe('Move left');
      press('ArrowDown');
      press('ArrowDown');
      expect(focused()).toBe('Move left');
      press(back);
      expect(sub()).toBeNull();
      expect(focused()).toBe('Move');
    }
    press('Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('on a phone it takes the menu’s place, with Back on top; a double tap picks nothing in it', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === NARROW_QUERY,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    try {
      const { picked } = setup();
      const rows = () =>
        within(screen.getByRole('menu'))
          .getAllByRole('menuitem')
          .map((e) => e.textContent);
      fireEvent.click(item('Move'));
      expect(rows()).toEqual(['Back', 'Move left', 'Move right']);
      expect(focused()).toBe('Back');
      fireEvent.click(item('Move left'), { detail: 2 });
      expect(picked).not.toHaveBeenCalled();
      fireEvent.click(item('Back'));
      expect(rows()).toEqual(['Rename…', 'Move', 'Close pane']);
      expect(focused()).toBe('Move');
      fireEvent.click(item('Move'));
      press('Escape');
      expect(focused()).toBe('Move');
      fireEvent.click(item('Move'));
      fireEvent.click(item('Move left'), { detail: 1 });
      expect(picked).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('menu')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
