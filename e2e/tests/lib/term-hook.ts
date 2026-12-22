// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// xterm's WebGL renderer keeps no text in the DOM, so this init script (added
// by Playwright, never by a page) mirrors the screen's rows as text in
// `.lem-test-rows`, counts what xterm was handed and has parsed (__lemT), and
// can hold parse callbacks back to stand for a viewer that grants no credit.
// Renderer 'auto' lets term.js choose (the DOM here, as the containers' GL is
// software); 'dom' hides WebGL; 'webgl' passes the software GL off as a GPU.
// web/tests-runtime/tests/lib/term-hook.ts and e2e/tests/lib/term-hook.ts are
// the same file.

import type { BrowserContext, Frame } from '@playwright/test';

export type Renderer = 'auto' | 'dom' | 'webgl';

const asked = process.env.RT_TERM_RENDERER || process.env.E2E_TERM_RENDERER || 'auto';
if (asked !== 'auto' && asked !== 'dom' && asked !== 'webgl') throw new Error(`RT_TERM_RENDERER: auto, dom or webgl, not ${asked}`);
export const RENDERER: Renderer = asked;
// RT_TERM_ROWS=on: term.js's developers' switch on, so a terminal draws the row stream where
// the engine offers it; the mirror then reads the rows' own text.
const ROWS = (process.env.RT_TERM_ROWS || process.env.E2E_TERM_ROWS || '') === 'on';

/** Runs in every frame of the context and acts only in a terminal frame. */
export function termHook(renderer: Renderer = RENDERER): string {
  return `(() => {
  if (location.pathname !== '/__bb/term') return;
  if (${JSON.stringify(ROWS)}) {
    try { localStorage.setItem('lem.term.rows.v1', 'on'); } catch (e) {}
  }
  if (${JSON.stringify(renderer)} === 'dom') {
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      return type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl' ? null : get.call(this, type, ...rest);
    };
  }
  if (${JSON.stringify(renderer)} === 'webgl') {
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, opts, ...rest) {
      if ((type === 'webgl2' || type === 'webgl') && opts && opts.failIfMajorPerformanceCaveat) opts = { ...opts, failIfMajorPerformanceCaveat: false };
      return get.call(this, type, opts, ...rest);
    };
    for (const C of [window.WebGL2RenderingContext, window.WebGLRenderingContext]) {
      if (!C) continue;
      const param = C.prototype.getParameter;
      C.prototype.getParameter = function (p) {
        // UNMASKED_RENDERER_WEBGL, RENDERER: a name in no SOFTWARE_GL entry
        return p === 0x9246 || p === 0x1f01 ? 'Lem test GPU (stand-in)' : param.call(this, p);
      };
    }
  }
  const T = { term: null, pending: 0, maxPending: 0, written: 0, parsed: 0, stall: false, held: [] };
  Object.defineProperty(window, '__lemT', { value: T });
  // screen() is what the terminal shows, whoever draws it: xterm.js, or the rows of the row
  // stream (.lem-rows, whose text is its screen-reader mirror). box is the grid's on the page;
  // lines are the rows' text, a wide character's second cell left out, as xterm.js's
  // translateToString leaves it.
  T.screen = () => {
    const rows = document.querySelector('.lem-rows');
    if (rows !== null) {
      const d = rows.dataset;
      const [cols, n] = (d.grid ?? '0x0').split('x').map(Number);
      const [cx, cy] = (d.cursor ?? '0,0').split(',').map(Number);
      // The mirror drops the blanks at a row's end; xterm.js's translateToString(false) keeps them.
      const lines = [...(rows.querySelector('[role=document]')?.children ?? [])].map((e) => (e.textContent ?? '').padEnd(cols, ' '));
      const r = rows.getBoundingClientRect();
      return { by: 'rows', box: { left: r.left, top: r.top, width: r.width, height: r.height }, cols, rows: n, lines, cursor: { x: cx, y: cy }, screen: d.screen ?? 'normal' };
    }
    const term = T.term;
    const s = document.querySelector('.xterm-screen')?.getBoundingClientRect();
    const b = term?.buffer.active;
    const lines = [];
    for (let i = 0; term && i < term.rows; i++) lines.push(b.getLine(b.viewportY + i)?.translateToString(false) ?? '');
    return { by: 'xterm', box: { left: s?.left ?? 0, top: s?.top ?? 0, width: s?.width ?? 0, height: s?.height ?? 0 }, cols: term?.cols ?? 0, rows: term?.rows ?? 0, lines, cursor: { x: b?.cursorX ?? 0, y: b?.cursorY ?? 0 }, screen: b?.type ?? 'normal' };
  };
  const mirror = (term) => {
    const box = document.createElement('div');
    box.className = 'lem-test-rows';
    box.setAttribute('aria-hidden', 'true');
    box.style.cssText = 'position:fixed;left:-100000px;top:0;white-space:pre;font:12px monospace;pointer-events:none;';
    document.body.append(box);
    let queued = false;
    const draw = () => {
      queued = false;
      const rows = document.querySelector('.lem-rows [role=document]');
      if (rows !== null) {
        const n = rows.children.length;
        while (box.children.length < n) box.append(document.createElement('div'));
        while (box.children.length > n) box.lastChild.remove();
        for (let i = 0; i < n; i++) {
          const t = rows.children[i].textContent;
          if (box.children[i].textContent !== t) box.children[i].textContent = t;
        }
        return;
      }
      const b = term.buffer.active;
      while (box.children.length < term.rows) box.append(document.createElement('div'));
      while (box.children.length > term.rows) box.lastChild.remove();
      for (let i = 0; i < term.rows; i++) {
        const t = b.getLine(b.viewportY + i)?.translateToString(true) ?? '';
        const d = box.children[i];
        if (d.textContent !== t) d.textContent = t;
      }
    };
    const soon = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(draw);
    };
    term.onWriteParsed?.(soon);
    term.onRender(soon);
    term.onScroll(soon);
    term.onResize(soon);
    // The rows say nothing to xterm.js's events, and the page may turn them on by itself: wherever
    // they are drawn, their text is read a few times a second.
    setInterval(() => {
      if (document.querySelector('.lem-rows') !== null) soon();
    }, 100);
    draw();
  };
  let Base;
  Object.defineProperty(window, 'Terminal', {
    configurable: true,
    enumerable: true,
    get: () => Base,
    set(v) {
      Base = class extends v {
        constructor(...a) {
          super(...a);
          T.term = this;
        }
        open(el) {
          super.open(el);
          mirror(this);
        }
        write(data, cb) {
          const n = typeof data === 'string' ? data.length : data.byteLength;
          T.pending += n;
          T.written += n;
          if (T.pending > T.maxPending) T.maxPending = T.pending;
          return super.write(data, () => {
            T.pending -= n;
            T.parsed += n;
            if (T.stall && cb) T.held.push(cb);
            else cb?.();
          });
        }
      };
    },
  });
})();`;
}

