// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The init script and worker of the echo-delivery measurement
// (specs/echo-delivery.spec.ts). Added by Playwright, never by a page: it
// times a key's echo through the terminal frame without changing the frame's
// files, and can carry the echo by another path than the frame's own (a second
// data channel the fake host's "echoprobe" opens, on the main thread or in a
// worker; a WebSocket) to compare what the browser does with each.
//
// Every time is performance.timeOrigin + performance.now() of the thread that
// took it, so a worker's and the frame's can be subtracted.

export type Path =
  | 'product' // the frame's own channel and code
  | 'local' // the key written to xterm at keydown, nothing sent
  | 'probe-main' // the probe channel, handled on the main thread
  | 'probe-worker-post' // the probe channel in a worker, handed on by postMessage
  | 'probe-worker-port' // the same by a MessageChannel port
  | 'probe-worker-sab' // the worker leaves it in shared memory, which the page reads in its next animation frame
  | 'probe-worker-canvas' // the worker draws the cell itself on an OffscreenCanvas
  | 'parent-forward' // a WebSocket in the parent page (another process), handed on by window.postMessage
  | 'ws-main' // a WebSocket on the main thread
  | 'ws-worker-post'; // a WebSocket in a worker, handed on by postMessage

export interface Cfg {
  path: Path;
  /** 'webgl' passes the software GL off as a GPU, as lib/term-hook.ts does. */
  renderer: 'auto' | 'webgl';
  /** A requestAnimationFrame loop that never ends: a frame always pending. */
  rafLoop: boolean;
  /** One requestAnimationFrame asked for at each keydown. */
  keyRaf: boolean;
  /** After a write that parsed at once, render the cursor's row in the same task. */
  syncRender: boolean;
  /** An element with elementtiming added where the glyph is drawn, for the frame's presentation time. */
  elementTiming: boolean;
  /** The WebSocket probe's URL. */
  ws: string;
  /** The worker's URL (the spec serves it from the frame's own origin). */
  worker: string;
  /** For the canvas path: ask for a desynchronized context. */
  desync: boolean;
  /** The echo is parsed in the task that wrote it, with whatever xterm still had waiting, by its writeSync. */
  syncWrite: boolean;
  /** The key is kept from xterm's own key handling and given to it by term.input instead. */
  inputApi: boolean;
  /** The keypress's default action (the character put into xterm's hidden textarea) is prevented;
   * xterm still handles the event and sends the key. */
  cancelKeypress: boolean;
  /** For the shared-memory path: woken by Atomics.waitAsync instead of reading at each frame. */
  sabAsync: boolean;
  /** performance.mark at each step, for a trace. */
  marks: boolean;
}

export interface Key {
  code: number;
  /** The keydown's own timestamp: when the browser made the event. */
  t0: number;
  /** The first listener ran. */
  tH: number;
  /** The echo's message handler ran (in a worker: there). */
  tRecv?: number;
  /** The echo reached the main thread (the same as tRecv when it was received there). */
  tMsg?: number;
  /** term.write was called with the echo, and how many bytes xterm still had to parse. */
  tWrite?: number;
  /** xterm's parse callback for it. */
  tParsed?: number;
  /** The first render (xterm's onRender, or the worker's draw) with the echo in the buffer. */
  tDom?: number;
  /** That render ran inside an animation frame. */
  inFrame?: boolean;
  /** The animation frame's timestamp of the frame that carried it, and when its callbacks began. */
  frameTs?: number;
  tFrame?: number;
  /** The first task after that frame's rendering on the main thread. */
  tPainted?: number;
  /** Element Timing's renderTime (and presentationTime where the browser has it) for that frame. */
  tPresented?: number;
  tPresentation?: number;
  /** A worker's next animation frame after its draw: timestamp and callback time. */
  wFrameTs?: number;
  tWFrame?: number;
}

export interface Report {
  keys: Key[];
  /** [timestamp, callbacks began] of every animation frame the page asked for. */
  frames: [number, number][];
  renderer: string;
  isolated: boolean;
  notes: Record<string, unknown>;
}

