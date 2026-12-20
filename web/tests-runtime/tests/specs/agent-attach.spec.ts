// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Files in the Agent view's message box: chosen with +, or a picture pasted; each goes to the
// machine first, and the message names the paths it arrived at.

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
  await came('look at this\n\nI attached these files:\n- /home/u/.lem/pasted/paste-4.png');
  await expect(row).toHaveCount(0);
});
