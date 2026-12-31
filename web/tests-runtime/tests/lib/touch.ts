// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Real touches through CDP on Chromium only. Elsewhere synthetic events: a
// plain Event carrying the touch lists where there is no Touch constructor
// (Playwright's WebKit), which is all term.js reads. They prove nothing about
// the engine's own touch dispatch, page zoom or long press.

import { shown } from './screen.ts';
import type { CDPSession, Frame, Page } from '@playwright/test';

export interface Pt {
  x: number;
  y: number;
}

type TouchType = 'start' | 'move' | 'end';

// Points are in frame coordinates.
export class Finger {
  private constructor(
    private readonly page: Page,
    private readonly f: Frame,
    private readonly cdp: CDPSession | null,
    private readonly origin: Pt,
  ) {}

  static async on(page: Page, f: Frame, browserName: string): Promise<Finger> {
    const box = await (await f.frameElement()).boundingBox();
    if (box === null) throw new Error('the frame has no box');
    if (browserName === 'chromium') return new Finger(page, f, await page.context().newCDPSession(page), { x: box.x, y: box.y });
    return new Finger(page, f, null, { x: box.x, y: box.y });
  }

  async fire(type: TouchType, pts: Pt[]): Promise<void> {
    if (this.cdp !== null) {
      await this.cdpTouch(type, pts);
      return;
    }
    await this.synthetic([{ type, pts }]);
  }

  private async together(events: { type: TouchType; pts: Pt[] }[]): Promise<void> {
    if (this.cdp === null) await this.synthetic(events);
    else await Promise.all(events.map(({ type, pts }) => this.cdpTouch(type, pts)));
  }

  // CDP's timestamp is in seconds since the epoch.
  private async cdpTouch(type: TouchType, pts: Pt[], timestamp?: number): Promise<void> {
    if (this.cdp === null) throw new Error('no CDP session');
    const touchPoints = type === 'end' ? [] : pts.map((p, i) => ({ x: this.origin.x + p.x, y: this.origin.y + p.y, id: i + 1 }));
    const cdpType = ({ start: 'touchStart', move: 'touchMove', end: 'touchEnd' } as const)[type];
    await this.cdp.send('Input.dispatchTouchEvent', { type: cdpType, touchPoints, ...(timestamp === undefined ? {} : { timestamp }) });
  }

  // `ago` backdates an event's timeStamp, as a touch screen stamps the input's time.
  private async synthetic(events: { type: TouchType; pts: Pt[]; ago?: number }[]): Promise<void> {
    await this.f.evaluate((events) => {
      const w = window as unknown as { __touchTarget?: Element; __last?: { x: number; y: number }[] };
      let hasTouch = false;
      try {
        hasTouch = new Touch({ identifier: 1, target: document.body, clientX: 0, clientY: 0 }) instanceof Touch && typeof TouchEvent === 'function';
      } catch {
        hasTouch = false;
      }
      const at = performance.now();
      for (const { type, pts, ago } of events) {
        const p0 = pts[0] ?? { x: 0, y: 0 };
        if (type === 'start') w.__touchTarget = document.elementFromPoint(p0.x, p0.y) ?? document.body;
        const target = w.__touchTarget ?? document.body;
        const mk = (p: { x: number; y: number }, i: number) => {
          const init = { identifier: i + 1, target, clientX: p.x, clientY: p.y, pageX: p.x, pageY: p.y, screenX: p.x, screenY: p.y };
          return hasTouch ? new Touch(init) : init;
        };
        const now = type === 'end' ? [] : pts.map(mk);
        const changed = type === 'end' ? (w.__last ?? []).map(mk) : now;
        w.__last = pts;
        const lists = { touches: now, targetTouches: now, changedTouches: changed };
        let e: Event;
        if (hasTouch) {
          e = new TouchEvent(`touch${type}`, { ...(lists as unknown as TouchEventInit), bubbles: true, cancelable: true });
        } else {
          e = new Event(`touch${type}`, { bubbles: true, cancelable: true });
          for (const [k, v] of Object.entries(lists)) Object.defineProperty(e, k, { value: v });
        }
        if (ago !== undefined) Object.defineProperty(e, 'timeStamp', { value: at - ago });
        target.dispatchEvent(e);
      }
    }, events);
  }

  // term.js takes the release velocity from the events' timestamps, so they
  // are set explicitly: sent one round trip a step, a loaded runner spread
  // the steps hundreds of ms apart and nothing coasted.
  async flick(from: Pt, to: Pt, { steps = 4, stepMs = 16 } = {}): Promise<void> {
    const at = (i: number): Pt => ({ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps });
    if (this.cdp !== null) {
      const t0 = Date.now() - steps * stepMs;
      await this.cdpTouch('start', [from], t0 / 1000);
      for (let i = 1; i <= steps; i++) await this.cdpTouch('move', [at(i)], (t0 + i * stepMs) / 1000);
      await this.cdpTouch('end', [to], (t0 + steps * stepMs) / 1000);
      return;
    }
    const events: { type: TouchType; pts: Pt[]; ago: number }[] = [{ type: 'start', pts: [from], ago: steps * stepMs }];
    for (let i = 1; i <= steps; i++) events.push({ type: 'move', pts: [at(i)], ago: (steps - i) * stepMs });
    events.push({ type: 'end', pts: [to], ago: 0 });
    await this.synthetic(events);
  }

