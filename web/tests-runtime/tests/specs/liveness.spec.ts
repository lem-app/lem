// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, test } from '../lib/fixtures.ts';
import { RES, SUFFIX, cpState, open, resourceFrame, signIn, since } from '../lib/rt.ts';

// A terminal: only Lem's own frame is loaded again for its silence, an app's never.
const TERM = RES.termA;
const RESTARTED = 'This pane stopped and was restarted';

const made = async (from: number) => since((await cpState()).connections, from).filter((c) => c.resource === TERM.id);

test.skip(({ browserName }) => browserName !== 'chromium', "only Chromium can be told to give each label a process of its own and to kill one frame's");

// Labels in processes of their own, as where they are on another site than the dashboard's: only
// then can one frame's process be killed and the dashboard live on.
test.use({
  launchOptions: {
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns', `--isolate-origins=https://[*.]${SUFFIX}`],
  },
});

interface Seen {
  quiet: number | null;
  swapped: number | null;
  status: string | null;
  note: boolean;
  frames: number;
}

test('a pane whose frame process is killed says Not responding, is loaded again 10 s after its first unanswered ping, and connects anew', async ({ page, context }) => {
  test.setTimeout(150_000);
  await signIn(page);
  await open(page, TERM);
  // Refused for a frame in the dashboard's own process: the kill below would take the page too.
  const frame = await context.newCDPSession(await resourceFrame(page, TERM));
  // Playwright takes the page for crashed when a frame's process dies and refuses every call on
  // it, so from the kill on the dashboard is read over a session opened before.
  const d = await context.newCDPSession(page);
  const read = async (): Promise<Seen> => {
    const r = (await d.send('Runtime.evaluate', { expression: 'window.__seen()', returnByValue: true })) as { result: { value?: Seen } };
    if (r.result.value === undefined) throw new Error('the dashboard does not answer');
    return r.result.value;
  };
  await page.evaluate(
    ({ id, label, note }) => {
      let quiet: number | null = null;
      let swapped: number | null = null;
      new MutationObserver((list) => {
        const chip = document.querySelector(`button[aria-label="Connection: ${label}"]`);
        if (quiet === null && chip?.textContent?.includes('Not responding') === true) quiet = Date.now();
        for (const m of list) for (const n of m.addedNodes) if (n instanceof HTMLIFrameElement && swapped === null) swapped = Date.now();
      }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
      (window as unknown as { __seen: () => unknown }).__seen = () => ({
        quiet,
        swapped,
        status: document.querySelector(`[data-testid="tab-${id}"]`)?.getAttribute('data-status') ?? null,
        note: document.body.innerText.includes(note),
        frames: document.querySelectorAll('iframe').length,
      });
    },
    { id: TERM.id, label: TERM.label, note: RESTARTED },
  );
  const before = await read();
  expect(before).toMatchObject({ quiet: null, swapped: null, status: 'open', note: false, frames: 1 });
  const killed = Date.now();
  // Never answered: the process that would answer is gone.
  frame.send('Page.crash').catch(() => {});
  await expect.poll(async () => (await read()).swapped, { timeout: 30_000 }).not.toBeNull();
  const at = await read();
  const quiet = at.quiet ?? 0;
  const swapped = at.swapped ?? 0;
  expect(at.quiet, 'the pane never said Not responding').not.toBeNull();
  // A ping every 5 s: the first one unanswered goes at most 5 s after the kill, the pane says
  // Not responding 5 s after that, and the frame is loaded again 5 s later. A second's allowance
  // for a timer that fires late.
  expect(swapped - quiet, 'not reloaded one round after Not responding').toBeLessThanOrEqual(6_000);
  expect(swapped - quiet, 'reloaded without a second unanswered ping').toBeGreaterThan(4_000);
  expect(swapped - killed, 'not reloaded within 10 s of the first unanswered ping').toBeLessThanOrEqual(16_000);
  expect(swapped - killed, 'one unanswered ping was enough to reload the frame').toBeGreaterThan(9_000);
  expect(at.note, 'the pane does not say it was restarted').toBe(true);
  await expect.poll(async () => (await read()).status, { timeout: 30_000 }).toBe('open');
  expect((await made(killed)).length, 'the reloaded frame did not connect anew').toBeGreaterThan(0);
  // The new frame answers: the note goes, and nothing is reloaded again.
  await expect.poll(async () => (await read()).note, { timeout: 30_000 }).toBe(false);
  const settled = (await made(killed)).length;
  await new Promise((r) => setTimeout(r, 12_000));
  expect(await read()).toMatchObject({ status: 'open', note: false, frames: 1 });
  expect((await made(killed)).length, 'a frame that answers was reloaded').toBe(settled);
});
