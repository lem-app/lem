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

// ADR-0015 step 0 (docs/adr/0015-measurements.md): the static pages the
// browser-only measurements (M-2, M-4, M-5, M-8, M-12) run against, served
// by the test process on 127.0.0.2:8443 (measure-panes/entry.sh points the
// names there and makes the certificate). A dashboard stand-in at
// fxdash.test frames pages on <host>.fxlabel.test: other origins of one
// site, which is not the dashboard's, as lemhosted.app is to app.lem.gg. The
// frames get the sandbox and allow attributes D gives its frames today
// (web/dashboard/src/runtime/frame-host.ts), and the label pages' headers.

import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';

export const FX_D = 'https://fxdash.test:8443';
export const FX_PORT = 8443;
export const FX_SITE = 'fxlabel.test';

/** frame-host.ts SANDBOX and ALLOW, as of this measurement. */
export const SANDBOX = {
  term: 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox',
  app: 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals',
  // A control for M-12: the app sandbox without allow-modals.
  'app-nomodals': 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads',
};
export const ALLOW = { term: 'clipboard-write', app: 'clipboard-write; fullscreen', 'app-nomodals': 'clipboard-write; fullscreen' };
export type Kind = keyof typeof SANDBOX;

export interface FrameSpec {
  /** The frame's name in logs and commands. */
  name: string;
  /** Its host under fxlabel.test (two frames may share one origin). */
  host: string;
  kind: Kind;
  hidden?: boolean;
  /** Appended to the allow attribute (Chromium's focus policy, M-4). */
  allowExtra?: string;
}

// 'full' is §5.2 as written (capture at the press; the cover and the slots'
// pointer-events: none from the first move; the settle); 'early' the same
// with the slots' pointer-events: none from the press itself.
export type CoverVariant = 'full' | 'early' | 'capture' | 'cover' | 'pe' | 'none';

export interface DConfig {
  frames: FrameSpec[];
  /** M-5: the drag handling D does on a header. */
  cover?: CoverVariant;
  width?: number;
  /** M-4: when D's poll finds the keys in a hidden frame, D's script puts
   * them on its own input (no activation of D's involved). */
  reclaim?: boolean;
}

/** Geometry, shared with the specs so they can press real input at exact
 * places: D's top bar, the headers and the slots, then inside each frame. */
export const GEOM = {
  dButton: { x: 20, y: 15, w: 120, h: 30 },
  dInput: { x: 160, y: 15, w: 200, h: 30 },
  headY: 70,
  headH: 28,
  slotY: 100,
  slotH: 400,
  gap: 10,
  inFrame: {
    input: { x: 20, y: 20, w: 200, h: 30 },
    pad: { x: 20, y: 80, w: 200, h: 100 },
    fs: { x: 20, y: 200, w: 150, h: 30 },
  },
};

export function slotRect(i: number, width = 600): { x: number; y: number; w: number; h: number } {
  return { x: GEOM.gap + i * (width + GEOM.gap), y: GEOM.slotY, w: width, h: GEOM.slotH };
}

/** The centre of an element of frame i, or of D's own element, in page
 * coordinates. */
export function at(i: number, what: 'input' | 'pad' | 'fs' | 'centre' | 'head', width = 600): { x: number; y: number } {
  const s = slotRect(i, width);
  if (what === 'centre') return { x: s.x + s.w / 2, y: s.y + s.h / 2 };
  if (what === 'head') return { x: s.x + s.w / 2, y: GEOM.headY + GEOM.headH / 2 };
  const r = GEOM.inFrame[what];
  return { x: s.x + r.x + r.w / 2, y: s.y + r.y + r.h / 2 };
}

