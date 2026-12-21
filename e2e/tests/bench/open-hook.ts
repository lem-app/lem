// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The stamps of scripts/open-bench.sh: an init script Playwright adds to every
// document, never a page. It notes when each step of an opening happened, in
// the dashboard and in the resource frame, and changes nothing either does.
// All stamps are performance.timeOrigin + performance.now(), one host's clock.

import type { BrowserContext, Frame, Page } from '@playwright/test';

export type Marks = Record<string, number>;

/** The dashboard's: the frame's messages as they reach it, the permit request, the signalling. */
export interface Step {
  at: number;
  what: string;
}

interface O {
  steps: Step[];
  marks: Marks;
  /** The stream's messages: when each came, and the bytes of all until then. */
  heard: [at: number, bytes: number][];
}

const script = `(() => {
  const now = () => performance.timeOrigin + performance.now();
  const O = { steps: [], marks: {}, heard: [] };
  Object.defineProperty(window, '__ob', { value: O });
  const once = (k) => { if (O.marks[k] === undefined) O.marks[k] = now(); };
  const step = (what) => { if (O.steps.length < 20000) O.steps.push({ at: now(), what }); };

  if (window === window.top) {
    // Capture, and added before any script of the page: seen as it arrives.
    addEventListener('message', (e) => {
      const m = e.data;
      if (m === null || typeof m !== 'object' || typeof m.t !== 'string') return;
      step('frame ' + m.t + (m.t === 'state' || m.t === 'content' ? ' ' + m.s : ''));
    }, true);
    // The last press: the runner's own clock would count its search for the button too.
    addEventListener('click', () => { O.marks.click = now(); }, true);
    const WS = window.WebSocket;
    const type = (d) => { try { return JSON.parse(d).type; } catch { return '?'; } };
    window.WebSocket = class extends WS {
      constructor(...a) {
        super(...a);
        step('ws new');
        this.addEventListener('open', () => step('ws open'));
        this.addEventListener('close', () => step('ws close'));
        this.addEventListener('message', (e) => step('ws in ' + type(e.data)));
      }
      send(d) {
        step('ws out ' + type(d));
        return super.send(d);
      }
    };
    const fetched = window.fetch;
    window.fetch = async (...a) => {
      const path = new URL(a[0] instanceof Request ? a[0].url : a[0], location.href).pathname;
      step('asks ' + path);
      const r = await fetched(...a);
      step('has ' + path);
      return r;
    };
    // The machine list as it is drawn: looked for once a frame, until it is there.
    const look = () => {
      // Not the whole page: a notice of the machine's arrival names it too.
      const head = [...document.querySelectorAll('main h2')].find((h) => h.textContent.trim() === 'Your machines');
      if (/machine-c/.test(head?.closest('section')?.textContent ?? '')) once('list');
      else requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
    return;
  }

  if (location.pathname !== '/__bb/term' && location.pathname !== '/__bb/start') return;
  const PC = window.RTCPeerConnection;
  let probe = true;
  const channel = (dc) => {
    once('channel');
    let n = 0;
    let bytes = 0;
    dc.addEventListener('message', (e) => {
      n++;
      if (n === 1) once('hello');
      if (n === 2) once('ready');
      if (!(e.data instanceof ArrayBuffer) || e.data.byteLength < 8 || new DataView(e.data).getUint32(0, true) === 0) return;
      once('reply');
      if (O.marks.wake !== undefined) once('back');
      bytes += e.data.byteLength;
      if (O.heard.length < 5000) O.heard.push([now(), bytes]);
    });
    const send = dc.send;
    dc.send = function (d) {
      if (O.marks.stream === undefined && d instanceof ArrayBuffer && new DataView(d).getUint32(0, true) !== 0) once('stream');
      return send.call(this, d);
    };
  };
  window.RTCPeerConnection = class extends PC {
    constructor(...a) {
      super(...a);
      // The first makes the certificate's fingerprint and is closed.
      if (probe) { probe = false; return; }
      once('pc');
      this.addEventListener('datachannel', (e) => channel(e.channel));
      this.addEventListener('iceconnectionstatechange', () => {
        if (this.iceConnectionState === 'checking') once('checking');
        if (this.iceConnectionState === 'connected' || this.iceConnectionState === 'completed') once('ice');
      });
      this.addEventListener('connectionstatechange', () => {
        if (this.connectionState === 'connected') once('dtls');
      });
    }
  };
})();`;

export async function hookOpen(context: BrowserContext): Promise<void> {
  await context.addInitScript({ content: script });
}

/** From now on the frame's next output is the pane come back. */
export const wake = (f: Frame): Promise<void> =>
  f.evaluate(() => {
    const m = (window as unknown as { __ob: O }).__ob.marks;
    delete m['back'];
    m['wake'] = performance.timeOrigin + performance.now();
  });

export const heard = (f: Frame): Promise<O['heard']> => f.evaluate(() => (window as unknown as { __ob: O }).__ob.heard);

export const steps = (page: Page): Promise<Step[]> => page.evaluate(() => (window as unknown as { __ob: O }).__ob.steps);

export interface Loaded extends Marks {
  /** The document's own request and its files', from the browser's resource timings. */
  origin: number;
  connectStart: number;
  connectEnd: number;
  htmlSent: number;
  htmlEnd: number;
  filesEnd: number;
  files: number;
  fcp: number;
}

export const loaded = (f: Frame | Page): Promise<Loaded> =>
  f.evaluate(() => {
    const o = performance.timeOrigin;
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
    const files = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter((r) => /\.(js|css|woff2?)$/.test(new URL(r.name).pathname));
    const at = (x: number) => (x === 0 ? 0 : o + x);
    return {
      ...(window as unknown as { __ob: O }).__ob.marks,
      origin: o,
      connectStart: at(nav.connectStart),
      connectEnd: at(nav.connectEnd),
      htmlSent: at(nav.requestStart),
      htmlEnd: at(nav.responseEnd),
      filesEnd: files.reduce((a, r) => Math.max(a, at(r.responseEnd)), 0),
      files: files.length,
      fcp: at(performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0),
    };
  });

export interface Asked {
  path: string;
  start: number;
  end: number;
}

/** The dashboard's requests to the control plane, from the browser's resource timings. */
export const asked = (page: Page): Promise<Asked[]> =>
  page.evaluate(() =>
    (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
      .filter((r) => new URL(r.name).pathname.startsWith('/v1/'))
      .map((r) => ({ path: new URL(r.name).pathname, start: performance.timeOrigin + r.startTime, end: performance.timeOrigin + r.responseEnd })),
  );
