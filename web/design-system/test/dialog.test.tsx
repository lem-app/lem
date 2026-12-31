// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COARSE_QUERY } from '../react/viewport';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../react/dialog';

function Field() {
  const [v, setV] = useState('');
  return <input aria-label="Field" value={v} onChange={(e) => setV(e.target.value)} />;
}

function Harness({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open it
      </button>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          onOpenChange?.(o);
          setOpen(o);
        }}
      >
        <DialogHeader>
          <DialogTitle>Rename</DialogTitle>
          <DialogDescription>Give it a new name.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Field />
        </DialogBody>
        <DialogFooter>
          <button type="button" onClick={() => setOpen(false)}>
            Done
          </button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

const dialogEl = (): HTMLDialogElement => document.querySelector('dialog') as HTMLDialogElement;

afterEach(cleanup);

describe('Dialog', () => {
  it('Escape in a dialog over another closes that one alone', () => {
    const [under, over] = [vi.fn(), vi.fn()];
    render(
      <Dialog open onOpenChange={under}>
        <DialogTitle>Under</DialogTitle>
        <Dialog open onOpenChange={over}>
          <DialogTitle>Over</DialogTitle>
        </Dialog>
      </Dialog>,
    );
    const el = screen.getByRole('dialog', { name: 'Over' });
    fireEvent(el, new Event('cancel', { cancelable: true }));
    fireEvent(el, new Event('close'));
    expect(over).toHaveBeenCalledTimes(2);
    expect(under).not.toHaveBeenCalled();
  });

  it('Escape (the cancel event) asks to close, and the caller closes it', () => {
    const onOpenChange = vi.fn();
    render(<Harness onOpenChange={onOpenChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
    const cancel = new Event('cancel', { cancelable: true });
    fireEvent(dialogEl(), cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(dialogEl().open).toBe(false);
  });

  it('closed by the browser itself: shown again if the caller keeps it open, gone if not', () => {
    const shut = () => {
      dialogEl().removeAttribute('open');
      fireEvent(dialogEl(), new Event('close'));
    };
    const { rerender } = render(<Dialog open onOpenChange={() => {}} />);
    shut();
    expect(dialogEl().open).toBe(true);
    rerender(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
    shut();
    expect(dialogEl().open).toBe(false);
  });

  it('the close button and a click on the backdrop close it; a click inside does not', () => {
    const onOpenChange = vi.fn();
    render(<Harness onOpenChange={onOpenChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
    fireEvent.pointerDown(screen.getByLabelText('Field'));
    fireEvent.click(screen.getByLabelText('Field'));
    expect(onOpenChange).not.toHaveBeenCalled();
    // Pressed inside, released on the backdrop: no click on the backdrop.
    fireEvent.pointerDown(screen.getByLabelText('Field'));
    fireEvent.click(dialogEl());
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.pointerDown(dialogEl());
    fireEvent.click(dialogEl());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('on a touch screen the dialog itself takes the focus, named by its title, so no keyboard comes up; Escape still closes it', () => {
    const coarse = (on: boolean) =>
      vi.stubGlobal(
        'matchMedia',
        (q: string) =>
          ({
            matches: on && q === COARSE_QUERY,
            media: q,
            addEventListener: () => {},
            removeEventListener: () => {},
          }) as unknown as MediaQueryList,
      );
    coarse(true);
    const onOpenChange = vi.fn();
    const { unmount } = render(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogTitle>Rename</DialogTitle>
        <input aria-label="Name" data-autofocus />
      </Dialog>,
    );
    const d = screen.getByRole('dialog', { name: 'Rename' });
    expect(document.activeElement, 'a field took the focus on a touch screen').toBe(d);
    expect(d.getAttribute('tabindex')).toBe('-1');
    fireEvent(d, new Event('cancel', { cancelable: true }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    unmount();
    // A fine pointer: the marked field takes the focus.
    coarse(false);
    render(
      <Dialog open onOpenChange={() => {}}>
        <DialogTitle>Rename</DialogTitle>
        <input aria-label="Name" data-autofocus />
      </Dialog>,
    );
    expect(document.activeElement).toBe(screen.getByLabelText('Name'));
    expect(dialogEl().hasAttribute('tabindex')).toBe(false);
    vi.unstubAllGlobals();
  });

  it('closes the native dialog when unmounted open', () => {
    const { unmount } = render(
      <Dialog open onOpenChange={() => {}}>
        <DialogTitle>Gone</DialogTitle>
      </Dialog>,
    );
    const d = dialogEl();
    expect(d.open).toBe(true);
    unmount();
    expect(d.open).toBe(false);
  });
});

// jsdom lays nothing out: the dialog's box and its content's places are given, the content moving
// up as the dialog scrolls.
function laidOut(d: HTMLDialogElement, box: { top: number; bottom: number }, place: (el: Element) => number) {
  let scroll = 0;
  Object.defineProperty(d, 'scrollTop', {
    configurable: true,
    get: () => scroll,
    set: (v: number) => (scroll = Math.max(0, v)),
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this === d) return DOMRect.fromRect({ x: 0, y: box.top, width: 390, height: box.bottom - box.top });
    return DOMRect.fromRect({ x: 20, y: place(this) - scroll, width: 350, height: 36 });
  });
}

describe('Dialog above an on-screen keyboard', () => {
  function phone() {
    const vv = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0, scale: 1 });
    vi.stubGlobal('visualViewport', vv);
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 844);
    // Safari on iOS: only the visual viewport shrinks, and it may be scrolled.
    return (height: number, offsetTop = 0, scale = 1) =>
      act(() => {
        Object.assign(vv, { height, offsetTop, scale });
        vv.dispatchEvent(new Event('resize'));
      });
  }

  function Form({ error }: { error: boolean }) {
    return (
      <Dialog open onOpenChange={() => {}}>
        <DialogHeader>
          <DialogTitle>New terminal</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <input aria-label="Machine" />
          <input aria-label="Name" aria-describedby={error ? 'name-error' : undefined} />
          {error && <p id="name-error">Taken.</p>}
        </DialogBody>
        <DialogFooter>
          <button type="submit">Create</button>
        </DialogFooter>
      </Dialog>
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sits in the part the keyboard leaves, no taller, scrolling, without the inset; and goes back', () => {
    const keyboard = phone();
    render(<Form error={false} />);
    const d = dialogEl();
    expect(d.getAttribute('style')).toBeNull();
    keyboard(340, 60);
    expect(d.style.top).toBe('60px');
    expect(d.style.bottom).toBe(`${844 - 60 - 340}px`);
    expect(d.style.maxHeight).toBe('340px');
    expect(d.style.overflowY).toBe('auto');
    expect(d.style.paddingBottom).toBe('0px');
    expect(d.hasAttribute('data-keyboard')).toBe(true);
    // The body no longer shrinks: the dialog scrolls instead.
    expect(screen.getByLabelText('Name').parentElement?.className).toContain('in-data-keyboard:shrink-0');
    d.scrollTop = 80;
    keyboard(844);
    expect(d.getAttribute('style') ?? '').toBe('');
    expect(d.hasAttribute('data-keyboard')).toBe(false);
    expect(d.scrollTop, 'kept scrolled, the top would stay cut off').toBe(0);
  });

  it('nothing changes when pinch-zoomed, which is no keyboard', () => {
    const keyboard = phone();
    render(<Form error={false} />);
    keyboard(422, 100, 2);
    expect(dialogEl().getAttribute('style')).toBeNull();
  });

  it('scrolls the focused field into view as the keyboard comes up, as the focus moves, and with its error line', async () => {
    const keyboard = phone();
    const { rerender } = render(<Form error={false} />);
    const d = dialogEl();
    const machine = screen.getByLabelText('Machine');
    const name = screen.getByLabelText('Name');
    const at: Record<string, number> = { Machine: 40, Name: 380, 'name-error': 380 + 36 };
    laidOut(d, { top: 0, bottom: 340 }, (el) => at[el.getAttribute('aria-label') ?? el.id] ?? 0);
    act(() => name.focus());
    keyboard(340);
    const inView = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= 340;
    };
    expect(inView(name), 'the field under the keyboard').toBe(true);
    act(() => machine.focus());
    expect(inView(machine), 'the field the focus moved to').toBe(true);
    act(() => name.focus());
    expect(inView(name)).toBe(true);
    rerender(<Form error />);
    const error = document.getElementById('name-error') as HTMLElement;
    expect(inView(error), 'not yet scrolled: the test would prove nothing').toBe(false);
    // The observer reports in a microtask.
    await act(async () => {});
    expect(inView(error), 'the error line under the keyboard').toBe(true);
    expect(inView(name)).toBe(true);
  });
});
