// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A still sample of a terminal in a look: what Settings shows beside the choices, so they can be
// judged without opening one. It is drawn from the very look a terminal frame is sent (lookOf),
// with the frame's own fallbacks for what the look leaves to the page. Every value goes through
// React's style prop, which sets it through the CSSOM: style-src 'self' allows that, and no style
// text is written.

import type { CSSProperties, ReactNode } from 'react';
import type { TermLook } from '@/api/types';

// The frame's fallback font list and its size where the look names none (term.js: LOOK_FONTS and
// FONT.desktop); a test reads term.js and holds these to it. The frame loads no font of its own,
// so the same names reach the same installed fonts here. A phone fits a terminal of the default
// size to 80 columns, which a sample of fixed size cannot show.
export const FRAME_FONTS = 'Menlo, Monaco, "DejaVu Sans Mono", monospace';
export const FRAME_SIZE = 14;

export function previewFont(look: TermLook): { family: string; size: number } {
  return {
    family: look.font === undefined ? FRAME_FONTS : `"${look.font}", ${FRAME_FONTS}`,
    size: look.size ?? FRAME_SIZE,
  };
}

const ROWS = ['status', 'changed', 'new', 'test', 'result', 'dim', 'selected', 'normal', 'bright', 'cursor'];
const RED = 1;
const GREEN = 2;
const YELLOW = 3;
const BLUE = 4;
const MAGENTA = 5;
const CYAN = 6;

export function TerminalPreview({ look }: { look: TermLook }) {
  const { family, size } = previewFont(look);
  const c = (i: number) => look.ansi[i] ?? look.fg;
  const span = (i: number, text: string, bold = false): ReactNode => (
    <span style={{ color: c(i), fontWeight: bold ? 'bold' : undefined }}>{text}</span>
  );
  const prompt = (
    <>
      {span(BLUE, '~/lem', true)} {span(MAGENTA, 'main')} {span(GREEN, '❯')}{' '}
    </>
  );
  // xterm.js lays a row out at its line height times the font's own: 1lh at line-height normal.
  const row: CSSProperties = { height: `${look.lh / 100}lh` };
  const cursor: CSSProperties =
    look.shape === 'block'
      ? { backgroundColor: look.cursor, color: look.bg }
      : look.shape === 'bar'
        ? { boxShadow: `inset 2px 0 0 ${look.cursor}` }
        : { boxShadow: `inset 0 -2px 0 ${look.cursor}` };
  const lines: ReactNode[] = [
    <>{prompt}git status --short</>,
    <>{span(GREEN, ' M')} web/dashboard/src/theme.css</>,
    <>{span(RED, '??')} notes.md</>,
    <>{prompt}npm test</>,
    <>
      <span style={{ fontWeight: 'bold' }}>Tests</span> {span(GREEN, '41 passed', true)},{' '}
      {span(RED, '1 failed', true)}, {span(YELLOW, '2 skipped')}
    </>,
    <span className="opacity-50">Ran in 1.84 s, cached 12 of 44</span>,
    <>
      {span(CYAN, 'note:')} <span style={{ backgroundColor: look.sel }}>a selected phrase</span> on its line
    </>,
    <>
      {look.ansi.slice(0, 8).map((bg, i) => (
        <span key={bg + String(i)} style={{ backgroundColor: bg }}>
          {'   '}
        </span>
      ))}
    </>,
    <>
      {look.ansi.slice(8).map((bg, i) => (
        <span key={bg + String(i)} style={{ backgroundColor: bg }}>
          {'   '}
        </span>
      ))}
    </>,
    <>
      {prompt}
      <span style={cursor}> </span>
    </>,
  ];
  return (
    <div
      role="img"
      aria-label="Terminal preview"
      data-testid="terminal-preview"
      className="pointer-events-none select-none overflow-hidden rounded-lg border border-border"
      style={{ backgroundColor: look.bg, padding: `${look.pad}px` }}
    >
      <div
        aria-hidden="true"
        className="whitespace-pre"
        style={{
          color: look.fg,
          fontFamily: family,
          fontSize: `${size}px`,
          fontWeight: look.weight,
          lineHeight: 'normal',
        }}
      >
        {lines.map((l, i) => (
          // The sample is fixed and never reorders: its place is its identity.
          <div key={ROWS[i]} className="flex items-center overflow-hidden" style={row}>
            <span>{l}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
