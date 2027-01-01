// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The message box alone on a page of a terminal's origin, under the terminal page's own policy.
// Around it stands what must never hear of it: listeners as the terminal's and an approval's
// would be, on the document and on a form the box is in.

import type { Page } from '@playwright/test';
import { RES, originOf } from './rt.ts';

export interface Action {
  do: string;
  text?: string;
  name?: string;
  args?: string;
  model?: string;
  mode?: string;
  files?: string[];
}
interface Left {
  draft: string;
  files: unknown[];
  unsure: unknown[];
}
interface Box {
  element: HTMLElement;
  update(next: object): void;
  focus(): void;
  leave(): Left;
  enter(left: Left): void;
  destroy(): void;
}
interface BoxWindow {
  box: Box;
  left: Left;
  acts: Action[];
  answers: ((o: unknown) => void)[];
  auto: unknown;
  outside: string[];
  uploads: { name: string; into: string; type: string; done: (r: string | { code: string }) => void }[];
}

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-src 'none'; worker-src 'none'";

export const COMMANDS = [
  { name: 'clear', description: 'Clear the conversation' },
  { name: 'compact', description: 'Shorten the conversation' },
  { name: 'context', description: 'Show what fills the context' },
  { name: 'review', description: 'Review the changes' },
];
export const SESSION = { agent: 'claude-code', version: '2.1.353', id: 's1', cwd: '/home/u/api' };
export const ALL = ['send', 'queue', 'interrupt', 'set', 'command'];
export const CHOICES = {
  models: [{ name: 'opus', label: 'Opus' }, { name: 'sonnet', label: 'Sonnet' }, { name: 'haiku', label: 'Haiku' }],
  modes: [{ name: 'default', label: 'Ask before edits' }, { name: 'acceptEdits', label: 'Accept edits' }, { name: 'plan', label: 'Plan' }],
};
export const IDLE = { status: 'idle', model: 'claude-opus-5-5', mode: 'default', context: { used: 76000, max: 200000 }, queue: [] };
export const BUSY = { ...IDLE, status: 'busy' };

/** `auto`: what each action is answered with at once; without it answer() does. */
export async function mountBox(
  page: Page,
  { auto, look = ['#e6e6e6', '#161616'], files = false, ...state }: { auto?: object; look?: string[]; files?: boolean; [k: string]: unknown } = {},
) {
  const origin = await originOf(RES.termA);
  await page.route(`${origin}/box`, (r) =>
    r.fulfill({
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': CSP },
      body: `<!doctype html><meta name="viewport" content="width=device-width"><style>html,body{margin:0;height:100%;overflow:hidden}
        body{display:flex;flex-direction:column}#talk{flex:1;min-height:0;overflow:auto;font:15px/24px system-ui;padding:0 16px}</style>
        <div id="talk"></div><form id="approval"></form>`,
    }),
  );
  await page.goto(`${origin}/box`);
  await page.evaluate(
    async ({ auto, look, next, files }) => {
      const w = window as unknown as BoxWindow;
      Object.assign(w, { acts: [], answers: [], outside: [], auto, uploads: [] });
      const [fg, bg] = look as [string, string];
      document.documentElement.style.cssText = `--lem-agent-fg:${fg};--lem-agent-bg:${bg};background:${bg};color:${fg}`;
      for (let i = 1; i <= 40; i++) document.getElementById('talk')!.append(Object.assign(document.createElement('p'), { textContent: `Line ${i} of the answer.` }));
      for (const t of ['keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'paste', 'copy', 'cut', 'compositionend', 'submit']) {
        document.addEventListener(t, (e) => {
          if (t === 'submit') e.preventDefault();
          w.outside.push(t);
        });
      }
      const { createBox } = (await import('/__bitbang__/agent-box.js' as string)) as { createBox(o: object): Box };
      w.box = createBox({
        act: (a: Action) => {
          w.acts.push(a);
          return w.auto !== undefined ? Promise.resolve(w.auto) : new Promise((r) => w.answers.push(r));
        },
        files: files
          ? {
              can: () => true,
              to: () => ({ session: null }),
              send: (file: File, into: string, to: object, progress: (p: number) => void) =>
                new Promise((resolve, reject) => {
                  progress(0.5);
                  w.uploads.push({ name: file.name, into, type: file.type, done: (r) => (typeof r === 'string' ? resolve(r) : reject(r)) });
                }),
              why: (code: string, name: string) => `${name} could not be sent (${code})`,
            }
          : null,
      });
      document.getElementById('approval')!.append(w.box.element);
      w.box.update(next);
    },
    { auto, look, files, next: { can: ALL, state: IDLE, commands: COMMANDS, choices: CHOICES, session: SESSION, ...state } },
  );
  return {
    field: page.locator('.lem-box-field'),
    list: page.getByRole('listbox', { name: 'Commands' }),
    update: (next: object) => page.evaluate((n) => (window as unknown as BoxWindow).box.update(n), next),
    /** Answers the oldest action still waiting; 'break' rejects as a lost connection would. */
    answer: (o: object | 'break') =>
      page.evaluate((o) => {
        const a = (window as unknown as BoxWindow).answers.shift();
        if (a === undefined) throw new Error('no action waits');
        a(o === 'break' ? Promise.reject(new Error('lost')) : o);
      }, o),
    acts: () => page.evaluate(() => (window as unknown as BoxWindow).acts),
    /** The files given to the machine so far, in order: [name, into, type]. */
    uploads: () => page.evaluate(() => (window as unknown as BoxWindow).uploads.map((u) => [u.name, u.into, u.type])),
    /** Ends upload i: a path where it arrived, or a code why it did not. */
    arrive: (i: number, r: string | { code: string }) => page.evaluate(([i, r]) => (window as unknown as BoxWindow).uploads[i as number]!.done(r as string), [i, r] as const),
    /** The user goes to another session, and later back to this one; what was written comes back. */
    leave: () =>
      page.evaluate(() => {
        const w = window as unknown as BoxWindow;
        w.left = w.box.leave();
        return w.left.draft;
      }),
    comeBack: () =>
      page.evaluate(() => {
        const w = window as unknown as BoxWindow;
        w.box.enter(w.left);
      }),
    outside: () => page.evaluate(() => (window as unknown as BoxWindow).outside),
  };
}
