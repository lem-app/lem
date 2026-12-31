// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Files in the Agent view's message box: chosen with +, pasted, or dropped; each goes to the
// machine first, and the message names the paths it arrived at. The session's plugin writes them
// after the words as a terminal types a file dropped on it (register.test.mjs pins the same texts);
// the view reads them back off the end to show them as files.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { watchCsp } from '../lib/rt.ts';
import { ALL, mountBox } from '../lib/agent-box.ts';

const OK = { ok: true };
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
// The smallest PNG there is: one pixel.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function choose(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  const chooser = page.waitForEvent('filechooser');
  await button(page, 'Attach').click();
  await (await chooser).setFiles(files);
}

test('+ only where the session takes files and the page may send them', async ({ page }) => {
  const b = await mountBox(page, { files: true, can: ALL });
  await expect(button(page, 'Attach')).toBeHidden();
  await b.update({ can: [...ALL, 'attach'] });
  await expect(button(page, 'Attach')).toBeVisible();
  const without = await mountBox(page, { files: false, can: [...ALL, 'attach'] });
  await expect(button(page, 'Attach')).toBeHidden();
  void without;
});

const paste = (b: Awaited<ReturnType<typeof mountBox>>, text = '') =>
  b.field.evaluate(
    (f, [bytes, text]) => {
      const d = new DataTransfer();
      d.items.add(new File([new Uint8Array(bytes as number[])], 'image.png', { type: 'image/png' }));
      if (text !== '') d.setData('text/plain', text as string);
      f.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
    },
    [[...PNG], text] as const,
  );

test('a picture pasted goes to the machine, and text pasted with one is text', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'a paste made by a script carries no file in Firefox');
  const b = await mountBox(page, { files: true, can: [...ALL, 'attach'] });
  await b.field.click();
  await paste(b, 'words');
  expect(await b.uploads()).toEqual([]);
  await paste(b);
  await expect.poll(() => b.uploads()).toEqual([['image.png', 'paste', 'image/png']]);
  await expect(page.getByRole('listitem').filter({ hasText: 'image.png' }).locator('canvas')).toBeVisible();
});

const pasteFiles = (where: string, files: { name: string; type: string }[], text = '') =>
  (page: Page) =>
    page.evaluate(
      ([where, files, text]) => {
        const d = new DataTransfer();
        for (const f of files as { name: string; type: string }[]) d.items.add(new File(['x'], f.name, { type: f.type }));
        if (text !== '') d.setData('text/plain', text as string);
        const e = new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true });
        document.querySelector(where as string)!.dispatchEvent(e);
        return e.defaultPrevented;
      },
      [where, files, text] as const,
    );

test('files copied and pasted go to the machine, with the names they carry as text, anywhere in the box', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'a paste made by a script carries no file in Firefox');
  const b = await mountBox(page, { files: true, can: [...ALL, 'attach'] });
  await b.field.click();
  expect(await pasteFiles('.lem-box-field', [{ name: 'notes.txt', type: 'text/plain' }, { name: 'shot.png', type: 'image/png' }], 'notes.txt\nshot.png')(page)).toBe(true);
  await expect.poll(() => b.uploads()).toEqual([['notes.txt', 'here', 'text/plain']]);
  await b.arrive(0, '/home/u/api/notes.txt');
  await expect.poll(() => b.uploads()).toHaveLength(2);
  // On one of the box's buttons, which has the keys after a press.
  expect(await pasteFiles('.lem-box-add', [{ name: 'b.pdf', type: 'application/pdf' }])(page)).toBe(true);
  await b.arrive(1, '/home/u/.lem/pasted/paste-20261220-190244.png');
  await expect.poll(() => b.uploads()).toHaveLength(3);
  await expect(b.field).toHaveValue('');
  expect(await b.acts()).toEqual([]);
});

