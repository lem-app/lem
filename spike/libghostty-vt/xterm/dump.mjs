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

// THROWAWAY SPIKE: feed a VT snapshot into @xterm/headless 6 and write the
// same JSON dump as go/dump (the cgo program's dump of libghostty-vt).
//
//   node dump.mjs IN.vt COLS ROWS OUT.json [unicode11]
import { readFileSync, writeFileSync } from 'node:fs';
import xh from '@xterm/headless';
import u11 from '@xterm/addon-unicode11';

const [, , inPath, cols, rows, outPath, uni] = process.argv;
const term = new xh.Terminal({ cols: +cols, rows: +rows, scrollback: 20000, allowProposedApi: true });
if (uni === 'unicode11') {
  term.loadAddon(new u11.Unicode11Addon());
  term.unicode.activeVersion = '11';
}
let title = '';
term.onTitleChange((t) => (title = t));
const data = readFileSync(inPath);
const t0 = performance.now();
await new Promise((res) => term.write(data, res));
const parseMs = performance.now() - t0;

const color = (c, fg) => {
  if (fg ? c.isFgDefault() : c.isBgDefault()) return '';
  const v = fg ? c.getFgColor() : c.getBgColor();
  if (fg ? c.isFgPalette() : c.isBgPalette()) return 'p' + v;
  return '#' + v.toString(16).padStart(6, '0');
};

function dumpBuffer(buf) {
  const out = [];
  for (let y = 0; y < buf.length; y++) {
    const line = buf.getLine(y);
    const row = { cells: [] };
    if (line.isWrapped) row.cont = true;
    for (let x = 0; x < +cols; x++) {
      const c = line.getCell(x);
      if (!c || c.getWidth() === 0) continue;
      let fl = '';
      if (c.isBold()) fl += 'b';
      if (c.isDim()) fl += 'd';
      if (c.isItalic()) fl += 'i';
      if (c.isUnderline()) fl += 'u';
      if (c.isBlink()) fl += 'k';
      if (c.isInverse()) fl += 'r';
      if (c.isInvisible()) fl += 'h';
      if (c.isStrikethrough()) fl += 's';
      const cell = { t: c.getChars() || ' ', w: c.getWidth() };
      const fg = color(c, true), bg = color(c, false);
      if (fg) cell.fg = fg;
      if (bg) cell.bg = bg;
      if (fl) cell.fl = fl;
      row.cells.push(cell);
    }
    while (row.cells.length) {
      const c = row.cells[row.cells.length - 1];
      if (c.t === ' ' && !c.bg && !/[ru]/.test(c.fl || '')) row.cells.pop();
      else break;
    }
    out.push(row);
  }
  return out;
}

const core = term._core; // private, for state the public API does not expose
const m = term.modes;
const alt = term.buffer.active.type === 'alternate';
const state = {
  cols: +cols,
  rows: +rows,
  active: alt ? 'alternate' : 'primary',
  cursorX: term.buffer.active.cursorX,
  cursorY: term.buffer.active.cursorY,
  cursorVisible: !core.coreService.isCursorHidden,
  modes: {
    decckm_1: m.applicationCursorKeysMode,
    origin_6: m.originMode,
    wrap_7: m.wraparoundMode,
    cursor_visible_25: !core.coreService.isCursorHidden,
    mouse_x10_9: m.mouseTrackingMode === 'x10',
    mouse_1000: m.mouseTrackingMode === 'vt200',
    mouse_1002: m.mouseTrackingMode === 'drag',
    mouse_1003: m.mouseTrackingMode === 'any',
    mouse_sgr_1006: core.coreMouseService.activeEncoding === 'SGR',
    alt_1049: alt,
    bracketed_paste_2004: m.bracketedPasteMode,
  },
  activeRows: dumpBuffer(term.buffer.active),
};
if (alt) state.primaryRows = dumpBuffer(term.buffer.normal);
writeFileSync(outPath, JSON.stringify(state));
const b = core.buffer;
console.log(
  `xterm ${inPath}${uni ? ' (unicode11)' : ''}: parsed ${data.length} B in ${parseMs.toFixed(0)} ms; ` +
    `normal buffer lines=${term.buffer.normal.length}; scroll region=${b.scrollTop + 1};${b.scrollBottom + 1}; ` +
    `title=${JSON.stringify(title)}`,
);
