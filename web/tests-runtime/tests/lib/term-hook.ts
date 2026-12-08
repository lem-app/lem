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

// The terminal frame as the specs read it, whatever xterm draws with.
// xterm's DOM renderer kept the screen's text in `.xterm-rows`; its WebGL
// renderer (term.js uses it where the browser can) draws into a canvas and
// keeps no text in the DOM. So every terminal frame gets, from an init
// script the test adds (never from the page), a mirror of the screen's rows
// as text, `.lem-test-rows` (one div a row, off screen, updated as xterm
// parses and draws), and the specs read that instead of `.xterm-rows`.
//
// The same script counts what term.js hands xterm and xterm has parsed
// (window.__lemT: pending, the most pending at once, written, parsed),
// for the backpressure specs, and can hold xterm's parse callbacks back
// (stall), standing for a viewer whose frame has stopped granting credit.
// The renderer (RT_TERM_RENDERER, or renderer):
//   - 'auto' (the default): the page as it is; term.js chooses. In these
//     containers the GL is software (Chromium's SwiftShader, WebKit's
//     software GL; Firefox has none), so it chooses the DOM, as it would
//     for a user with no GPU.
//   - 'dom': WebGL unavailable in the frame (getContext answers null).
//   - 'webgl': the software GL passed off as a GPU (the performance-caveat
//     option dropped, the renderer's name replaced), so term.js draws with
//     WebGL here and its loss, release and slow paths can be tested.
// Only this script, which Playwright adds and no page can, does any of it:
// term.js itself takes no renderer from anything it is given.
//
// web/tests-runtime/tests/lib/term-hook.ts and e2e/tests/lib/term-hook.ts are
// the same file.

import type { BrowserContext, Frame } from '@playwright/test';

export type Renderer = 'auto' | 'dom' | 'webgl';

const asked = process.env.RT_TERM_RENDERER || process.env.E2E_TERM_RENDERER || 'auto';
if (asked !== 'auto' && asked !== 'dom' && asked !== 'webgl') throw new Error(`RT_TERM_RENDERER: auto, dom or webgl, not ${asked}`);
export const RENDERER: Renderer = asked;

/** The init script (a string: it runs in every frame of the context, and acts only in a terminal frame). */
export function termHook(renderer: Renderer = RENDERER): string {
  return `(() => {
  if (location.pathname !== '/__bb/term') return;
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
  const mirror = (term) => {
    const box = document.createElement('div');
    box.className = 'lem-test-rows';
    box.setAttribute('aria-hidden', 'true');
    box.style.cssText = 'position:fixed;left:-100000px;top:0;white-space:pre;font:12px monospace;pointer-events:none;';
    document.body.append(box);
    let queued = false;
    const draw = () => {
      queued = false;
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

/** Adds the hook to a context, before any of its pages load. */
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

/** The hook's counts, and which renderer draws (term.js's word for it). */
export function termStats(f: Frame): Promise<TermStats> {
  return f.evaluate(() => {
    const T = (window as unknown as { __lemT?: { term: { cols: number; rows: number } | null; pending: number; maxPending: number; written: number; parsed: number; held: unknown[] } }).__lemT;
    if (T === undefined) throw new Error('no terminal hook in this frame');
    // The hook wrapped the Terminal term.js made, or every read is empty.
    if (T.term === null) throw new Error('the hook wrapped no Terminal: term.js made one some other way');
    // term.js says which renderer draws (#terminal's data-renderer); before
    // xterm 6 there was only the DOM's.
    const said = (document.getElementById('terminal') as HTMLElement | null)?.dataset['renderer'];
    const renderer = said === 'webgl' ? 'webgl' : said === 'dom' || document.querySelector('.xterm-rows') ? 'dom' : 'none';
    return { pending: T.pending, maxPending: T.maxPending, written: T.written, parsed: T.parsed, held: T.held.length, renderer, cols: T.term?.cols ?? 0, rows: T.term?.rows ?? 0 } as const;
  });
}

/** Holds (true) or releases (false) xterm's parse callbacks in the frame: while held, term.js grants no credit back. */
export function stall(f: Frame, on: boolean): Promise<void> {
  return f.evaluate((v) => {
    const T = (window as unknown as { __lemT: { stall: boolean; held: (() => void)[] } }).__lemT;
    T.stall = v;
    if (!v) for (const cb of T.held.splice(0)) cb();
  }, on);
}

/** Whether xterm has a selection (either renderer draws it; neither keeps it in a DOM a spec can rely on). */
export function selected(f: Frame): Promise<boolean> {
  return f.evaluate(() => (window as unknown as { __lemT: { term: { hasSelection(): boolean } | null } }).__lemT.term?.hasSelection() === true);
}

/**
 * Moves the mouse onto `text` on the screen (textPoint), then clicks it `clicks` times (0: only moves there),
 * with `mod` held if given (a link opens on Ctrl+click: 'Control').
 */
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

/** Where `text` is on the screen (its first or last showing, by the buffer), in the page's coordinates: the middle of its cells. */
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
  const box = await f.locator('.xterm-screen').boundingBox();
  if (box === null) throw new Error('no xterm screen');
  return { x: box.x + ((at.col + text.length / 2) * box.width) / at.cols, y: box.y + ((at.row + 0.5) * box.height) / at.rows };
}