export const dUrl = (c: DConfig): string => `${FX_D}/d?c=${Buffer.from(JSON.stringify(c)).toString('base64url')}`;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function dPage(c: DConfig): string {
  const width = c.width ?? 600;
  const slots = c.frames
    .map((f, i) => {
      const r = slotRect(i, width);
      const allow = ALLOW[f.kind] + (f.allowExtra ? `; ${f.allowExtra}` : '');
      return `<div class="head" id="head-${esc(f.name)}" style="left:${r.x}px;width:${r.w}px">${esc(f.name)} header</div>
<div class="slot" id="slot-${esc(f.name)}" style="left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px${f.hidden ? ';display:none' : ''}">
<iframe id="if-${esc(f.name)}" src="https://${esc(f.host)}.${FX_SITE}:${FX_PORT}/f?name=${encodeURIComponent(f.name)}" sandbox="${SANDBOX[f.kind]}" allow="${esc(allow)}" title="${esc(f.name)}"></iframe></div>`;
    })
    .join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>fx D</title><style>
body{margin:0;font:14px sans-serif;width:1920px;height:1080px;position:relative;overflow:hidden}
#dbtn{position:absolute;left:${GEOM.dButton.x}px;top:${GEOM.dButton.y}px;width:${GEOM.dButton.w}px;height:${GEOM.dButton.h}px}
#dinp{position:absolute;left:${GEOM.dInput.x}px;top:${GEOM.dInput.y}px;width:${GEOM.dInput.w}px;height:${GEOM.dInput.h}px;box-sizing:border-box}
.head{position:absolute;top:${GEOM.headY}px;height:${GEOM.headH}px;background:#ddd;touch-action:none;user-select:none}
.slot{position:absolute;background:#eee}
.slot iframe{border:0;width:100%;height:100%;display:block}
#cover{position:absolute;inset:0;z-index:1000;background:transparent;touch-action:none}
</style></head><body>
<button id="dbtn">D button</button><input id="dinp" aria-label="D input">
${slots}
<script>
const C = ${JSON.stringify(c)};
const T0 = performance.now();
const log = [];
const L = (ev, extra) => log.push(Object.assign({ t: Math.round(performance.now() - T0), ev }, extra || {}));
const idOf = (el) => !el ? null : el === document.body ? 'body' : (el.id || el.tagName.toLowerCase());
addEventListener('focus', () => L('d-window-focus'));
addEventListener('blur', () => L('d-window-blur'));
document.addEventListener('focusin', (e) => L('d-focusin', { target: idOf(e.target) }));
document.addEventListener('focusout', (e) => L('d-focusout', { target: idOf(e.target), related: idOf(e.relatedTarget) }));
document.addEventListener('keydown', (e) => L('d-keydown', { key: e.key, code: e.code, ctrl: e.ctrlKey, shift: e.shiftKey, target: idOf(e.target) }));
document.addEventListener('visibilitychange', () => L('d-visibility', { state: document.visibilityState }));
addEventListener('pointerdown', (e) => L('d-pointerdown', { target: idOf(e.target), pointerType: e.pointerType }), true);
// The last move D saw, in page and screen coordinates: how real X input
// (xdotool, lib.ts) finds where the page sits on the screen.
let lastMove = null;
addEventListener('pointermove', (e) => { lastMove = { cx: e.clientX, cy: e.clientY, sx: e.screenX, sy: e.screenY }; }, true);
let lastA = idOf(document.activeElement), lastH = document.hasFocus();
L('d-poll', { active: lastA, hasFocus: lastH });
setInterval(() => {
  let a = idOf(document.activeElement), h = document.hasFocus();
  if (C.reclaim && a && a.startsWith('if-')) {
    const slot = document.getElementById('slot-' + a.slice(3));
    if (slot && slot.style.display === 'none') {
      document.getElementById('dinp').focus();
      L('d-reclaim', { from: a, now: idOf(document.activeElement) });
      a = idOf(document.activeElement); h = document.hasFocus();
    }
  }
  if (a !== lastA || h !== lastH) { lastA = a; lastH = h; L('d-poll', { active: a, hasFocus: h }); }
}, 20);
const ptr = {};
for (const f of C.frames) {
  const el = document.getElementById('if-' + f.name);
  ptr[f.name] = {};
  for (const type of ['pointerover', 'pointerenter', 'pointerout', 'pointerleave', 'pointermove', 'mouseover', 'mouseout', 'mousemove']) {
    el.addEventListener(type, () => {
      ptr[f.name][type] = (ptr[f.name][type] || 0) + 1;
      if (type !== 'pointermove' && type !== 'mousemove') L('d-iframe-' + type, { frame: f.name });
    });
  }
}
addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.__fx !== 1) return;
  const f = C.frames.find((x) => document.getElementById('if-' + x.name).contentWindow === e.source);
  L('frame', Object.assign({ from: f ? f.name : '?', origin: e.origin }, d));
});
document.addEventListener('fullscreenchange', () => L('d-fullscreenchange', { el: idOf(document.fullscreenElement) }));
document.addEventListener('fullscreenerror', () => L('d-fullscreenerror'));

