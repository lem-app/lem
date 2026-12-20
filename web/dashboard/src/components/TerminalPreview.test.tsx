// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { themeById } from '@/lib/term-themes';
import { resetLookStore } from '@/runtime/term-look';
import { AppearanceSettings } from './TerminalAppearance';
import { FRAME_FONTS, FRAME_SIZE } from './TerminalPreview';

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetLookStore();
});

const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;

describe('the terminal preview in Settings', () => {
  it('follows a changed setting at once', () => {
    render(<AppearanceSettings />);
    const preview = screen.getByRole('img', { name: 'Terminal preview' });
    const text = preview.firstElementChild as HTMLElement;
    expect(text.style.fontSize).toBe(`${FRAME_SIZE}px`);

    fireEvent.change(screen.getByLabelText('Theme'), { target: { value: 'dracula' } });
    const dracula = themeById('dracula')?.colours;
    expect(preview.style.backgroundColor).toBe(rgb(dracula?.bg ?? ''));
    expect(text.style.color).toBe(rgb(dracula?.fg ?? ''));

    fireEvent.change(screen.getByLabelText('Size'), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText('Padding'), { target: { value: '16' } });
    expect(text.style.fontSize).toBe('20px');
    expect(preview.style.padding).toBe('16px');
  });

  it("falls back to the terminal frame's own fonts and size", () => {
    const term = readFileSync(resolve(process.cwd(), '../../internal/control/web/term.js'), 'utf8');
    expect(/export const LOOK_FONTS = '([^']*)'/.exec(term)?.[1]).toBe(FRAME_FONTS);
    expect(/FONT = Object\.freeze\(\{ desktop: (\d+)/.exec(term)?.[1]).toBe(String(FRAME_SIZE));
  });
});
