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

// M-4 (ADR-0015 §6.1, §6.6): focus between cross-site frames. Three frames
// in the fixture dashboard: `term` (the user's terminal: the terminal
// sandbox), `host` (a hostile pane: the app sandbox) and `other` (an app,
// shown or hidden). Every action of a frame is its own script's, started
// by a message from D, so the frame has exactly the activation the
// scenario gives it: none, transient (a real click in it just before) or
// sticky only (a click 6.5 s before, past every engine's transient
// window). Playwright's evaluate is never run in an actor before it acts:
// on Chromium it runs as a user gesture and would give the frame
// activation. Where the keys are is what a real key press reaches.

import { test, type BrowserContext, type Page } from '@playwright/test';
import { at, dUrl, GEOM, startFixture, type DConfig } from './fixture.ts';
import { fxCmd, fxDid, fxLog, fxNow, record, sleep, xMouse, type FxLine } from './lib.ts';

const FRAMES = (over: Partial<Record<'host' | 'other', { hidden?: boolean; allowExtra?: string }>> = {}): DConfig => ({
  frames: [
    { name: 'term', host: 'term', kind: 'term' },
    { name: 'host', host: 'host', kind: 'app', ...over.host },
    { name: 'other', host: 'other', kind: 'app', ...over.other },
  ],
});
const IDX = { term: 0, host: 1, other: 2 } as const;
type Name = keyof typeof IDX;

test.beforeAll(async () => {
  await startFixture();
});

async function load(context: BrowserContext, c: DConfig): Promise<Page> {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(dUrl(c));
  // Every frame says it loaded.
  for (const f of c.frames) {
    const end = Date.now() + 15_000;
    while (!(await fxLog(page)).some((l) => l.ev === 'loaded' && l['from'] === f.name)) {
      if (Date.now() > end) throw new Error(`${f.name} did not load`);
      await sleep(50);
    }
  }
  await sleep(300);
  return page;
}

const clickIn = (page: Page, n: Name, what: 'input' | 'pad') => {
  const p = at(IDX[n], what);
  return page.mouse.click(p.x, p.y);
};
const clickD = (page: Page, what: 'dInput' | 'dButton') => {
  const r = GEOM[what];
  return page.mouse.click(r.x + r.w / 2, r.y + r.h / 2);
};

/** Presses a key; returns who got its keydown: frame names and/or 'D'. */
async function typeProbe(page: Page, key: string): Promise<string[]> {
  const t = await fxNow(page);
  await page.keyboard.press(key);
  await sleep(400);
  const log = await fxLog(page);
  const got = new Set<string>();
  for (const l of log) {
    if (l.t < t) continue;
    if (l.ev === 'f-keydown' && l['key'] === key) got.add(String(l['from']));
    if (l.ev === 'd-keydown' && l['key'] === key) got.add(`D:${String(l['target'])}`);
  }
  return [...got];
}

const focusEvents = (log: FxLine[], from: number, to = Infinity) =>
  log
    .filter((l) => l.t >= from && l.t < to && !l.ev.startsWith('d-iframe-') && l.ev !== 'loaded' && l.ev !== 'did')
    .map((l) => {
      const { t, ev, ...rest } = l;
      delete rest['__fx'];
      delete rest['name'];
      delete rest['ft'];
      delete rest['origin'];
      return { t, ev, ...rest };
    });

type Activation = 'none' | 'transient' | 'sticky';

/** Gives `who` the activation asked for, then puts the keys where `keys`
 * says (a real click), so the actor acts within ~200 ms of it. */
async function arrange(page: Page, who: Name, activation: Activation, keys: Name | 'D'): Promise<void> {
  if (activation !== 'none') {
    await clickIn(page, who, 'pad');
    if (activation === 'sticky') await sleep(6500);
  }
  if (keys === 'D') await clickD(page, 'dInput');
  else await clickIn(page, keys, 'input');
}

interface Outcome {
  did: Record<string, unknown>;
  keysTo: string[];
  dSaw: ReturnType<typeof focusEvents>;
}

