// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrameOut, TerminalTimings } from '@/api/types';
import { TIMINGS_ASK_MS } from '@/runtime/timings';
import { TerminalDetails, type TimingsHost } from './TerminalDetails';

const FIGS: TerminalTimings = {
  r: 'rows',
  key: { n: 40, p50: 12, p95: 31 },
  open: { n: 1, p50: 840, p95: 840 },
  back: { n: 0, p50: 0, p95: 0 },
  opening: { files: 310, signal: 220, connect: 260 },
};

function host() {
  const sent: FrameOut[] = [];
  const h: TimingsHost = { post: (m) => sent.push(m), onTimings: null };
  const answer = (m: unknown) => act(() => h.onTimings?.(m as TerminalTimings));
  return { h, sent, answer };
}

const cells = (k: string) => {
  const all = within(screen.getByTestId(`timings-${k}`)).getAllByRole('cell');
  return all.map((c) => c.textContent);
};

const step = (k: string) => within(screen.getByTestId(`opening-${k}`)).getByRole('cell').textContent;

const view = (h: TimingsHost) =>
  render(<TerminalDetails host={h} label="shell" machineAlias="alpha" path="Direct" close={() => {}} />);

const TEXT = [
  'Renderer: New terminal renderer',
  'Path: Direct',
  'Key to screen: median 12 ms, 95th 31 ms, count 40',
  'Opening: median 840 ms, 95th 840 ms, count 1',
  'Coming back: none',
  'Last opening:',
  '  Page and files: 310 ms',
  '  Permit and signalling: 220 ms',
  '  Connection: 260 ms',
  '  First screen: none',
  '',
].join('\n');

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Terminal details', () => {
  it('asks the frame, shows the figures it answers, starts over and copies them as text', async () => {
    const { h, sent, answer } = host();
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    view(h);
    expect(sent).toEqual([{ v: 1, t: 'timings_ask' }]);
    expect(cells('key')).toEqual(['—', '—', '0']);
    answer(FIGS);
    expect(screen.getByTestId('timings-renderer').textContent).toBe('New terminal renderer');
    expect(cells('key')).toEqual(['12 ms', '31 ms', '40']);
    expect(cells('open')).toEqual(['840 ms', '840 ms', '1']);
    expect(cells('back')).toEqual(['—', '—', '0']);
    expect(step('files')).toBe('310 ms');
    expect(step('connect')).toBe('260 ms');
    expect(step('screen')).toBe('—');
    act(() => vi.advanceTimersByTime(TIMINGS_ASK_MS));
    expect(sent).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
    expect(sent.at(-1)).toEqual({ v: 1, t: 'timings_ask', reset: true });
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith(TEXT);
  });

  it('takes one answer per ask, and nothing out of bounds, fractional, misordered or not a number', () => {
    const { h, answer } = host();
    view(h);
    const bad: unknown[] = [
      { ...FIGS, r: 'canvas' },
      { ...FIGS, key: { n: 257, p50: 1, p95: 2 } },
      { ...FIGS, key: { n: 5, p50: -1, p95: 2 } },
      { ...FIGS, key: { n: 5, p50: 1.5, p95: 2 } },
      { ...FIGS, key: { n: 5, p50: '1', p95: 2 } },
      { ...FIGS, key: { n: 5, p50: 30, p95: 2 } },
      { ...FIGS, key: { n: 0, p50: 3, p95: 3 } },
      { ...FIGS, key: { n: 5, p50: 1, p95: 600001 } },
      { ...FIGS, back: null },
      { ...FIGS, opening: { files: -1 } },
      { ...FIGS, opening: { files: 1.5 } },
      { ...FIGS, opening: { screen: 600001 } },
      { ...FIGS, opening: { files: '5' } },
      { ...FIGS, opening: { files: 5, host: 'x' } },
      { ...FIGS, opening: null },
    ];
    for (const m of bad) {
      act(() => vi.advanceTimersByTime(TIMINGS_ASK_MS));
      answer(m);
    }
    expect(cells('key')).toEqual(['—', '—', '0']);
    expect(screen.getByRole('button', { name: 'Copy' })).toHaveProperty('disabled', true);
    // An answer with no ask of its own waiting.
    act(() => vi.advanceTimersByTime(TIMINGS_ASK_MS));
    answer(FIGS);
    answer({ ...FIGS, key: { n: 99, p50: 1, p95: 1 } });
    expect(cells('key')).toEqual(['12 ms', '31 ms', '40']);
  });

  it('lets go of the frame when it closes', () => {
    const { h } = host();
    const v = view(h);
    expect(h.onTimings).not.toBeNull();
    v.unmount();
    expect(h.onTimings).toBeNull();
  });
});