test('a guest’s paste of files does nothing, and text pasted stays text', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'a paste made by a script carries no file in Firefox');
  // A guest's page: the session takes files, but the page may not send any.
  const b = await mountBox(page, { files: false, can: [...ALL, 'attach'] });
  await b.field.click();
  expect(await pasteFiles('.lem-box-field', [{ name: 'notes.txt', type: 'text/plain' }])(page)).toBe(false);
  expect(await pasteFiles('.lem-box-field', [{ name: 'image.png', type: 'image/png' }])(page)).toBe(false);
  await expect(page.getByRole('list', { name: 'Files' })).toBeHidden();
  // The owner's: words alone stay words, for the browser to write.
  await mountBox(page, { files: true, can: [...ALL, 'attach'] });
  expect(await pasteFiles('.lem-box-field', [], 'just words')(page)).toBe(false);
});

// The texts register.test.mjs pins as the plugin's: each read back as the words and the paths.
const WRITTEN: [string, string, string[]][] = [
  ['what is this? /h/.lem/pasted/paste-20261220-190244.png', 'what is this?', ['/h/.lem/pasted/paste-20261220-190244.png']],
  ['compare /h/.lem/pasted/paste-1.png /w/a.txt', 'compare', ['/h/.lem/pasted/paste-1.png', '/w/a.txt']],
  ["and '/w/my shot.png' '/w/it'\\''s'\\!'.txt' '/w/a'\\\\'b'", 'and', ['/w/my shot.png', "/w/it's!.txt", '/w/a\\b']],
  ["'/w/a.txt' /w/b.txt", '', ['/w/a.txt', '/w/b.txt']],
  ["'/w/my shot.png'", '', ['/w/my shot.png']],
  ['look /w/a.txt', 'look', ['/w/a.txt']],
];

test('the paths the plugin wrote are read back off the end; only Lem’s pasted pictures without knowing them', async ({ page }) => {
  await mountBox(page);
  const got = await page.evaluate(async (written) => {
    const m = (await import('/__bitbang__/agent-box.js' as string)) as {
      endPaths(t: string, keep?: (p: string) => boolean, max?: number): { words: string; paths: string[] };
      isSent(w: string, p: string[], c: string): boolean;
      shownMessage(t: string, sent: { name: string; path: string }[] | null): { words: string; files: { name: string; path: string }[] };
    };
    const shown = (t: string, sent: { name: string; path: string }[] | null = null) => {
      const r = m.shownMessage(t, sent);
      return [r.words, r.files.map((f) => [f.name, f.path])];
    };
    return {
      back: written.map(([t, , p]) => m.endPaths(t, () => true, p.length)),
      sent: written.map(([t, w, p]) => m.isSent(w, p, t)),
      // Another's paths, or the same words with another file, are not this page's message.
      notSent: [m.isSent('compare', ['/h/.lem/pasted/paste-1.png'], 'compare /h/.lem/pasted/paste-1.png /w/a.txt'),
        m.isSent('compare', ['/w/b.txt'], 'compare /w/a.txt'), m.isSent('look', ['/w/a.txt'], 'look /w/a.txt please')],
      known: shown('and /home/u/api/notes.txt', [{ name: 'notes.txt', path: '/home/u/api/notes.txt' }]),
      reloaded: [
        shown('what is this? /home/u/.lem/pasted/paste-20261220-190244.png'),
        shown("compare '/home/my u/.lem/pasted/paste-20261220-190244-2.jpg' /home/u/.lem/pasted/paste-20261220-190245.png"),
        shown('/home/u/.lem/pasted/paste-20261220-190244.png'),
        // Any other path stays text: in the middle, a file of the terminal's folder, a name Lem does not give.
        shown('is /home/u/.lem/pasted/paste-20261220-190244.png wrong?'),
        shown('and /home/u/api/notes.txt'),
        shown('see /home/u/.lem/pasted/shot.png'),
        shown('run it/home/u/.lem/pasted/paste-20261220-190244.png'),
        shown('/home/u/.lem/pasted/paste-20261220-190244.png /home/u/api/notes.txt'),
      ],
    };
  }, WRITTEN);
  expect(got.back).toEqual(WRITTEN.map(([, words, paths]) => ({ words, paths })));
  expect(got.sent).toEqual(WRITTEN.map(() => true));
  expect(got.notSent).toEqual([false, false, false]);
  expect(got.known).toEqual(['and', [['notes.txt', '/home/u/api/notes.txt']]]);
  expect(got.reloaded).toEqual([
    ['what is this?', [['paste-20261220-190244.png', '/home/u/.lem/pasted/paste-20261220-190244.png']]],
    ['compare', [['paste-20261220-190244-2.jpg', '/home/my u/.lem/pasted/paste-20261220-190244-2.jpg'], ['paste-20261220-190245.png', '/home/u/.lem/pasted/paste-20261220-190245.png']]],
    ['', [['paste-20261220-190244.png', '/home/u/.lem/pasted/paste-20261220-190244.png']]],
    ['is /home/u/.lem/pasted/paste-20261220-190244.png wrong?', []],
    ['and /home/u/api/notes.txt', []],
    ['see /home/u/.lem/pasted/shot.png', []],
    ['run it/home/u/.lem/pasted/paste-20261220-190244.png', []],
    ['/home/u/.lem/pasted/paste-20261220-190244.png /home/u/api/notes.txt', []],
  ]);
});

