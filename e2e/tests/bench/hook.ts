// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The timing hook of scripts/term-bench.sh: an init script Playwright adds,
// never a page. In a terminal frame it keeps hold of xterm's Terminal and of
// the frame's peer connections, counts the bytes handed to xterm, and stamps
// a key's way from its keydown to the glyph. It is not lib/term-hook.ts: that
// one copies the screen into the DOM after every parsed write, which a flood
// would pay for.

import type { BrowserContext, Frame } from '@playwright/test';

export interface KeyTimes {
  timeout: boolean;
  /** From the browser making the event to this frame's first listener. */
  delivery: number;
  /** keydown to the first output holding the character reaching xterm.write. */
  write: number;
  /** keydown to that output parsed and the character on the screen's rows. */
  parsed: number;
  /** keydown to xterm's next render of rows. */
  render: number;
  /** keydown to the first task after that render: past the frame's own style, layout and paint. */
  paint: number;
  /** Spent in this hook's own checks before the render. */
  hook: number;
}

export interface Shown {
  /** Date.now() when the frame's document started. */
  frameStart: number;
  /** Date.now() when a peer connection of the frame first said it was connected. */
  connected: number;
  /** Date.now() of the first message on a data channel. */
  firstMessage: number;
  /** Date.now() when the rows first matched; the check runs every 4 ms. */
  correct: number;
  /** Date.now() of xterm's render of them. */
  rendered: number;
  /** Date.now() of xterm's first render with text on its rows. */
  firstRender: number;
  /** Rows of scrollback xterm holds itself. */
  scrollback: number;
}

export interface Wire {
  connections: number;
  /** Messages' bytes on the data channels: Lem's frames, headers included. */
  channel: number;
  messages: number;
  /** What the transport received: DTLS records, so SCTP and DTLS overhead too; no UDP or IP headers. */
  transport: number;
  /** Bytes handed to xterm.write. */
  xterm: number;
  renders: number;
}

interface B {
  term: { rows: number; cols: number; buffer: { active: { length: number; baseY: number; cursorY: number; viewportY: number; getLine(y: number): { translateToString(trim: boolean): string } | undefined } } } | null;
  written: number;
  renders: number;
  rows(): string[];
  armKey(ch: string): void;
  keyP: Promise<KeyTimes>;
  shownP: Promise<Shown>;
  waitFor(text: string): Promise<{ at: number; rendered: number }>;
  watchAsks(on: boolean): number;
  wire(): Promise<Wire>;
}