export const WORKER_PATH = '/__bitbang__/echo-probe-worker.js';

/** The worker: owns the transferred channel (or a WebSocket), and either hands each echo to the
 * page or draws it. */
export const workerSource = `
const abs = () => performance.timeOrigin + performance.now();
let send = () => {};
let mode = 'post';
let port = null;
let ctx = null;
let col = 0;
let cells = null;
const onEcho = (data) => {
  const t = abs();
  const code = new Uint8Array(data)[0];
  if (mode === 'canvas') {
    ctx.fillStyle = '#000';
    ctx.fillRect(col * 9, 0, 9, 18);
    ctx.fillStyle = '#fff';
    ctx.fillText(String.fromCharCode(code), col * 9, 14);
    col = (col + 1) % 80;
    const td = abs();
    performance.mark('echo-draw');
    requestAnimationFrame((ts) => postMessage({ drawn: code, t, td, wts: performance.timeOrigin + ts, twf: abs() }));
    return;
  }
  if (mode === 'sab') {
    Atomics.store(cells, 1, code);
    Atomics.add(cells, 0, 1);
    Atomics.notify(cells, 0);
  }
  (mode === 'port' ? port : self).postMessage({ echo: code, t });
};
onmessage = (e) => {
  const m = e.data;
  if (m.k !== undefined) return send(new Uint8Array([m.k]));
  mode = m.mode;
  if (m.sab) cells = new Int32Array(m.sab);
  port = m.port ?? null;
  if (m.canvas) {
    ctx = m.canvas.getContext('2d', { desynchronized: m.desync });
    ctx.font = '14px monospace';
    postMessage({ note: { desynchronized: ctx.getContextAttributes?.().desynchronized ?? null } });
  }
  if (m.dc) {
    m.dc.binaryType = 'arraybuffer';
    m.dc.onmessage = (ev) => onEcho(ev.data);
    send = (b) => m.dc.send(b);
    postMessage({ ready: m.dc.readyState });
    return;
  }
  const ws = new WebSocket(m.ws);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (ev) => onEcho(ev.data);
  ws.onopen = () => postMessage({ ready: 'ws' });
  ws.onerror = () => postMessage({ note: { wsError: true } });
  send = (b) => ws.send(b);
};
`;

