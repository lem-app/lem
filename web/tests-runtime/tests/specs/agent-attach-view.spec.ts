// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Files dropped on the Agent view go with the next message, the owner's only; a message sent with
// files shows them as files, above its words, and after a reload the pictures Lem pasted still. The
// fake host takes the "file" streams as the engine does (fakehost/files.go); the session's copy of
// a message is said by the spec, as the plugin writes it (register.test.mjs).

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, activateFrame, hostLog, resourceFrame } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';
import { SESSION, agent, host, layoutButton, says, sent, state, terminal, units } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt', 'attach');
  await agent.outcome({ ok: true });
});
test.afterEach(() => agent.off());

const PASTED = '/home/rt/.lem/pasted/paste-20261217-101010.png';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const filesSince = async (t0: number) => (await hostLog('file')).filter((l) => l.at >= t0 && l['terminal'] === RES.termA.id);
const dropping = (f: Frame) => f.locator('.lem-agent-drop');
const shelf = (f: Frame) => f.locator('.lem-box').getByRole('list', { name: 'Files' });
const userUnit = (f: Frame) => units(f).and(f.locator('[data-role="user"]'));

async function inView(page: Page, f: Frame): Promise<Frame> {
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(f.locator('.lem-box-field')).toBeVisible();
  return f;
}

/** A drag of files over the element at sel, then (unless only dragging) their drop: whether each was cancelled. */
function drag(f: Frame, sel: string, kinds: string[]) {
  return f.evaluate(
    ([sel, kinds, png]) => {
      const w = window as unknown as { __drop?: DataTransfer };
      if (w.__drop === undefined) {
        w.__drop = new DataTransfer();
        w.__drop.items.add(new File(['one'], 'notes.txt', { type: 'text/plain' }));
        w.__drop.items.add(new File([Uint8Array.from(atob(png as string), (c) => c.charCodeAt(0))], 'shot.png', { type: 'image/png' }));
      }
      const at = document.querySelector(sel as string)!;
      return (kinds as string[]).map((k) => {
        const e = new DragEvent(k, { dataTransfer: w.__drop!, bubbles: true, cancelable: true });
        at.dispatchEvent(e);
        return e.defaultPrevented;
      });
    },
    [sel, kinds, PNG] as const,
  );
}

test('files dropped anywhere on the conversation go with the next message, and it shows them as files', async ({ page }) => {
  await agent.session();
  await agent.say(says('a1', 'Ready.'), state('idle'));
  const f = await inView(page, await terminal(page));
  const t0 = Date.now();
  const href = await f.evaluate(() => location.href);
  expect(await drag(f, '.lem-agent-scroll', ['dragenter', 'dragover'])).toEqual([false, true]);
  await expect(dropping(f)).toBeVisible();
  await expect(dropping(f)).toHaveText('Drop files to attach');
  expect(await drag(f, '.lem-agent-scroll', ['drop'])).toEqual([true]);
  await expect(dropping(f)).toBeHidden();
  await expect.poll(async () => (await filesSince(t0)).map((l) => [l['into'], l['name']])).toEqual([['here', 'notes.txt'], ['paste', 'shot.png']]);
  await expect(shelf(f).getByRole('listitem')).toHaveCount(2);
  await expect(shelf(f).getByRole('listitem').filter({ hasText: 'shot.png' })).not.toContainText('Sending');
  await expect(shelf(f).getByRole('listitem').filter({ hasText: 'notes.txt' })).not.toContainText('Sending');
  // Nothing of the drop went to the terminal, and the frame is where it was.
  expect(await f.evaluate(() => location.href)).toBe(href);
  // Unanswered until its copy came, as a session takes a message: the page knows it by then.
  await agent.outcome(null);
  const t1 = Date.now();
  await f.locator('.lem-box-field').fill('what is wrong here?');
  await f.locator('.lem-box-field').press('Enter');
  await expect.poll(() => agent.actions(t1)).toEqual([
    expect.objectContaining({ do: 'queue', text: 'what is wrong here?', files: ['/home/rt/dev/api/notes.txt', PASTED] }),
  ]);
  // The session's copy, as the plugin writes it: shown as the words, the files above them.
  await agent.say(sent('u1', `what is wrong here? /home/rt/dev/api/notes.txt ${PASTED}`));
  const mine = userUnit(f);
  await expect(mine).toHaveCount(1);
  await expect(mine.locator('.lem-agent-plain')).toHaveText('what is wrong here?');
  const files = mine.getByRole('list', { name: 'Files' }).getByRole('listitem');
  await expect(files).toHaveText(['notes.txt', 'shot.png']);
  // The picture as itself, the other file by its name.
  await expect(files.nth(1).locator('canvas')).toBeVisible();
  await expect(files.nth(0).locator('canvas')).toBeHidden();

  // After a reload the page knows only the pictures Lem pasted, by their paths; the other path stays text.
  await page.reload();
  const g = await inView(page, await resourceFrame(page, RES.termA));
  const again = userUnit(g);
  await expect(again.locator('.lem-agent-plain')).toHaveText('what is wrong here? /home/rt/dev/api/notes.txt');
  await expect(again.getByRole('list', { name: 'Files' }).getByRole('listitem')).toHaveText(['paste-20261217-101010.png']);
  await expect(again.getByRole('list', { name: 'Files' }).locator('canvas')).toBeHidden();
});