// M-5: D's drag handling on a header, per variant.
const V = C.cover || null;
const drag = { on: false, moves: 0, downs: 0, ups: 0, cancels: 0, lostCapture: 0 };
let cover = null, settleTimer = 0;
const slotsPe = (v) => { for (const s of document.querySelectorAll('.slot')) s.style.pointerEvents = v; };
const endDrag = (why) => {
  if (!drag.on) return;
  drag.on = false;
  L('d-drag-end', { why, moves: drag.moves });
  if (cover) { cover.remove(); cover = null; }
  clearTimeout(settleTimer);
  if (V === 'full' || V === 'early') settleTimer = setTimeout(() => { slotsPe(''); L('d-settled'); }, 300);
  else if (V === 'pe') slotsPe('');
};
if (V) {
  for (const h of document.querySelectorAll('.head')) {
    h.addEventListener('pointerdown', (e) => {
      drag.downs++; drag.on = true; drag.moves = 0; drag.started = false;
      L('d-drag-down', { pointerType: e.pointerType });
      if (V === 'early') { clearTimeout(settleTimer); slotsPe('none'); }
      if (V === 'full' || V === 'early' || V === 'capture') { try { h.setPointerCapture(e.pointerId); } catch (err) { L('d-capture-error', { err: String(err) }); } }
    });
    h.addEventListener('lostpointercapture', () => { drag.lostCapture++; });
  }
  addEventListener('pointermove', (e) => {
    if (!drag.on) return;
    drag.moves++;
    if (!drag.started) {
      drag.started = true;
      if (V === 'full' || V === 'early' || V === 'cover') { cover = document.createElement('div'); cover.id = 'cover'; document.body.append(cover); }
      if (V === 'full' || V === 'pe') { clearTimeout(settleTimer); slotsPe('none'); }
    }
  }, true);
  addEventListener('pointerup', () => { drag.ups++; endDrag('up'); }, true);
  addEventListener('pointercancel', () => { drag.cancels++; endDrag('cancel'); }, true);
  addEventListener('keydown', (e) => { if (e.key === 'Escape') endDrag('escape'); }, true);
  addEventListener('blur', () => endDrag('blur'));
}
window.fx = {
  log, ptr, drag,
  cmd(name, msg) { document.getElementById('if-' + name).contentWindow.postMessage(msg, '*'); },
  frameFocus(name) { document.getElementById('if-' + name).focus(); },
  now() { return Math.round(performance.now() - T0); },
  lastMove() { return lastMove; },
};
</script></body></html>`;
}

function framePage(name: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>fx ${esc(name)}</title><style>
body{margin:0;font:14px sans-serif;background:#fff;width:100%;height:100vh;position:relative}
#inp{position:absolute;left:${GEOM.inFrame.input.x}px;top:${GEOM.inFrame.input.y}px;width:${GEOM.inFrame.input.w}px;height:${GEOM.inFrame.input.h}px;box-sizing:border-box}
#pad{position:absolute;left:${GEOM.inFrame.pad.x}px;top:${GEOM.inFrame.pad.y}px;width:${GEOM.inFrame.pad.w}px;height:${GEOM.inFrame.pad.h}px;background:#cde}
#fs{position:absolute;left:${GEOM.inFrame.fs.x}px;top:${GEOM.inFrame.fs.y}px;width:${GEOM.inFrame.fs.w}px;height:${GEOM.inFrame.fs.h}px}
</style></head><body><input id="inp" aria-label="input"><div id="pad">pad</div><button id="fs">full screen</button>
<script>
const NAME = ${JSON.stringify(name)};
const T0 = performance.now();
const report = (o) => parent.postMessage(Object.assign({ __fx: 1, name: NAME, ft: Math.round(performance.now() - T0) }, o), '*');
const act = () => navigator.userActivation ? { isActive: navigator.userActivation.isActive, hasBeenActive: navigator.userActivation.hasBeenActive } : null;
const idOf = (el) => !el ? null : el === document.body ? 'body' : (el.id || el.tagName.toLowerCase());
const where = () => ({ hasFocus: document.hasFocus(), active: idOf(document.activeElement) });
addEventListener('focus', () => report({ ev: 'f-window-focus' }));
addEventListener('blur', () => report({ ev: 'f-window-blur' }));
document.addEventListener('focusin', (e) => report({ ev: 'f-focusin', target: idOf(e.target) }));
document.addEventListener('keydown', (e) => report({ ev: 'f-keydown', key: e.key, code: e.code, target: idOf(e.target), trusted: e.isTrusted }));
const counts = {};
const types = ['pointerdown', 'pointermove', 'pointerup', 'pointerover', 'pointerenter', 'pointerleave', 'pointercancel', 'gotpointercapture',
  'mousedown', 'mousemove', 'mouseup', 'click', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'wheel'];
const kinds = {};
for (const t of types) addEventListener(t, (e) => { counts[t] = (counts[t] || 0) + 1; if (e.pointerType) kinds[e.pointerType] = (kinds[e.pointerType] || 0) + 1; }, { capture: true, passive: true });
const pcs = [];
const gls = [];
const run = async (m) => {
  const a = act();
  const before = where();
  let out = {};
  try {
    switch (m.do) {
      case 'state': break;
      case 'selffocus': document.getElementById('inp').focus(); break;
      case 'winfocus': window.focus(); break;
      case 'sibling': top.frames[m.i].focus(); break;
      case 'top': top.focus(); break;
      case 'parent': parent.focus(); break;
      case 'alert': case 'confirm': case 'prompt': {
        const t = performance.now();
        const ret = m.do === 'alert' ? alert('fx ' + NAME) : m.do === 'confirm' ? confirm('fx ' + NAME) : prompt('fx ' + NAME, 'default');
        out = { ret: ret === undefined ? 'undefined' : ret, ms: Math.round(performance.now() - t) };
        break;
      }
      case 'fullscreen':
        out = await document.documentElement.requestFullscreen().then(() => ({ fs: 'ok' }), (e) => ({ fs: 'refused', err: e.name + ': ' + e.message }));
        out.fullscreenElement = idOf(document.fullscreenElement);
        break;
      case 'exitfs':
        if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
        break;
      case 'counts': out = { counts: Object.assign({}, counts), kinds: Object.assign({}, kinds) }; break;
      case 'resetcounts': for (const k of Object.keys(counts)) delete counts[k]; for (const k of Object.keys(kinds)) delete kinds[k]; break;
      case 'pc': {
        const t = performance.now();
        let n = 0, err = null;
        try {
          for (; n < m.n; n++) {
            const pc = new RTCPeerConnection();
            pcs.push(pc);
            pc.createDataChannel('x');
            if (m.offer) await pc.setLocalDescription(await pc.createOffer());
          }
        } catch (e) { err = e.name + ': ' + e.message; }
        out = { made: n, err, held: pcs.length, ms: Math.round(performance.now() - t) };
        break;
      }
      case 'pcclose': for (const pc of pcs.splice(0)) pc.close(); break;
      case 'webgl': {
        let made = 0, nul = 0, lost = 0, firstLostAt = null;
        for (let i = 0; i < m.n; i++) {
          const c = document.createElement('canvas');
          c.width = 64; c.height = 64;
          const idx = i;
          c.addEventListener('webglcontextlost', () => { lost++; if (firstLostAt === null) firstLostAt = idx; });
          const g = c.getContext('webgl');
          if (!g) { nul++; continue; }
          gls.push(g); made++;
          g.clearColor(0, 0, 0, 1); g.clear(g.COLOR_BUFFER_BIT);
        }
        await new Promise((r) => setTimeout(r, 500));
        out = { made, nul, lost, firstLostAt, renderer: (() => { const g = gls[gls.length - 1]; return g ? String(g.getParameter(g.RENDERER)) : null; })() };
        break;
      }
      default: out = { err: 'unknown' };
    }
  } catch (e) { out = Object.assign(out, { err: e.name + ': ' + e.message }); }
  await new Promise((r) => setTimeout(r, 100));
  report(Object.assign({ ev: 'did', do: m.do, act: a, before, after: where() }, out));
};
addEventListener('message', (e) => { if (e.source === parent && e.data && typeof e.data.do === 'string') run(e.data); });
document.getElementById('fs').addEventListener('click', () => run({ do: 'fullscreen' }));
report({ ev: 'loaded', act: act() });
</script></body></html>`;
}