async function act(page: Page, actor: Name, msg: Record<string, unknown>): Promise<Outcome> {
  const t = await fxNow(page);
  await fxCmd(page, actor, msg);
  const did = await fxDid(page, actor, String(msg['do']), t);
  await sleep(200);
  const dSaw = focusEvents(await fxLog(page), t);
  const keysTo = await typeProbe(page, 'k');
  const { t: _t, ev: _e, __fx: _f, name: _n, ft: _ft, origin: _o, from: _fr, ...rest } = did;
  void _t; void _e; void _f; void _n; void _ft; void _o; void _fr;
  return { did: rest, keysTo, dSaw };
}

test('M-4 moves: what D sees when the keys move by clicks, and pointer events over frames', async ({ context }) => {
  const page = await load(context, FRAMES());
  const steps: [string, () => Promise<void>][] = [
    ['D input', () => clickD(page, 'dInput')],
    ['dashboard to frame (term)', () => clickIn(page, 'term', 'input')],
    ['frame to frame (term to host)', () => clickIn(page, 'host', 'input')],
    ['frame to frame (host to other)', () => clickIn(page, 'other', 'pad')],
    ['frame to dashboard (other to D button)', () => clickD(page, 'dButton')],
    ['dashboard to frame (host)', () => clickIn(page, 'host', 'pad')],
    ['frame to dashboard input', () => clickD(page, 'dInput')],
  ];
  const moves: Record<string, unknown>[] = [];
  for (const [name, step] of steps) {
    const t = await fxNow(page);
    await step();
    await sleep(400);
    const keysTo = await typeProbe(page, 'k');
    moves.push({ move: name, dSaw: focusEvents(await fxLog(page), t).filter((e) => e.ev.startsWith('d-')), frames: focusEvents(await fxLog(page), t).filter((e) => !e.ev.startsWith('d-') && e.ev !== 'f-keydown').map((e) => `${String((e as Record<string, unknown>)['from'])}:${e.ev}`), keysTo });
  }
  record('M-4 moves by click', moves);
  await page.close();
});

test('M-4 pointer: what D sees on the iframe elements as the pointer crosses frames', async ({ context }) => {
  const legs: [string, { x: number; y: number }][] = [
    ['D bar', { x: GEOM.dButton.x + 10, y: GEOM.dButton.y + 10 }],
    ['D bar to term', at(0, 'centre')],
    ['term to host (across the gap)', at(1, 'centre')],
    ['host to D bar', { x: at(1, 'centre').x, y: 40 }],
    ['D bar to other', at(2, 'centre')],
    ['other to term, straight (crossing host)', at(0, 'centre')],
  ];
  // Playwright's injected mouse, then real X input (xdotool).
  for (const input of ['playwright', 'x'] as const) {
    const page = await load(context, FRAMES());
    const xm = input === 'x' ? await xMouse(page) : null;
    if (input === 'x' && xm === null) {
      record('M-4 pointer events on iframe elements in D (real X input)', { skipped: 'no display or no calibration' });
      await page.close();
      continue;
    }
    let from = legs[0]?.[1] ?? { x: 0, y: 0 };
    const phases: Record<string, unknown>[] = [];
    for (const [name, p] of legs) {
      const t = await fxNow(page);
      if (xm === null) await page.mouse.move(p.x, p.y, { steps: 20 });
      else for (let i = 1; i <= 20; i++) await xm.move(from.x + ((p.x - from.x) * i) / 20, from.y + ((p.y - from.y) * i) / 20);
      from = p;
      await sleep(300);
      const log = await fxLog(page);
      phases.push({
        leg: name,
        dIframeEvents: log.filter((l) => l.t >= t && l.ev.startsWith('d-iframe-')).map((l) => `${String(l['frame'])}:${l.ev.slice('d-iframe-'.length)}`),
      });
    }
    const counts = await page.evaluate(() => (window as unknown as { fx: { ptr: unknown } }).fx.ptr);
    record(input === 'x' ? 'M-4 pointer events on iframe elements in D (real X input)' : 'M-4 pointer events on iframe elements in D', { offset: xm?.offset, phases, totals: counts });
    await page.close();
  }
});

