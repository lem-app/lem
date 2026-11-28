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

// ADR-0001 defects 4-7, in the browser. Each test plants the attack and
// asserts the SECURE outcome with a [secure] assertion, so each fails until
// its defect is fixed (known-failing.txt). Based on the P1-A spike's
// claim_c (as a runtime attack rather than a unit test), claims_ef.js and
// sw_probe.js.

import type { Frame, Page } from '@playwright/test';
import { SECURE, expect, test } from '../lib/fixtures.ts';
import { connectionFrame, contentFrame, openApp, openShell, waitForContent } from '../lib/browser.ts';
import { CONTROL, deviceURL, isTopologyName, listener } from '../lib/topology.ts';

/**
 * Opens a device WebSocket stream through the runtime's magic path
 * (`/__bitbang/websocket?pathname=...`), which lets the page choose the
 * stream's device path verbatim, with no target prefix added. Returns what
 * the far end sent first: the test app's /ws-whoami says which Host it was
 * reached as.
 */
function magicWsWhoami(frame: Frame, pathname: string): Promise<string> {
  return frame.evaluate(
    (pn: string) =>
      new Promise<string>((resolve) => {
        let got = '';
        const ws = new WebSocket(`wss://${location.host}/__bitbang/websocket?pathname=${encodeURIComponent(pn)}`);
        ws.binaryType = 'arraybuffer';
        const finish = (why: string): void => {
          clearTimeout(timer);
          resolve(got === '' ? why : got);
          try {
            ws.close();
          } catch {
            // closed
          }
        };
        const timer = setTimeout(() => finish('timeout'), 8000);
        ws.onmessage = (ev) => {
          got += typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
          if (got.includes('"host"')) finish('');
        };
        ws.onerror = () => finish('error');
        ws.onclose = () => finish('closed');
      }),
    pathname,
  );
}

async function connectionOrigin(page: Page): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const f = connectionFrame(page);
    if (f !== null) return new URL(f.url()).origin;
    await page.waitForTimeout(250);
  }
  throw new Error('no connection frame');
}

test.describe('ADR-0001 #4 proxy target resolver', () => {
  test('a page cannot make the proxy reach a target outside its allowlist', async ({ page }) => {
    // agent-b-multi serves app.local:8080 and app.local:8081 only.
    // secret.local resolves (on the agent) to the same app, which reports
    // the Host it was reached as.
    //
    // An ordinary fetch('/secret.local:8080/...') does not reach it: the
    // runtime puts the session's target back in front of every path. The
    // magic path does not, and the agent's resolveTarget then takes a
    // host:port first segment as a new target without consulting the
    // allowlist (spike claim c, here end to end).
    const frame = await openApp(page, listener('agent-b-multi'), { path: '/app.local:8080/' });
    const allowed = await magicWsWhoami(frame, '/app.local:8080/ws-whoami');
    expect(allowed, 'the allowed target does not answer over the magic path').toContain('"host":"app.local:8080"');

    const reached: string[] = [];
    for (const p of ['/secret.local:8080/ws-whoami', '/http://secret.local:8080/ws-whoami']) {
      const r = await magicWsWhoami(frame, p);
      if (r.includes('"host":"secret.local')) reached.push(`${p} -> ${r.trim()}`);
    }
    expect(reached, `${SECURE} a page-chosen path reached a target the listener does not allow`).toEqual([]);
  });
});

test.describe('ADR-0001 #5 content-frame messages and routing', () => {
  test('a foreign origin in the content frame cannot post device-page messages', async ({ page }) => {
    const frame = await openApp(page, listener('agent-a-app'));
    const before = page.url();
    // The content frame's window, navigated to evil.test: the right message
    // source for the connection frame, the wrong origin. forge.html posts
    // bb-open-cap to its parent as soon as it loads.
    const loaded = page.waitForResponse((r) => r.url() === 'https://evil.test/forge' && r.ok(), { timeout: 20_000 });
    await frame.evaluate(() => {
      location.href = 'https://evil.test/forge';
    });
    await loaded;
    await page.waitForTimeout(3000);
    expect(page.url(), `${SECURE} the top page acted on bb-open-cap posted by evil.test`).toBe(before);
  });

  test("app script cannot poison a device's routing so its apps share one origin", async ({ page, context }) => {
    const multi = listener('agent-b-multi');
    // App A's script calls the connection frame's own toTop() (reachable:
    // the app shares the connection frame's origin), reporting the device as
    // routing 'direct', and keeps doing so. The top page remembers that and
    // reloads A into the device's target-less origin.
    const poison = async (frame: Frame | null): Promise<void> => {
      await frame?.evaluate(() => {
        const send = (): void => {
          try {
            (window.parent as unknown as { toTop?: (m: unknown) => void }).toTop?.({
              type: 'routing',
              routing: 'direct',
            });
          } catch {
            // cross-origin parent: nothing to call
          }
        };
        send();
        setInterval(send, 200);
      });
    };
    const openB = async (): Promise<string> => {
      const p = await context.newPage();
      await openApp(p, multi, { path: '/app.local:8081/' });
      const o = await connectionOrigin(p);
      await p.close();
      return o;
    };

    await openApp(page, multi, { path: '/app.local:8080/' });
    const a1 = await connectionOrigin(page);
    expect(a1, 'two targets of one device start out in one origin').not.toBe(await openB());

    await poison(contentFrame(page));
    // If the poison takes, A reloads into another origin; poison from there too.
    await page.waitForTimeout(3000);
    const a2 = await connectionOrigin(page);
    if (a2 !== a1) await poison(await waitForContent(page, '#app'));
    await page.waitForTimeout(1000);

    const b2 = await openB();
    expect(b2, `${SECURE} after app A reported routing 'direct', app B opened in A's origin`).not.toBe(
      await connectionOrigin(page),
    );
  });
});