test('a file dropped on a session with a key goes to that session\'s folder, not the terminal\'s', async ({ page }) => {
  await agent.session({ ...SESSION, key: 'fedcba9876543210', cwd: '/home/rt/dev/web' });
  await agent.say(says('a1', 'Ready.'), state('idle'));
  const f = await inView(page, await terminal(page));
  expect(await drag(f, '.lem-agent-scroll', ['dragover', 'drop'])).toEqual([true, true]);
  await expect(shelf(f).getByRole('listitem').filter({ hasText: 'notes.txt' })).not.toContainText('Sending');
  await expect(shelf(f).getByRole('listitem').filter({ hasText: 'shot.png' })).not.toContainText('Sending');
  const t0 = Date.now();
  await f.locator('.lem-box-field').fill('look');
  await f.locator('.lem-box-field').press('Enter');
  await expect.poll(() => agent.actions(t0)).toEqual([expect.objectContaining({ text: 'look', files: ['/home/rt/dev/web/notes.txt', PASTED] })]);
});

/** What drag() carries from now on: text files of these names. */
const carries = (f: Frame, ...names: string[]) =>
  f.evaluate((names) => {
    const dt = new DataTransfer();
    for (const n of names) dt.items.add(new File([n], n, { type: 'text/plain' }));
    (window as unknown as { __drop?: DataTransfer }).__drop = dt;
  }, names);

test.describe('the session a file was dropped on', () => {
  const [A, B] = ['fedcba9876543210', '0123456789abcdef'];
  const showing = async (key: string) => {
    await agent.session({ ...SESSION, key, cwd: '/home/rt/dev/web' });
    await agent.say(says('a1', `Ready, ${key}.`), state('idle'));
  };
  // A runs on where termA's page does not show it.
  const elsewhere = (s: object | null) => host('session', JSON.stringify(s), '', RES.termB.id);
  test.afterEach(() => elsewhere(null));
  const file = (f: Frame, name: string) => shelf(f).getByRole('listitem').filter({ hasText: name });

  /** Two files dropped on A, and B shown while the first is on its way. */
  async function movedMidway(page: Page): Promise<Frame> {
    await showing(A);
    const f = await inView(page, await terminal(page));
    await carries(f, 'one.txt', 'two.txt');
    await f.evaluate(() => {
      const w = window as unknown as { rtLet?: () => void };
      const read = Blob.prototype.arrayBuffer;
      const let_ = new Promise<void>((r) => { w.rtLet = r; });
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        await let_;
        return read.call(this);
      };
    });
    await drag(f, '.lem-agent-scroll', ['dragover', 'drop']);
    await expect(file(f, 'one.txt')).toContainText('Sending');
    await showing(B);
    await expect(units(f)).toContainText([B]);
    return f;
  }
  const letGo = (f: Frame) => f.evaluate(() => (window as unknown as { rtLet: () => void }).rtLet());

  test('is where each goes, whatever is shown by the time it is sent', async ({ page }) => {
    const t0 = Date.now();
    await elsewhere({ ...SESSION, key: A });
    const f = await movedMidway(page);
    await letGo(f);
    await expect.poll(async () => (await filesSince(t0)).map((l) => [l['name'], l['session']])).toEqual([['one.txt', A], ['two.txt', A]]);
  });

  test('has ended: the file is refused, and sent again goes to no other', async ({ page }) => {
    const t0 = Date.now();
    const f = await movedMidway(page);
    await letGo(f);
    await expect(file(f, 'two.txt')).toContainText('two.txt could not be sent');
    const again = file(f, 'two.txt').getByRole('button', { name: 'Send again' });
    await again.click();
    await expect(file(f, 'two.txt')).toContainText('two.txt could not be sent');
    expect((await filesSince(t0)).filter((l) => l['name'] === 'two.txt')).toEqual([]);
    await elsewhere({ ...SESSION, key: A });
    await again.click();
    await expect.poll(async () => (await filesSince(t0)).filter((l) => l['name'] === 'two.txt').map((l) => l['session'])).toEqual([A]);
  });

  test('has its folder named before the drop', async ({ page }) => {
    await showing(A);
    const f = await inView(page, await terminal(page));
    await carries(f, 'one.txt');
    await drag(f, '.lem-agent-scroll', ['dragover']);
    await expect(dropping(f)).toHaveText('Drop into ~/dev/web');
    await drag(f, '.lem-agent-scroll', ['drop']);
    await expect(file(f, 'one.txt')).not.toContainText('Sending');
    await expect(file(f, 'one.txt').getByRole('button', { name: 'Send again' })).toBeHidden();
  });

  test('works elsewhere by the time of the drop: the file does not go where the page did not say', async ({ page }) => {
    // Without a key the drop is the terminal's, whose folder a spec can move.
    await agent.session();
    await agent.say(says('a1', 'Ready.'), state('idle'));
    const f = await inView(page, await terminal(page));
    const moveTo = async (to: string) => expect((await fetch(`${HOST_API}/folder?to=${encodeURIComponent(to)}`)).status).toBe(204);
    await carries(f, 'one.txt');
    try {
      await drag(f, '.lem-agent-scroll', ['dragover']);
      await expect(dropping(f)).toHaveText('Drop into ~/dev/api');
      await moveTo('/home/rt/dev/web');
      await drag(f, '.lem-agent-scroll', ['drop']);
      await expect(file(f, 'one.txt')).toContainText("The terminal's folder changed: drop again");
    } finally {
      await moveTo('/home/rt/dev/api');
    }
  });
});