test('M-4 self-focus: a pane takes the keys for itself while the user types in another', async ({ context }) => {
  const out: Record<string, unknown>[] = [];
  for (const activation of ['none', 'transient', 'sticky'] as const) {
    for (const method of ['selffocus', 'winfocus'] as const) {
      const page = await load(context, FRAMES());
      await arrange(page, 'host', activation, 'term');
      out.push({ activation, method, keysStart: 'term', ...(await act(page, 'host', { do: method })) });
      await page.close();
    }
  }
  // The keys in D's own input, not a frame.
  for (const activation of ['none', 'transient'] as const) {
    const page = await load(context, FRAMES());
    await arrange(page, 'host', activation, 'D');
    out.push({ activation, method: 'selffocus', keysStart: 'D input', ...(await act(page, 'host', { do: 'selffocus' })) });
    await page.close();
  }
  // Hidden actor (display:none slot).
  {
    const page = await load(context, FRAMES({ other: { hidden: true } }));
    await arrange(page, 'other', 'none', 'term');
    out.push({ activation: 'none', method: 'selffocus', actor: 'hidden other', keysStart: 'term', ...(await act(page, 'other', { do: 'selffocus' })) });
    await page.close();
  }
  // Chromium's focus-without-user-activation policy on the actor's frame.
  for (const activation of ['none', 'transient'] as const) {
    const page = await load(context, FRAMES({ host: { allowExtra: "focus-without-user-activation 'none'" } }));
    await arrange(page, 'host', activation, 'term');
    out.push({ activation, method: 'selffocus', policy: "focus-without-user-activation 'none'", keysStart: 'term', ...(await act(page, 'host', { do: 'selffocus' })) });
    await page.close();
  }
  record('M-4 self-focus', out);
});

test('M-4 sibling focus: a pane calls focus() on another frame', async ({ context }) => {
  const out: Record<string, unknown>[] = [];
  for (const activation of ['none', 'transient', 'sticky'] as const) {
    for (const keys of ['D', 'other'] as const) {
      const page = await load(context, FRAMES());
      await arrange(page, 'host', activation, keys);
      out.push({ activation, target: 'term (shown)', keysStart: keys, ...(await act(page, 'host', { do: 'sibling', i: IDX.term })) });
      await page.close();
    }
  }
  // Into a hidden frame.
  for (const activation of ['none', 'transient'] as const) {
    const page = await load(context, FRAMES({ other: { hidden: true } }));
    await arrange(page, 'host', activation, 'D');
    out.push({ activation, target: 'other (hidden)', keysStart: 'D', ...(await act(page, 'host', { do: 'sibling', i: IDX.other })) });
    await page.close();
  }
  // From a hidden frame into the user's terminal.
  {
    const page = await load(context, FRAMES({ other: { hidden: true } }));
    await arrange(page, 'other', 'none', 'D');
    out.push({ activation: 'none', actor: 'hidden other', target: 'term (shown)', keysStart: 'D', ...(await act(page, 'other', { do: 'sibling', i: IDX.term })) });
    await page.close();
  }
  record('M-4 sibling focus', out);
});

test('M-4 a hidden frame with the keys: D takes them back', async ({ context }) => {
  const out: Record<string, unknown>[] = [];
  const c = (): DConfig => ({ ...FRAMES({ other: { hidden: true } }), reclaim: true });
  {
    const page = await load(context, c());
    await arrange(page, 'other', 'none', 'term');
    out.push({ how: 'hidden other focuses its own input', keysStart: 'term', ...(await act(page, 'other', { do: 'selffocus' })) });
    await page.close();
  }
  {
    const page = await load(context, c());
    await arrange(page, 'host', 'none', 'D');
    out.push({ how: 'host calls focus() on hidden other', keysStart: 'D', ...(await act(page, 'host', { do: 'sibling', i: IDX.other })) });
    await page.close();
  }
  record('M-4 hidden frame, D takes the keys back', out);
});

test('M-4 top.focus() and parent.focus() from a pane', async ({ context }) => {
  const out: Record<string, unknown>[] = [];
  for (const method of ['top', 'parent'] as const) {
    for (const activation of ['none', 'transient'] as const) {
      const page = await load(context, FRAMES());
      await arrange(page, 'host', activation, 'term');
      out.push({ method: `${method}.focus()`, activation, keysStart: 'term', ...(await act(page, 'host', { do: method })) });
      await page.close();
    }
  }
  record('M-4 top and parent focus', out);
});