test('a file and a picture chosen go to the machine, and the message names their paths', async ({ page, context }) => {
  const violations = await watchCsp(context);
  const b = await mountBox(page, { files: true, can: [...ALL, 'attach'] });
  await b.field.click();
  await page.keyboard.type('what is wrong here?');
  await choose(page, [
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') },
    { name: 'image.png', mimeType: 'image/png', buffer: PNG },
  ]);
  // One at a time.
  await expect.poll(() => b.uploads()).toEqual([['notes.txt', 'here', 'text/plain']]);
  await expect(b.field).toHaveValue('what is wrong here?');
  const picture = page.getByRole('listitem').filter({ hasText: 'image.png' });
  await expect(picture.locator('canvas')).toBeVisible();
  await expect(picture).toContainText('Sending 0%');
  await expect(page.getByRole('listitem').filter({ hasText: 'notes.txt' })).toContainText('Sending 50%');
  // Not before every file has arrived.
  await page.keyboard.press('Enter');
  expect(await b.acts()).toEqual([]);
  await b.arrive(0, '/home/u/api/notes.txt');
  await expect.poll(() => b.uploads()).toEqual([
    ['notes.txt', 'here', 'text/plain'],
    ['image.png', 'paste', 'image/png'],
  ]);
  await b.arrive(1, '/home/u/.lem/pasted/paste-1.png');
  await expect(page.getByRole('listitem').filter({ hasText: 'image.png' })).not.toContainText('Sending');
  await b.field.click();
  await page.keyboard.press('Enter');
  expect(await b.acts()).toEqual([{ do: 'queue', text: 'what is wrong here?', files: ['/home/u/api/notes.txt', '/home/u/.lem/pasted/paste-1.png'] }]);
  await expect(page.getByRole('list', { name: 'Files' })).toBeHidden();
  await b.answer(OK);
  // Firefox asks for the test page's own icon by itself, which the page's policy refuses.
  expect(violations.filter((v) => !String((v as { blocked?: unknown }).blocked).endsWith('/favicon.ico'))).toEqual([]);
});

test('a file that did not arrive keeps the draft, and is sent again or removed', async ({ page }) => {
  const b = await mountBox(page, { files: true, can: [...ALL, 'attach'] });
  await b.field.click();
  await page.keyboard.type('keep me');
  await choose(page, [{ name: 'shot.png', mimeType: 'image/png', buffer: PNG }]);
  await expect.poll(() => b.uploads()).toHaveLength(1);
  await b.arrive(0, { code: 'disconnected' });
  const item = page.getByRole('listitem').filter({ hasText: 'shot.png' });
  await expect(item).toContainText('shot.png could not be sent (disconnected)');
  await expect(b.field).toHaveValue('keep me');
  await b.field.click();
  await page.keyboard.press('Enter');
  expect(await b.acts()).toEqual([]);
  await expect(b.field).toHaveValue('keep me');
  await item.getByRole('button', { name: 'Send again' }).click();
  await expect.poll(() => b.uploads()).toHaveLength(2);
  await b.arrive(1, '/home/u/.lem/pasted/paste-2.png');
  await expect(item.getByRole('button', { name: 'Send again' })).toBeHidden();
  await item.getByRole('button', { name: 'Remove shot.png' }).click();
  await expect(item).toHaveCount(0);
  await b.field.click();
  await page.keyboard.press('Enter');
  expect(await b.acts()).toEqual([{ do: 'queue', text: 'keep me' }]);
});

