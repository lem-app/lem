// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PREFS, prefsNow, resetLookStore, savedPrefs, savePrefs } from '@/runtime/term-look';
import { AppearancePanel, AppearanceSettings } from './TerminalAppearance';

afterEach(() => {
  cleanup();
  resetLookStore();
});

function panel() {
  const opener = document.createElement('button');
  document.body.append(opener);
  opener.focus();
  const close = vi.fn();
  const r = render(<AppearancePanel close={close} />);
  return { close, opener, unmount: r.unmount };
}

describe('the Appearance panel', () => {
  it('takes the focus on its heading, and gives it back to what opened it', () => {
    const { opener, unmount } = panel();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Appearance' }));
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('Escape outside it, or in a field being typed in, keeps what was chosen', () => {
    const { close, opener } = panel();
    fireEvent.change(screen.getByLabelText('Theme'), { target: { value: 'dracula' } });
    expect(prefsNow().theme).toBe('dracula');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.keyDown(screen.getByLabelText('Ghostty theme or config'), { key: 'Escape' });
    fireEvent.change(screen.getByLabelText('Font'), { target: { value: '\u0000other' } });
    fireEvent.keyDown(screen.getByLabelText('Font name'), { key: 'Escape' });
    expect(close).not.toHaveBeenCalled();
    expect(prefsNow().theme).toBe('dracula');
    // On the panel itself it closes it.
    fireEvent.keyDown(screen.getByLabelText('Theme'), { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(1);
    opener.remove();
  });

  it('a slider reads its value as shown', () => {
    panel();
    expect(screen.getByLabelText('Line height').getAttribute('aria-valuetext')).toBe('1.00');
    expect(screen.getByLabelText('Padding').getAttribute('aria-valuetext')).toBe('4 px');
  });
});

describe('the terminal appearance in Settings', () => {
  it("Reset to default resets the terminal only, and keeps the Agent view's choice", () => {
    const agent = { theme: 'terminal' as const, size: 18, mono: true };
    savePrefs({ ...DEFAULT_PREFS, theme: 'dracula', agent });
    render(<AppearanceSettings />);
    fireEvent.click(screen.getByRole('button', { name: 'Reset to default' }));
    expect(savedPrefs()).toEqual({ ...DEFAULT_PREFS, agent });
    localStorage.clear();
  });
});