export function benchHook(): string {
  return `(() => {
  if (location.pathname !== '/__bb/term') return;
  const B = { term: null, pcs: [], written: 0, renders: 0, parses: 0, asks: 0, asking: false, key: null, keyP: null, connected: 0, firstMessage: 0, lastParsed: 0, lastRender: 0, firstRender: 0, frameStart: Date.now() };
  Object.defineProperty(window, '__tb', { value: B });
  // One listener a channel, gone after the first message: when the machine was first heard from.
  const heard = (ch) => {
    ch.addEventListener('message', () => {
      if (B.firstMessage === 0) B.firstMessage = Date.now();
    }, { once: true });
    return ch;
  };
  const PC = window.RTCPeerConnection;
  if (PC) {
    window.RTCPeerConnection = class extends PC {
      constructor(...a) {
        super(...a);
        B.pcs.push(this);
        this.addEventListener('connectionstatechange', () => {
          if (this.connectionState === 'connected' && B.connected === 0) B.connected = Date.now();
        });
        this.addEventListener('datachannel', (e) => heard(e.channel));
      }
      createDataChannel(...a) {
        return heard(super.createDataChannel(...a));
      }
    };
  }
  B.rows = () => {
    const t = B.term;
    const out = [];
    if (t === null) return out;
    const b = t.buffer.active;
    // xterm trims only cells never written; a terminal server pads rows with blanks.
    for (let i = 0; i < t.rows; i++) out.push((b.getLine(b.viewportY + i)?.translateToString(true) ?? '').trimEnd());
    return out;
  };
  const has = (ch) => B.rows().some((r) => r.includes(ch));
  B.armKey = (ch) => {
    B.keyP = new Promise((res) => {
      const k = { ch, code: ch.charCodeAt(0), t0: 0, ev: 0, tWrite: 0, tParsed: 0, tRender: 0, hook: 0, res };
      B.key = k;
      setTimeout(() => {
        if (B.key !== k) return;
        B.key = null;
        res({ timeout: true, delivery: 0, write: 0, parsed: 0, render: 0, paint: 0, hook: 0 });
      }, 5000);
    });
  };
  addEventListener('keydown', (e) => {
    const k = B.key;
    if (k === null || k.t0 !== 0 || e.key !== k.ch) return;
    k.t0 = performance.now();
    k.ev = e.timeStamp;
  }, true);
  const keyParsed = (k) => {
    const t = performance.now();
    if (has(k.ch)) {
      k.tParsed = t;
      const d = B.term.onRender(() => {
        d.dispose();
        k.tRender = performance.now();
        const mc = new MessageChannel();
        mc.port1.onmessage = () => {
          const tPaint = performance.now();
          if (B.key === k) B.key = null;
          k.res({ timeout: false, delivery: k.t0 - k.ev, write: k.tWrite - k.t0, parsed: k.tParsed - k.t0, render: k.tRender - k.t0, paint: tPaint - k.t0, hook: k.hook });
        };
        mc.port2.postMessage(0);
      });
    }
    k.hook += performance.now() - t;
  };
  let shown = null;
  B.shownP = new Promise((res) => { shown = res; });
  const watch = () => {
    const src = window.__tbExpect;
    if (typeof src !== 'string') return;
    const re = new RegExp(src);
    const timer = setInterval(() => {
      if (!re.test(B.rows().join('\\n'))) return;
      clearInterval(timer);
      const correct = Date.now();
      const done = (rendered) => shown({ frameStart: B.frameStart, connected: B.connected, firstMessage: B.firstMessage, correct, rendered, firstRender: B.firstRender, scrollback: B.term.buffer.active.length - B.term.rows });
      // The render of the write that made the rows right may have come before this check did.
      if (B.lastRender >= B.lastParsed && B.lastRender !== 0) done(Math.min(B.lastRender, correct));
      else {
        const d = B.term.onRender(() => {
          d.dispose();
          done(Date.now());
        });
      }
    }, 4);
  };
  // The mark is a short line of its own, and a result of some length and the
  // prompt follow it: a screenful back from the cursor holds it at any width
  // a terminal has. Looked for only after xterm parsed something new, so a
  // flood pays for one look every 4 ms at most.
  B.waitFor = (text) => new Promise((res) => {
    let seen = -1;
    const timer = setInterval(() => {
      if (B.parses === seen) return;
      seen = B.parses;
      const t = B.term;
      const b = t.buffer.active;
      let found = false;
      for (let y = b.baseY + b.cursorY; y >= 0 && y > b.baseY + b.cursorY - t.rows && !found; y--) {
        found = (b.getLine(y)?.translateToString(true) ?? '').includes(text);
      }
      if (!found) return;
      clearInterval(timer);
      const at = Date.now();
      if (B.lastRender >= B.lastParsed) res({ at, rendered: Math.min(B.lastRender, at) });
      else {
        const d = t.onRender(() => {
          d.dispose();
          res({ at, rendered: Date.now() });
        });
      }
    }, 4);
  });
  // Cursor position requests handed to xterm while this is on: none means the
  // machine answered them itself. One cut in two by a write's end is missed.
  const latin = new TextDecoder('latin1');
  B.watchAsks = (on) => {
    B.asking = on;
    if (on) B.asks = 0;
    return B.asks;
  };
  B.wire = async () => {
    const w = { connections: 0, channel: 0, messages: 0, transport: 0, xterm: B.written, renders: B.renders };
    for (const pc of B.pcs) {
      if (pc.connectionState !== 'connected') continue;
      w.connections++;
      (await pc.getStats()).forEach((r) => {
        if (r.type === 'data-channel') {
          w.channel += r.bytesReceived;
          w.messages += r.messagesReceived;
        }
        if (r.type === 'transport') w.transport += r.bytesReceived;
      });
    }
    return w;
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
          B.term = this;
        }
        open(el) {
          super.open(el);
          this.onRender(() => {
            B.renders++;
            B.lastRender = Date.now();
            if (B.firstRender === 0 && B.rows().some((r) => r !== '')) B.firstRender = B.lastRender;
          });
          watch();
        }
        write(data, cb) {
          const n = typeof data === 'string' ? data.length : data.byteLength;
          B.written += n;
          const k = B.key;
          let mine = false;
          if (k !== null && k.t0 !== 0 && k.tParsed === 0 && (typeof data === 'string' ? data.includes(k.ch) : data.includes(k.code))) {
            if (k.tWrite === 0) k.tWrite = performance.now();
            mine = true;
          }
          if (B.asking) B.asks += (typeof data === 'string' ? data : latin.decode(data)).split('\\x1b[6n').length - 1;
          return super.write(data, () => {
            B.lastParsed = Date.now();
            B.parses++;
            if (mine && k.tParsed === 0) keyParsed(k);
            cb?.();
          });
        }
      };
    },
  });
})();`;
}

export async function hookBench(context: BrowserContext): Promise<void> {
  await context.addInitScript({ content: benchHook() });
}

/** For frames loaded from now on. Init scripts run in the order added, and the hook reads this only once xterm is open. */
export async function expectRows(context: BrowserContext, pattern: RegExp): Promise<void> {
  await context.addInitScript({ content: `window.__tbExpect = ${JSON.stringify(pattern.source)};` });
}

export const rows = (f: Frame): Promise<string[]> => f.evaluate(() => (window as unknown as { __tb: B }).__tb.rows());
export const hasTerm = (f: Frame): Promise<boolean> => f.evaluate(() => (window as unknown as { __tb?: B }).__tb?.term != null).catch(() => false);
export const armKey = (f: Frame, ch: string): Promise<void> => f.evaluate((c) => (window as unknown as { __tb: B }).__tb.armKey(c), ch);
export const keyTimes = (f: Frame): Promise<KeyTimes> => f.evaluate(() => (window as unknown as { __tb: B }).__tb.keyP);
export const shown = (f: Frame): Promise<Shown> => f.evaluate(() => (window as unknown as { __tb: B }).__tb.shownP);
export const waitFor = (f: Frame, text: string): Promise<{ at: number; rendered: number }> =>
  f.evaluate((t) => (window as unknown as { __tb: B }).__tb.waitFor(t), text);
export const watchAsks = (f: Frame, on: boolean): Promise<number> => f.evaluate((o) => (window as unknown as { __tb: B }).__tb.watchAsks(o), on);
export const wire = (f: Frame): Promise<Wire> => f.evaluate(() => (window as unknown as { __tb: B }).__tb.wire());