for (const [end, r, sends] of [
  ['stopped', { code: 'cancelled' }, 2],
  ['arrived', '/home/u/.lem/pasted/paste-1.png', 1],
] as const)
  test(`a file on its way as the user goes to another session stays out of its box, and is there as they come back: ${end} meanwhile`, async ({ page }) => {
    const b = await mountBox(page, { files: true, can: [...ALL, 'attach'] });
    await b.field.fill('for this one alone');
    await choose(page, [{ name: 'shot.png', mimeType: 'image/png', buffer: PNG }]);
    await expect.poll(() => b.uploads()).toHaveLength(1);
    expect(await b.leave()).toBe('for this one alone');
    await b.arrive(0, r);
    await expect(b.field).toHaveValue('');
    await expect(page.locator('.lem-box-file')).toHaveCount(0);
    await b.comeBack();
    await expect.poll(() => b.uploads()).toHaveLength(sends);
    if (sends === 2) await b.arrive(1, '/home/u/.lem/pasted/paste-1.png');
    await expect(page.getByRole('listitem').filter({ hasText: 'shot.png' })).not.toContainText('Sending');
    await b.field.press('Enter');
    expect(await b.acts()).toEqual([{ do: 'queue', text: '', files: ['/home/u/.lem/pasted/paste-1.png'] }]);
  });

test('files alone are a message, and come back with it when the session refuses it', async ({ page }) => {
  const b = await mountBox(page, { files: true, can: [...ALL, 'attach'] });
  await choose(page, [{ name: 'shot.png', mimeType: 'image/png', buffer: PNG }]);
  await expect.poll(() => b.uploads()).toHaveLength(1);
  await b.arrive(0, '/home/u/.lem/pasted/paste-3.png');
  await expect(button(page, 'Queue').or(button(page, 'Send'))).toHaveAttribute('aria-disabled', 'false');
  await button(page, 'Send').click();
  expect(await b.acts()).toEqual([{ do: 'queue', text: '', files: ['/home/u/.lem/pasted/paste-3.png'] }]);
  await expect(page.getByRole('list', { name: 'Files' })).toBeHidden();
  await b.answer({ ok: false, code: 'invalid' });
  await expect(page.getByRole('listitem').filter({ hasText: 'shot.png' })).toBeVisible();
  await button(page, 'Send').click();
  expect((await b.acts())[1]).toEqual({ do: 'queue', text: '', files: ['/home/u/.lem/pasted/paste-3.png'] });
});

test('on a phone, + is in thumb’s reach and the bar stays one row', async ({ browser }) => {
  const c = await browser.newContext({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
  try {
    const page = await c.newPage();
    await mountBox(page, { files: true, can: [...ALL, 'attach'] });
    const add = await button(page, 'Attach').boundingBox();
    const send = await button(page, 'Send').boundingBox();
    expect(add!.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(add!.y - send!.y)).toBeLessThan(2);
  } finally {
    await c.close();
  }
});

test('one whose answer was lost clears once it is in the conversation, with the lines its files added', async ({ page }) => {
  const b = await mountBox(page, { files: true, can: [...ALL, 'attach'] });
  await b.field.click();
  await page.keyboard.type('look at this');
  await choose(page, [{ name: 'shot.png', mimeType: 'image/png', buffer: PNG }]);
  await expect.poll(() => b.uploads()).toHaveLength(1);
  await b.arrive(0, '/home/u/.lem/pasted/paste-4.png');
  await expect(page.getByRole('listitem').filter({ hasText: 'shot.png' })).not.toContainText('Sending');
  await b.field.click();
  await page.keyboard.press('Enter');
  await b.answer('break');
  const row = page.locator('.lem-box-row').filter({ hasText: 'May not have been sent' });
  await expect(row).toBeVisible();
  // Another message is not it.
  const came = (text: string) => page.evaluate((t) => (window as unknown as { box: { came(t: string): void } }).box.came(t), text);
  await came('look at this, too');
  await expect(row).toBeVisible();
  await came('look at this /home/u/.lem/pasted/paste-4.png');
  await expect(row).toHaveCount(0);
});
