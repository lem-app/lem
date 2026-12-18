// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A picture pasted and files dropped on a terminal go to the machine, each on a stream of its own,
// and their quoted paths are typed at the cursor with no Enter. The fake host takes the "file" and
// "folder" streams as the engine does and writes nothing; the engine's own rules for writing are
// tested in internal/engine/resources. Paste and drop are dispatched as the browser would send
// them, at the frame that has the keys.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, activateFrame, hostLog, open, resourceFrame, signIn, type HostLine } from '../lib/rt.ts';

const termA = (l: HostLine[], t0: number) => l.filter((x) => x.at >= t0 && x.terminal === RES.termA.id);
const typedSince = async (t0: number) => termA(await hostLog('stdin'), t0).map((l) => String(l.data)).join('');
const filesSince = async (t0: number) => termA(await hostLog('file'), t0);

async function shell(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

test('a pasted picture goes to the machine and its path is typed, with no Enter', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'Firefox ignores clipboardData on a synthetic paste event');
  const f = await shell(page);
  const t0 = Date.now();
  await f.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(40000).fill(1)], 'image.png', { type: 'image/png' }));
    document.querySelector('.xterm-helper-textarea')?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => typedSince(t0)).toBe('/home/rt/.lem/pasted/paste-20261217-101010.png ');
  const [file] = await filesSince(t0);
  expect(file).toMatchObject({ into: 'paste', size: 40000, got: 40000 });
});

test('text pasted with a picture is pasted as text', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'Firefox ignores clipboardData on a synthetic paste event');
  const f = await shell(page);
  const t0 = Date.now();
  await f.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'words');
    dt.items.add(new File([new Uint8Array(10)], 'image.png', { type: 'image/png' }));
    document.querySelector('.xterm-helper-textarea')?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => typedSince(t0)).toBe('words');
  expect(await filesSince(t0)).toEqual([]);
});

test('files dropped on the terminal say where they go, go there, and their paths are typed', async ({ page }) => {
  const f = await shell(page);
  const t0 = Date.now();
  await f.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['one'], 'notes.txt'));
    dt.items.add(new File(['two two'], "it's here.log"));
    (window as unknown as { __drop: DataTransfer }).__drop = dt;
    document.body.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect(f.locator('.lem-note')).toHaveText('Drop into ~/dev/api');
  await f.evaluate(() => {
    const dt = (window as unknown as { __drop: DataTransfer }).__drop;
    document.body.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => typedSince(t0)).toBe(`/home/rt/dev/api/notes.txt '/home/rt/dev/api/it'\\''s here.log' `);
  expect((await filesSince(t0)).map((l) => [l.into, l.name, l.got])).toEqual([
    ['here', 'notes.txt', 3],
    ['here', "it's here.log", 7],
  ]);
});

// The program in front goes elsewhere between the drag saying where the files go and the drop:
// they are not written there, nor anywhere, and the user is told to drop again, which then goes
// where the new hint says.
test('files dropped after the terminal changed folder are refused, and dropping again sends them', async ({ page }) => {
  const moveTo = async (to: string) => expect((await fetch(`${HOST_API}/folder?to=${encodeURIComponent(to)}`)).status).toBe(204);
  const f = await shell(page);
  const drag = async (kind: 'dragover' | 'drop') =>
    f.evaluate((k) => {
      const w = window as unknown as { __drop?: DataTransfer };
      if (w.__drop === undefined) {
        w.__drop = new DataTransfer();
        w.__drop.items.add(new File(['one'], 'notes.txt'));
      }
      document.body.dispatchEvent(new DragEvent(k, { dataTransfer: w.__drop, bubbles: true, cancelable: true }));
    }, kind);
  try {
    const t0 = Date.now();
    await drag('dragover');
    await expect(f.locator('.lem-note')).toHaveText('Drop into ~/dev/api');
    await moveTo('/home/rt/dev/web');
    await drag('drop');
    await expect(f.locator('.lem-note')).toHaveText("The terminal's folder changed: drop again");
    await expect.poll(async () => (await filesSince(t0)).map((l) => [l.name, l.refused])).toEqual([['notes.txt', 'folder_changed']]);
    expect(await typedSince(t0)).toBe('');

    // A new drag asks again.
    const t1 = Date.now();
    await drag('dragover');
    await expect(f.locator('.lem-note')).toHaveText('Drop into ~/dev/web');
    await drag('drop');
    await expect.poll(() => typedSince(t1)).toBe('/home/rt/dev/web/notes.txt ');
  } finally {
    await moveTo('/home/rt/dev/api');
  }
});
