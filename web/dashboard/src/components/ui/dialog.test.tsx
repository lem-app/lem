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

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COARSE_QUERY } from '@/lib/viewport';
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './dialog';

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
  it('renders nothing inside while closed', () => {
    render(<Harness />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByLabelText('Field')).toBeNull();
    expect(dialogEl().open).toBe(false);
  });

  it('opens named by its title and described by its description', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
    const d = screen.getByRole('dialog', { name: 'Rename' });
    expect(d).toBe(dialogEl());
    expect(d.hasAttribute('open')).toBe(true);
    const described = document.getElementById(d.getAttribute('aria-describedby') ?? '');
    expect(described?.textContent).toBe('Give it a new name.');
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

  it('starts afresh each time it opens', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
    fireEvent.change(screen.getByLabelText('Field'), { target: { value: 'typed' } });
    expect((screen.getByLabelText('Field') as HTMLInputElement).value).toBe('typed');
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
    expect((screen.getByLabelText('Field') as HTMLInputElement).value).toBe('');
  });

  it('focuses the element marked data-autofocus', () => {
    render(
      <Dialog open onOpenChange={() => {}}>
        <DialogTitle>Pick</DialogTitle>
        <button type="button">First</button>
        <input aria-label="Second" data-autofocus />
      </Dialog>,
    );
    expect(document.activeElement).toBe(screen.getByLabelText('Second'));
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
    // A fine pointer: as before, the marked field.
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