test('a guest’s drop on the conversation shows nothing and does nothing, and never opens the file', async ({ page }) => {
  // The engine names attach to the owner's page alone.
  await agent.can('send', 'queue', 'interrupt');
  await agent.session();
  await agent.say(says('a1', 'Ready.'), state('idle'));
  await openAsViewer(page, { typist: true });
  const f = await inView(page, await resourceFrame(page, RES.termA));
  const t0 = Date.now();
  const href = await f.evaluate(() => location.href);
  // Cancelled all the same: the browser's own would open the file in place of the page.
  expect(await drag(f, '.lem-agent-scroll', ['dragover'])).toEqual([true]);
  // Read at once: the drop state would go by itself a moment after the drag.
  expect(await f.evaluate(() => (document.querySelector('.lem-agent-drop') as HTMLElement).hidden)).toBe(true);
  expect(await drag(f, '.lem-box-field', ['dragover', 'drop'])).toEqual([true, true]);
  await page.waitForTimeout(500);
  await expect(dropping(f)).toBeHidden();
  await expect(shelf(f)).toBeHidden();
  expect(await filesSince(t0)).toEqual([]);
  expect(await agent.actions(t0)).toEqual([]);
  expect(await f.evaluate(() => location.href)).toBe(href);
});

test('text dropped in the field is written there; anywhere else on the conversation it goes nowhere', async ({ page }) => {
  await agent.session();
  await agent.say(says('a1', 'Ready.'), state('idle'));
  const f = await inView(page, await terminal(page));
  const t0 = Date.now();
  const cancelled = await f.evaluate(() => {
    const go = (sel: string) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'https://example.com/');
      dt.setData('text/uri-list', 'https://example.com/');
      return ['dragover', 'drop'].map((k) => {
        const e = new DragEvent(k, { dataTransfer: dt, bubbles: true, cancelable: true });
        document.querySelector(sel)!.dispatchEvent(e);
        return e.defaultPrevented;
      });
    };
    return { field: go('.lem-box-field'), talk: go('.lem-agent-scroll') };
  });
  // The field's is the browser's own, which writes the text; elsewhere neither a drop nor a page opened.
  expect(cancelled).toEqual({ field: [false, false], talk: [true, true] });
  await expect(dropping(f)).toBeHidden();
  expect(await filesSince(t0)).toEqual([]);
});