export async function hookContext(context: BrowserContext, renderer: Renderer = RENDERER): Promise<void> {
  await context.addInitScript({ content: termHook(renderer) });
}

export interface TermStats {
  pending: number;
  maxPending: number;
  written: number;
  parsed: number;
  held: number;
  renderer: 'webgl' | 'dom' | 'none';
  cols: number;
  rows: number;
}

export function termStats(f: Frame): Promise<TermStats> {
  return f.evaluate(() => {
    const T = (window as unknown as { __lemT?: { term: { cols: number; rows: number } | null; pending: number; maxPending: number; written: number; parsed: number; held: unknown[] } }).__lemT;
    if (T === undefined) throw new Error('no terminal hook in this frame');
    if (T.term === null) throw new Error('the hook wrapped no Terminal: term.js made one some other way');
    const said = (document.getElementById('terminal') as HTMLElement | null)?.dataset['renderer'];
    const renderer = said === 'webgl' ? 'webgl' : said === 'dom' || document.querySelector('.xterm-rows') ? 'dom' : 'none';
    return { pending: T.pending, maxPending: T.maxPending, written: T.written, parsed: T.parsed, held: T.held.length, renderer, cols: T.term?.cols ?? 0, rows: T.term?.rows ?? 0 } as const;
  });
}

/** While xterm's parse callbacks are held, term.js grants no credit back. */
export function stall(f: Frame, on: boolean): Promise<void> {
  return f.evaluate((v) => {
    const T = (window as unknown as { __lemT: { stall: boolean; held: (() => void)[] } }).__lemT;
    T.stall = v;
    if (!v) for (const cb of T.held.splice(0)) cb();
  }, on);
}

/** Neither renderer keeps the selection in a DOM a spec can rely on. */
export function selected(f: Frame): Promise<boolean> {
  return f.evaluate(() => (window as unknown as { __lemT: { term: { hasSelection(): boolean } | null } }).__lemT.term?.hasSelection() === true);
}

/** `clicks` 0 only moves the mouse there; a link opens on Ctrl+click. */
export async function clickText(
  f: Frame,
  text: string,
  { clicks = 1, which = 'first' as 'first' | 'last', mod = null as 'Control' | 'Meta' | null } = {},
): Promise<void> {
  const p = await textPoint(f, text, which);
  const page = f.page();
  await page.mouse.move(p.x, p.y, { steps: 2 });
  if (clicks === 0) return;
  if (mod !== null) await page.keyboard.down(mod);
  try {
    await page.mouse.click(p.x, p.y, { clickCount: clicks });
  } finally {
    if (mod !== null) await page.keyboard.up(mod);
  }
}

export async function textPoint(f: Frame, text: string, which: 'first' | 'last' = 'first'): Promise<{ x: number; y: number }> {
  const at = await f.evaluate(
    ([t, w]) => {
      const T = (window as unknown as { __lemT: { term: { cols: number; rows: number; buffer: { active: { viewportY: number; getLine(y: number): { translateToString(trim: boolean): string } | undefined } } } | null } }).__lemT;
      const term = T.term;
      if (term === null) return null;
      const b = term.buffer.active;
      let hit: { row: number; col: number } | null = null;
      for (let i = 0; i < term.rows; i++) {
        const line = b.getLine(b.viewportY + i)?.translateToString(false) ?? '';
        const col = line.indexOf(t);
        if (col < 0) continue;
        hit = { row: i, col };
        if (w === 'first') break;
      }
      return hit === null ? null : { ...hit, cols: term.cols, rows: term.rows };
    },
    [text, which] as const,
  );
  if (at === null) throw new Error(`"${text}" is not on the terminal's screen`);
  // The grid drawn: the rows where they draw it (their cell is whole device pixels), else xterm.js's screen.
  const box = await f.locator('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen').boundingBox();
  if (box === null) throw new Error('no grid');
  return { x: box.x + ((at.col + text.length / 2) * box.width) / at.cols, y: box.y + ((at.row + 0.5) * box.height) / at.rows };
}
