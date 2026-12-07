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

// ADR-0014 step 0: the static pages the own-tab measurements load, served by
// the test process itself over TLS on 127.0.0.1:443 (measure/entry.sh points
// the names at it and makes the certificate). No Lem code runs: the pages
// stand in for the layout ADR-0014 §3 draws, with the headers, sandbox and
// allow attributes §3.3 and ADR-0003 §4 give it.
//
//   T  https://t<core>.lemhost.test/   the tab shell (top level)
//   A  https://a<core>.lemhost.test/   the app: /__bb/start (connection
//      frame), /app/... (content frame), /__bitbang__/label-sw.js (worker)
//   R  https://r<core>.lemhost.test/   the terminal frame, /__bb/term
//   D  https://app.lem.test/           the Workspace, framing A or R
//   TH, AH: the same for a second (hostile) resource; EVIL: another site.

import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const SUFFIX = 'lemhost.test';
export const CORE = 'measurecoreaaaaaaaaa';
export const HCORE = 'hostilecoreaaaaaaaaa';
export const T = `https://t${CORE}.${SUFFIX}`;
export const A = `https://a${CORE}.${SUFFIX}`;
export const R = `https://r${CORE}.${SUFFIX}`;
export const TH = `https://t${HCORE}.${SUFFIX}`;
export const AH = `https://a${HCORE}.${SUFFIX}`;
export const D = 'https://app.lem.test';
export const EVIL = 'https://evil.test';

/** The sandbox and allow attributes D gives its frames today
 * (web/dashboard/src/runtime/frame-host.ts), which the shell reuses. */
export const SANDBOX = {
  app: 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals',
  term: 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox',
};
export const ALLOW = { app: 'clipboard-write; fullscreen', term: 'clipboard-write' };

export interface Logged {
  at: number;
  host: string;
  method: string;
  path: string;
  dest: string;
  mode: string;
  site: string;
  user: string;
  origin: string;
  referer: string;
  cookie: string;
  sw: string;
}

type Headers = Record<string, string>;

const host = (u: string) => new URL(u).host;
const DASH_PP = 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=()';

/** The shell's variants, chosen by the path it is loaded at (which the
 * shell then replaces with /): `app` and `term` are ADR-0014's; `nocoop`
 * (no COOP) and `nooac` (no Origin-Agent-Cluster on the shell or the
 * frame) are controls for M-3 and M-9. */
export type Variant = 'app' | 'term' | 'nocoop' | 'nooac';
function variantOf(path: string): Variant {
  if (path.startsWith('/__m/term')) return 'term';
  if (path.startsWith('/__m/nocoop')) return 'nocoop';
  if (path.startsWith('/__m/nooac')) return 'nooac';
  return 'app';
}

/** ADR-0014 §3.3's shell headers, `frame` the one a or r origin it frames. */
function shellHeaders(own: string, frame: string, v: Variant): Headers {
  const h: Headers = {
    'Content-Security-Policy':
      `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' wss://${host(own)}; ` +
      `frame-src ${frame}; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': `${DASH_PP}, clipboard-read=()`,
    'Referrer-Policy': 'no-referrer',
    'Origin-Agent-Cluster': '?1',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex',
  };
  if (v === 'nocoop') delete h['Cross-Origin-Opener-Policy'];
  if (v === 'nooac') delete h['Origin-Agent-Cluster'];
  return h;
}

/** The shell's script: the address becomes / before anything else (§6),
 * then the one frame, as D mounts it. What it found stays in memory. */
function shellScript(frameOrigin: string, v: Variant): string {
  const term = v === 'term';
  const kind = term ? 'term' : 'app';
  const src = frameOrigin + (term ? '/__bb/term' : v === 'nooac' ? '/__bb/start?nooac' : '/__bb/start');
  return `'use strict';
window.found = location.pathname + location.search + location.hash;
window.lengthAtStart = history.length;
if (window.found !== '/') history.replaceState(null, '', '/');
const f = document.createElement('iframe');
f.setAttribute('sandbox', ${JSON.stringify(SANDBOX[kind])});
f.setAttribute('allow', ${JSON.stringify(ALLOW[kind])});
f.setAttribute('title', 'resource');
f.width = '900';
f.height = '500';
f.src = ${JSON.stringify(src)};
document.body.append(f);
`;
}

const WORKER = `'use strict';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (new URL(e.request.url).pathname === '/app/sw-ping') e.respondWith(new Response('sw'));
});
`;

const html = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>\n`;

export interface FixtureServer {
  log: Logged[];
  close(): Promise<void>;
}