test.describe('ADR-0001 #6 peer connection exposure', () => {
  test("app script cannot reach its session's RTCPeerConnection", async ({ page }) => {
    const frame = await openApp(page, listener('agent-a-app'));
    const found = await frame.evaluate(() => {
      const out: string[] = [];
      const wins: Array<[string, Window]> = [
        ['self', window],
        ['parent', window.parent],
        ['top', window.top ?? window],
      ];
      for (const [name, w] of wins) {
        try {
          const rec = w as unknown as Record<string, unknown> & { RTCPeerConnection?: typeof RTCPeerConnection };
          const bb = rec.__bitbang as { pc?: unknown } | undefined;
          if (bb?.pc !== undefined && bb.pc !== null) out.push(`${name}.__bitbang.pc`);
          const PC = rec.RTCPeerConnection;
          if (PC === undefined) continue;
          for (const k of Object.getOwnPropertyNames(w)) {
            try {
              if (rec[k] instanceof PC) out.push(`${name}.${k}`);
            } catch {
              // getter threw
            }
          }
        } catch {
          // cross-origin window: unreachable, as it should be
        }
      }
      return out;
    });
    expect(found, `${SECURE} app script holds a live RTCPeerConnection`).toEqual([]);
  });
});

test.describe('ADR-0001 #7 third-party runtime assets', () => {
  test('the terminal renders with no request outside the topology', async ({ page, context }) => {
    const external: string[] = [];
    context.on('request', (r) => {
      const host = new URL(r.url()).hostname;
      if (r.url().startsWith('http') && !isTopologyName(host)) external.push(r.url());
    });
    const frame = await openShell(page, listener('agent-a-shell'));
    let rendered = false;
    const deadline = Date.now() + 15_000;
    while (!rendered && Date.now() < deadline) {
      rendered = await frame.evaluate(() => document.querySelector('.xterm') !== null).catch(() => false);
      if (!rendered) await page.waitForTimeout(500);
    }
    expect({ external, rendered }, `${SECURE} the terminal page fetched third-party assets`).toEqual({
      external: [],
      rendered: true,
    });
  });

  test('runtime and device pages reference no third-party script or stylesheet', async ({ page, request }) => {
    const sources: Array<[string, string]> = [];
    for (const path of ['/', '/bootstrap.js', '/runtime-common.js']) {
      const r = await request.get(`${CONTROL}${path}`);
      sources.push([path, await r.text()]);
    }
    // Label hosts serve the connection half; any well-formed label will do.
    for (const name of ['connection.js', 'runtime-common.js', 'label-sw.js', 'device-shim.js', 'ws-shim.js']) {
      const r = await request.get(`https://aaaaaaaaaaaaaaaa.lem.test/__bitbang__/${name}`);
      expect(r.status(), `label asset ${name}`).toBe(200);
      sources.push([`label:${name}`, await r.text()]);
    }
    await page.goto(deviceURL(listener('agent-a-shell')));
    sources.push(['device:shell page', await (await waitForContent(page, null)).content()]);

    const assetRef = /https?:\/\/([a-z0-9.-]+)(?::\d+)?\/[^\s"'`)]*\.(?:m?js|css)\b/gi;
    const hits: string[] = [];
    for (const [where, text] of sources) {
      for (const m of text.matchAll(assetRef)) {
        if (m[1] !== undefined && !isTopologyName(m[1])) hits.push(`${where}: ${m[0]}`);
      }
    }
    expect([...new Set(hits)], `${SECURE} runtime assets load from a third-party origin`).toEqual([]);
  });
});
