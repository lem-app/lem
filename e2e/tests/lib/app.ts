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

// What the tests do inside a device's content frame, as the app's own script
// would. Each function body runs in the browser, so it is self-contained.

import type { Frame } from '@playwright/test';

export interface Me {
  auth: boolean;
  session?: string;
}

export function me(frame: Frame): Promise<Me> {
  return frame.evaluate(async () => (await (await fetch('/me', { cache: 'no-store' })).json()) as Me);
}

export function login(frame: Frame): Promise<boolean> {
  return frame.evaluate(async () => {
    const r = await fetch('/login', { method: 'POST' });
    return ((await r.json()) as { ok: boolean }).ok;
  });
}

export interface EchoResult {
  ok: boolean;
  sent: string;
  got?: string;
  error?: string;
}

export function wsEcho(frame: Frame): Promise<EchoResult> {
  return frame.evaluate(
    () =>
      new Promise<EchoResult>((resolve) => {
        const sent = `e2e-ws-echo-${Date.now()}-${Math.random()}`;
        const ws = new WebSocket(`wss://${location.host}/ws`);
        const timer = setTimeout(() => resolve({ ok: false, sent, error: 'timeout' }), 15_000);
        ws.onopen = () => ws.send(sent);
        ws.onmessage = (ev) => {
          clearTimeout(timer);
          resolve({ ok: ev.data === sent, sent, got: String(ev.data) });
          ws.close();
        };
        ws.onerror = () => {
          clearTimeout(timer);
          resolve({ ok: false, sent, error: 'ws error' });
        };
      }),
  );
}

export interface TerminalResult {
  echo: boolean;
  resize: boolean;
  tail: string;
}

/**
 * Drives the device's PTY over the runtime's `/__bitbang/shell` WebSocket
 * (tag-byte framing: 0 stdin, 1/2 output, 4 resize), which is what the
 * terminal page itself uses. Not through xterm.js: the device's terminal
 * page loads that from a CDN, which this network cannot reach (ADR-0001 #7).
 */
export function terminalRoundTrip(frame: Frame): Promise<TerminalResult> {
  return frame.evaluate(
    () =>
      new Promise<TerminalResult>((resolve) => {
        const r: TerminalResult = { echo: false, resize: false, tail: '' };
        const ws = new WebSocket(`wss://${location.host}/__bitbang/shell?pty=true&cols=80&rows=24`);
        ws.binaryType = 'arraybuffer';
        const dec = new TextDecoder();
        const marker = `LEME2E_${Math.floor(Math.random() * 1e9)}`;
        let out = '';
        const stdin = (s: string): void => {
          const b = new TextEncoder().encode(s);
          const f = new Uint8Array(1 + b.length);
          f[0] = 0;
          f.set(b, 1);
          ws.send(f.buffer);
        };
        const resize = (cols: number, rows: number): void => {
          ws.send(new Uint8Array([4, cols & 0xff, cols >> 8, rows & 0xff, rows >> 8]).buffer);
        };
        const done = (): void => {
          clearTimeout(timer);
          r.tail = out.slice(-300);
          resolve(r);
          ws.close();
        };
        const timer = setTimeout(done, 25_000);
        ws.onopen = () => setTimeout(() => stdin(`echo ${marker}_$((6*7))\n`), 300);
        ws.onmessage = (ev) => {
          const u = new Uint8Array(ev.data as ArrayBuffer);
          if (u[0] === 1 || u[0] === 2) out += dec.decode(u.subarray(1), { stream: true });
          if (!r.echo && out.includes(`${marker}_42`)) {
            r.echo = true;
            resize(123, 41);
            setTimeout(() => stdin('stty size\n'), 300);
          } else if (r.echo && /\b41 123\b/.test(out)) {
            r.resize = true;
            done();
          }
        };
        ws.onerror = () => done();
      }),
  );
}