export async function startServer(): Promise<FixtureServer> {
  const log: Logged[] = [];
  const key = readFileSync('/certs/server.key');
  const cert = readFileSync('/certs/server.fullchain.crt');
  const server: Server = createServer({ key, cert }, (req, res) => handle(req, res, log));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(443, '127.0.0.1', () => resolve());
  });
  return {
    log,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function send(res: ServerResponse, status: number, type: string, body: string, headers: Headers = {}): void {
  res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(body);
}

function refuse(res: ServerResponse): void {
  send(res, 403, 'text/html; charset=utf-8', html('Lem', '<p>refused</p>'), {
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
  });
}

function handle(req: IncomingMessage, res: ServerResponse, log: Logged[]): void {
  const h = (n: string) => {
    const v = req.headers[n];
    return Array.isArray(v) ? v.join(', ') : (v ?? '');
  };
  const hostName = h('host').toLowerCase();
  const url = new URL(req.url ?? '/', `https://${hostName}`);
  const path = url.pathname;
  log.push({
    at: Date.now(),
    host: hostName,
    method: req.method ?? '',
    path: url.pathname + url.search,
    dest: h('sec-fetch-dest'),
    mode: h('sec-fetch-mode'),
    site: h('sec-fetch-site'),
    user: h('sec-fetch-user'),
    origin: h('origin'),
    referer: h('referer'),
    cookie: h('cookie'),
    sw: h('service-worker'),
  });
  // Request bodies are not read; drain them.
  req.resume();
  const dest = h('sec-fetch-dest');
  const docOk = dest === 'document' || dest === '';
  const frameOk = dest === 'iframe' || dest === '';

  if (path === '/__m/api') {
    send(res, 200, 'application/json', '{"ok":true}', { 'Cache-Control': 'no-store' });
    return;
  }

  const own = `https://${hostName}`;
  const shellOf: Record<string, { a: string; r: string }> = { [host(T)]: { a: A, r: R }, [host(TH)]: { a: AH, r: AH } };

  // t hosts: the shell, its script, nothing else.
  if (shellOf[hostName]) {
    const frames = shellOf[hostName];
    const script = /^\/__lem\/tab\/shell-(app|term|nocoop|nooac)\.js$/.exec(path);
    if (script) {
      const v = script[1] as Variant;
      send(res, 200, 'text/javascript', shellScript(v === 'term' ? frames.r : frames.a, v), {
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      return;
    }
    if (!docOk) {
      refuse(res);
      return;
    }
    // A terminal's shell (path /__m/term...) frames r, an app's frames a:
    // the CSP names exactly that one origin, as §3.3 says.
    const v = variantOf(path);
    send(
      res,
      200,
      'text/html; charset=utf-8',
      html('shell', `<div id="bar">bar</div><script src="/__lem/tab/shell-${v}.js"></script>`),
      shellHeaders(own, v === 'term' ? frames.r : frames.a, v),
    );
    return;
  }

  // a hosts: the connection frame, the content frame, the worker, and (for
  // comparison only, never in Lem) a top-level page.
  if (hostName === host(A) || hostName === host(AH)) {
    const t = hostName === host(A) ? T : TH;
    if (path === '/__bitbang__/label-sw.js') {
      send(res, 200, 'text/javascript', WORKER, { 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' });
      return;
    }
    if (path === '/__bb/start') {
      if (!frameOk) {
        refuse(res);
        return;
      }
      const headers: Headers = {
        'Content-Security-Policy': `script-src 'self'; frame-src 'self'; frame-ancestors ${D} ${t}`,
        'Origin-Agent-Cluster': '?1',
        'Referrer-Policy': 'same-origin',
        'Cache-Control': 'no-cache',
      };
      if (url.searchParams.has('nooac')) delete headers['Origin-Agent-Cluster'];
      send(res, 200, 'text/html; charset=utf-8', html('start', '<iframe id="content" src="/app/" width="860" height="460" title="app"></iframe>'), headers);
      return;
    }
    if (path === '/app/sw-ping') {
      send(res, 200, 'text/plain', 'net', { 'Cache-Control': 'no-store' });
      return;
    }
    if (path.startsWith('/app/')) {
      // What the worker builds for an app document: frame-ancestors 'self',
      // D and (ADR-0014 §3.2) the own t origin.
      send(res, 200, 'text/html; charset=utf-8', html('app', `<p>app ${path}</p>`), {
        'Content-Security-Policy': `frame-ancestors 'self' ${D} ${t}`,
        'Cache-Control': 'no-cache',
      });
      return;
    }
    if (path === '/top') {
      send(res, 200, 'text/html; charset=utf-8', html('a at top level', '<p>a at top level (comparison only)</p>'), { 'Cache-Control': 'no-store' });
      return;
    }
    refuse(res);
    return;
  }

  if (hostName === host(R)) {
    if (path === '/__bb/term' && frameOk) {
      send(res, 200, 'text/html; charset=utf-8', html('term', '<p>term</p>'), {
        'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-src 'none'; worker-src 'none'; frame-ancestors ${D} ${T}`,
        'Origin-Agent-Cluster': '?1',
        'Cache-Control': 'no-cache',
      });
      return;
    }
    refuse(res);
    return;
  }

  if (hostName === host(D)) {
    // The Workspace: D's headers (internal/cp/serve), one frame, as
    // FrameHost mounts it.
    const term = path === '/term';
    const kind = term ? 'term' : 'app';
    const src = term ? `${R}/__bb/term` : `${A}/__bb/start`;
    send(res, 200, 'text/html; charset=utf-8', html('Workspace', `<iframe sandbox="${SANDBOX[kind]}" allow="${ALLOW[kind]}" src="${src}" width="900" height="500" title="resource"></iframe>`), {
      'Content-Security-Policy':
        `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' wss://${host(D)}; ` +
        `frame-src https://*.${SUFFIX}; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'same-origin',
      'Permissions-Policy': DASH_PP,
      'Cache-Control': 'no-cache',
    });
    return;
  }

  if (hostName === host(EVIL)) {
    send(
      res,
      200,
      'text/html; charset=utf-8',
      html(
        'evil',
        `<p>${path}</p>` +
          `<a id="to-root" href="${T}/">root</a> <a id="to-path" href="${T}/x/y?q=1#/admin">path</a> ` +
          `<a id="to-term" href="${T}/__m/term">term</a> <a id="to-nocoop" href="${T}/__m/nocoop">no COOP</a> ` +
          `<a id="to-hostile" href="${TH}/">hostile</a>`,
      ),
      { 'Cache-Control': 'no-store' },
    );
    return;
  }
  refuse(res);
}