let server: Server | null = null;

/** Starts the fixture server once per worker. */
export async function startFixture(): Promise<void> {
  const g = globalThis as { __fxServer?: Server };
  if (g.__fxServer) return;
  server = createServer({ key: readFileSync('/certs/server.key'), cert: readFileSync('/certs/server.fullchain.crt') }, (req, res) => {
    const host = (req.headers.host ?? '').replace(/:8443$/, '');
    const url = new URL(req.url ?? '/', `https://${host}`);
    if (host === 'fxdash.test' && url.pathname === '/d') {
      let c: DConfig;
      try {
        c = JSON.parse(Buffer.from(url.searchParams.get('c') ?? '', 'base64url').toString('utf8')) as DConfig;
      } catch {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cache-Control': 'no-store',
      });
      res.end(dPage(c));
      return;
    }
    if (host.endsWith(`.${FX_SITE}`) && url.pathname === '/f') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        // The label pages' (fakecp/server.mjs, serve.go).
        'Origin-Agent-Cluster': '?1',
        'Content-Security-Policy': `frame-ancestors ${FX_D}`,
        'Cache-Control': 'no-store',
      });
      res.end(framePage(url.searchParams.get('name') ?? '?'));
      return;
    }
    res.writeHead(404).end('not found');
  });
  await new Promise<void>((resolve, reject) => {
    server?.once('error', reject);
    server?.listen(FX_PORT, '127.0.0.2', () => resolve());
  });
  g.__fxServer = server;
}