/** Runs in every frame of the context and acts only in a terminal frame. */
export function echoHook(cfg: Cfg): string {
  return `(() => {
  const cfg = ${JSON.stringify(cfg)};
  if (cfg.path === 'parent-forward' && location.host === 'app.lem.test' && window.top === window) {
    // The parent's side of the forwarding path: the probe socket, and each echo posted to the
    // frame that sent the key. Ahead of the dashboard's own listener, which never sees these.
    const ws = new WebSocket(cfg.ws);
    ws.binaryType = 'arraybuffer';
    let from = null;
    window.addEventListener('message', (e) => {
      if (e.data === null || typeof e.data !== 'object' || e.data.lemEchoKey === undefined) return;
      e.stopImmediatePropagation();
      from = e.source;
      if (e.data.lemEchoKey === -1) return void from.postMessage({ lemEchoReady: ws.readyState === 1 }, '*');
      ws.send(new Uint8Array([e.data.lemEchoKey]));
    }, true);
    ws.onmessage = (m) => from?.postMessage({ lemEcho: new Uint8Array(m.data)[0], t: performance.timeOrigin + performance.now() }, '*');
    return;
  }
  if (location.pathname !== '/__bb/term') return;
  const abs = () => performance.timeOrigin + performance.now();
  const E = { cfg, keys: [], frames: [], term: null, armed: false, ready: cfg.path === 'product' || cfg.path === 'local', notes: {} };
  Object.defineProperty(window, '__echo', { value: E });
  if (cfg.renderer === 'webgl') {
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, opts, ...rest) {
      if ((type === 'webgl2' || type === 'webgl') && opts && opts.failIfMajorPerformanceCaveat) opts = { ...opts, failIfMajorPerformanceCaveat: false };
      return get.call(this, type, opts, ...rest);
    };
    for (const C of [window.WebGL2RenderingContext, window.WebGLRenderingContext]) {
      if (!C) continue;
      const param = C.prototype.getParameter;
      C.prototype.getParameter = function (p) {
        return p === 0x9246 || p === 0x1f01 ? 'Lem test GPU (stand-in)' : param.call(this, p);
      };
    }
  }

  // The frames the page itself asks for: nothing here asks for one unless cfg says so.
  const raf = window.requestAnimationFrame.bind(window);
  let frameTs = -1;
  let frameAt = 0;
  let inFrame = false;
  window.requestAnimationFrame = (cb) => raf((ts) => {
    if (ts !== frameTs) {
      frameTs = ts;
      frameAt = abs();
      E.frames.push([performance.timeOrigin + ts, frameAt]);
      afterFrame.port2.postMessage(0);
    }
    inFrame = true;
    try { cb(ts); } finally { queueMicrotask(() => { inFrame = false; }); }
  });
  let painted = [];
  const afterFrame = new MessageChannel();
  afterFrame.port1.onmessage = () => {
    const t = abs();
    for (const k of painted) k.tPainted = t;
    painted = [];
  };
  if (cfg.rafLoop) {
    const loop = () => window.requestAnimationFrame(loop);
    loop();
  }

  let k = null;
  let waiting = [];
  let marks = null;
  const etKeys = new Map();
  if (cfg.elementTiming) {
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const key = etKeys.get(e.identifier);
          if (!key) continue;
          key.tPresented = performance.timeOrigin + e.renderTime;
          if (e.presentationTime) key.tPresentation = performance.timeOrigin + e.presentationTime;
          etKeys.delete(e.identifier);
        }
      }).observe({ type: 'element', buffered: false });
    } catch (e) { E.notes.elementTiming = String(e); }
  }
  let etN = 0;
  const mark = (key) => {
    if (!cfg.elementTiming) return;
    if (marks === null) {
      marks = document.createElement('div');
      marks.style.cssText = 'position:fixed;right:0;bottom:0;width:12px;height:12px;overflow:hidden;font:10px monospace;color:#888;pointer-events:none;';
      document.body.append(marks);
    }
    // Chromium times text by the block that holds it.
    const s = document.createElement('div');
    const id = 'k' + (++etN);
    s.setAttribute('elementtiming', id);
    s.textContent = String.fromCharCode(48 + (etN % 70));
    etKeys.set(id, key);
    marks.replaceChildren(s);
  };
  // The echo is in what is drawn: called from xterm's onRender, or with a worker's report.
  const rendered = () => {
    const t = abs();
    for (const key of waiting) {
      if (key.tDom === undefined) {
        if (cfg.marks) performance.mark('echo-dom');
        key.tDom = t;
        key.inFrame = inFrame;
        mark(key);
      }
      if (inFrame && key.frameTs === undefined) {
        key.frameTs = performance.timeOrigin + frameTs;
        key.tFrame = frameAt;
        painted.push(key);
      }
    }
    waiting = waiting.filter((key) => key.frameTs === undefined);
  };

  const isEcho = (data) => k !== null && k.tWrite === undefined
    && (typeof data === 'string' ? data.length === 1 && data.charCodeAt(0) === k.code : data.byteLength === 1 && data[0] === k.code);
  let Base;
  let unparsed = 0;
  Object.defineProperty(window, 'Terminal', {
    configurable: true,
    enumerable: true,
    get: () => Base,
    set(v) {
      Base = class extends v {
        constructor(...a) {
          super(...a);
          E.term = this;
        }
        open(el) {
          super.open(el);
          this.onRender(rendered);
        }
        write(data, cb) {
          const mine = isEcho(data) ? k : null;
          const n = typeof data === 'string' ? data.length : data.byteLength;
          if (mine) {
            mine.tWrite = abs();
            mine.behind = unparsed;
          }
          if (mine && cfg.syncWrite) {
            this._core.writeSync(data);
            mine.tParsed = abs();
            waiting.push(mine);
            cb?.();
            if (cfg.syncRender) {
              const y = this.buffer.active.cursorY;
              this._core._renderService._renderRows(y, y);
            }
            return;
          }
          unparsed += n;
          const r = super.write(data, () => {
            unparsed -= n;
            if (mine) {
              mine.tParsed = abs();
              waiting.push(mine);
            }
            cb?.();
          });
          if (mine && cfg.syncRender && mine.tParsed !== undefined) {
            const y = this.buffer.active.cursorY;
            this._core._renderService._renderRows(y, y);
          }
          return r;
        }
      };
    },
  });

  // The frame's own channel is only watched; the probe channel never reaches the frame's code.
  const PC = window.RTCPeerConnection;
  let sendProbe = null;
  let shared = null;
  // From the key on, each frame first takes what the worker left, for ten frames at most. The
  // worker's message says the same for a page that is making no frame.
  const drain = (seen, left) => {
    window.requestAnimationFrame(() => {
      if (Atomics.load(shared, 0) !== seen) echoToTerm(Atomics.load(shared, 1), abs());
      else if (left > 0) drain(seen, left - 1);
    });
  };
  const echoToTerm = (code, tRecv) => {
    if (k === null || k.code !== code || k.tMsg !== undefined) return;
    k.tRecv = tRecv;
    k.tMsg = abs();
    if (cfg.marks) performance.mark('echo-msg');
    E.term.write(new Uint8Array([code]));
  };
  const startWorker = (init, transfer) => {
    const w = new Worker(cfg.worker);
    w.onerror = (e) => { E.notes.workerError = String(e.message); };
    const onMsg = (e) => {
      const m = e.data;
      if (m.note) Object.assign(E.notes, m.note);
      else if (m.ready) E.ready = true;
      else if (m.echo !== undefined) echoToTerm(m.echo, m.t);
      else if (m.drawn !== undefined && k !== null && k.code === m.drawn && k.tDom === undefined) {
        k.tRecv = m.t;
        k.tDom = m.td;
        k.wFrameTs = m.wts;
        k.tWFrame = m.twf;
      }
    };
    w.onmessage = onMsg;
    if (cfg.path === 'probe-worker-port') {
      const mc = new MessageChannel();
      mc.port1.onmessage = onMsg;
      init.port = mc.port2;
      transfer.push(mc.port2);
    }
    if (cfg.path === 'probe-worker-canvas') {
      const c = document.createElement('canvas');
      c.width = 720;
      c.height = 18;
      c.style.cssText = 'position:fixed;left:0;bottom:0;z-index:5;';
      document.body.append(c);
      init.canvas = c.transferControlToOffscreen();
      init.desync = cfg.desync;
      transfer.push(init.canvas);
    }
    if (cfg.path === 'probe-worker-sab') {
      E.notes.isolated = self.crossOriginIsolated === true;
      init.sab = new SharedArrayBuffer(8);
      shared = new Int32Array(init.sab);
      if (cfg.sabAsync) {
        const wait = (seen) => {
          const r = Atomics.waitAsync(shared, 0, seen);
          const next = () => {
            const now = Atomics.load(shared, 0);
            echoToTerm(Atomics.load(shared, 1), abs());
            wait(now);
          };
          if (r.async) r.value.then(next);
          else next();
        };
        wait(0);
      }
    }
    init.mode = cfg.path === 'probe-worker-sab' ? 'sab' : cfg.path === 'probe-worker-port' ? 'port' : cfg.path === 'probe-worker-canvas' ? 'canvas' : 'post';
    w.postMessage(init, transfer);
    sendProbe = (code) => w.postMessage({ k: code });
  };
  window.RTCPeerConnection = class extends PC {
    constructor(...a) {
      super(...a);
      this.addEventListener('datachannel', (ev) => {
        const dc = ev.channel;
        if (dc.label === 'lemprobe') {
          ev.stopImmediatePropagation();
          if (cfg.path === 'probe-main') {
            dc.binaryType = 'arraybuffer';
            dc.onmessage = (m) => echoToTerm(new Uint8Array(m.data)[0], abs());
            dc.onopen = () => { E.ready = true; };
            if (dc.readyState === 'open') E.ready = true;
            sendProbe = (code) => dc.send(new Uint8Array([code]));
          } else if (cfg.path.startsWith('probe-worker')) {
            try { startWorker({ dc }, [dc]); } catch (e) { E.notes.transfer = String(e); }
          }
          return;
        }
        dc.addEventListener('message', (m) => {
          const d = m.data;
          if (k === null || k.tMsg !== undefined || !(d instanceof ArrayBuffer) || d.byteLength !== 10) return;
          const v = new Uint8Array(d);
          if (v[8] === 1 && v[9] === k.code) {
            k.tRecv = k.tMsg = abs();
            if (cfg.marks) performance.mark('echo-msg');
          }
        });
      });
    }
  };
  if (cfg.path === 'ws-main') {
    const ws = new WebSocket(cfg.ws);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { E.ready = true; };
    ws.onerror = () => { E.notes.wsError = true; };
    ws.onmessage = (m) => echoToTerm(new Uint8Array(m.data)[0], abs());
    sendProbe = (code) => ws.send(new Uint8Array([code]));
  }
  if (cfg.path === 'parent-forward') {
    window.addEventListener('message', (e) => {
      if (e.data === null || typeof e.data !== 'object') return;
      if (e.data.lemEchoReady !== undefined) {
        e.stopImmediatePropagation();
        if (e.data.lemEchoReady) E.ready = true;
        else setTimeout(() => window.parent.postMessage({ lemEchoKey: -1 }, '*'), 100);
      } else if (e.data.lemEcho !== undefined) {
        e.stopImmediatePropagation();
        echoToTerm(e.data.lemEcho, e.data.t);
      }
    }, true);
    window.parent.postMessage({ lemEchoKey: -1 }, '*');
    sendProbe = (code) => window.parent.postMessage({ lemEchoKey: code }, '*');
  }
  if (cfg.path === 'ws-worker-post') {
    try { startWorker({ ws: cfg.ws }, []); } catch (e) { E.notes.worker = String(e); }
  }

  const swallow = (e) => {
    if (!E.armed || (cfg.path === 'product' && !cfg.inputApi)) return;
    e.stopImmediatePropagation();
    e.preventDefault();
  };
  window.addEventListener('keydown', (e) => {
    if (!E.armed || e.key.length !== 1) return;
    k = { code: e.key.charCodeAt(0), t0: performance.timeOrigin + e.timeStamp, tH: abs() };
    E.keys.push(k);
    if (cfg.marks) performance.mark('echo-key');
    if (cfg.keyRaf) window.requestAnimationFrame(() => {});
    if (cfg.path === 'product' && cfg.inputApi) {
      e.stopImmediatePropagation();
      e.preventDefault();
      E.term.input(e.key, true);
      return;
    }
    if (cfg.path === 'product') return;
    swallow(e);
    if (cfg.path === 'local') {
      k.tRecv = k.tMsg = abs();
      E.term.write(String.fromCharCode(k.code));
    } else {
      if (shared) {
        // Only where a frame is coming anyway: at rest the message is sooner.
        const seen = Atomics.load(shared, 0);
        sendProbe(k.code);
        if (!cfg.sabAsync && E.frames.length > 0 && abs() - E.frames[E.frames.length - 1][1] < 34) drain(seen, 10);
        return;
      }
      sendProbe?.(k.code);
    }
  }, true);
  window.addEventListener('keypress', swallow, true);
  if (cfg.cancelKeypress) window.addEventListener('keypress', (e) => { if (E.armed) e.preventDefault(); }, true);
  window.addEventListener('keyup', swallow, true);
  E.report = () => ({
    keys: E.keys,
    frames: E.frames,
    renderer: document.getElementById('terminal')?.dataset.renderer ?? 'none',
    isolated: self.crossOriginIsolated === true,
    notes: E.notes,
  });
})();`;
}