  // The default hold is past term.js's LONG_PRESS.
  async press(at: Pt, holdMs = 700): Promise<void> {
    await this.fire('start', [at]);
    await this.page.waitForTimeout(holdMs);
    await this.fire('end', [at]);
  }

  // The pause before the lift keeps it from coasting like a flick.
  // Chromium holds a touch's moves back until it is 15 px from where it began. Sent one round trip a
  // step, a loaded machine kept it nearer than that for longer than term.js's LONG_PRESS: so the
  // moves up to there go with the start.
  async drag(from: Pt, to: Pt, { steps = 12, stepMs = 16, pauseMs = 250 } = {}): Promise<void> {
    const at = (i: number): Pt => ({ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps });
    const away = Math.min(steps, Math.floor((16 * steps) / Math.hypot(to.x - from.x, to.y - from.y)) + 1);
    const first = Array.from({ length: away }, (_, i) => ({ type: 'move' as TouchType, pts: [at(i + 1)] }));
    await this.together([{ type: 'start', pts: [from] }, ...first]);
    for (let i = away + 1; i <= steps; i++) {
      if (stepMs > 0) await this.page.waitForTimeout(stepMs);
      await this.fire('move', [at(i)]);
    }
    if (pauseMs > 0) await this.page.waitForTimeout(pauseMs);
    await this.fire('end', [to]);
  }

  async pinch(c: Pt, a: number, b: number, steps = 8): Promise<void> {
    const at = (s: number) => [{ x: c.x - s / 2, y: c.y }, { x: c.x + s / 2, y: c.y }];
    await this.fire('start', [{ x: c.x - a / 2, y: c.y }]);
    await this.fire('start', at(a));
    for (let i = 1; i <= steps; i++) {
      await this.fire('move', at(a + ((b - a) * i) / steps));
      await this.page.waitForTimeout(16);
    }
    await this.fire('end', at(b));
  }
}

/** A finger on the dashboard's own page, in page coordinates: down at from, by steps to to, then
 * lifted after pauseMs. The times are the events' own, so a loaded machine changes none. Real
 * touches on Chromium; elsewhere pointer events of the script's. */
export async function pageDrag(
  page: Page,
  browserName: string,
  from: Pt,
  to: Pt,
  { steps = 12, stepMs = 16, pauseMs = 250, lift = true } = {},
): Promise<void> {
  const total = steps * stepMs + pauseMs;
  const events = [
    { type: 'start' as TouchType, ...from, ago: total },
    ...Array.from({ length: steps }, (_, i) => ({
      type: 'move' as TouchType,
      x: from.x + ((to.x - from.x) * (i + 1)) / steps,
      y: from.y + ((to.y - from.y) * (i + 1)) / steps,
      ago: total - (i + 1) * stepMs,
    })),
    ...(lift ? [{ type: 'end' as TouchType, ...to, ago: 0 }] : []),
  ];
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    const now = Date.now();
    for (const { type, x, y, ago } of events) {
      const cdpType = ({ start: 'touchStart', move: 'touchMove', end: 'touchEnd' } as const)[type];
      await cdp.send('Input.dispatchTouchEvent', { type: cdpType, touchPoints: type === 'end' ? [] : [{ x, y, id: 1 }], timestamp: (now - ago) / 1000 });
    }
    return;
  }
  await page.evaluate((events) => {
    const [first] = events;
    const target = first === undefined ? null : document.elementFromPoint(first.x, first.y);
    const now = performance.now();
    for (const { type, x, y, ago } of events) {
      const e = new PointerEvent(({ start: 'pointerdown', move: 'pointermove', end: 'pointerup' } as const)[type], {
        bubbles: true, cancelable: true, button: type === 'move' ? -1 : 0, pointerId: 51, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y,
      });
      Object.defineProperty(e, 'timeStamp', { value: now - ago });
      target?.dispatchEvent(e);
    }
  }, events);
}

// Reads the terminal through the terminal hook (lib/term-hook.ts), whoever draws it.
export async function grid(f: Frame) {
  const [g, font] = await Promise.all([shown(f), f.evaluate(() => (window as unknown as { __lemT?: { term: { options: { fontSize?: number } } | null } }).__lemT?.term?.options.fontSize ?? 0)]);
  return { ...g.box, rows: g.rows, font, vw: await f.evaluate(() => innerWidth) };
}

// From what the screen shows and the grid's box, so it works with any renderer.
export async function cellOf(f: Frame, text: string, at = 0): Promise<Pt> {
  const g = await shown(f);
  let p: Pt | null = null;
  for (let i = g.rows - 1; i >= 0 && p === null; i--) {
    const c = (g.lines[i] ?? '').indexOf(text);
    if (c >= 0) p = { x: g.box.left + ((c + at + 0.5) * g.box.width) / g.cols, y: g.box.top + ((i + 0.5) * g.box.height) / g.rows };
  }
  if (p === null) throw new Error(`no ${text} on the screen`);
  return p;
}

export async function blankAfterPrompt(f: Frame, n = 20): Promise<Pt> {
  const a = await cellOf(f, '$ ', 0);
  const b = await cellOf(f, '$ ', 1);
  return { x: a.x + n * (b.x - a.x), y: a.y };
}
