// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A coding agent's session in termA, said by a spec and passed on by the fake host
// (fakehost/agent.go) on the terminal's "agent" stream, as the engine would.

import type { Frame, Locator, Page } from '@playwright/test';
import { expect } from './fixtures.ts';
import { D, HOST_API, RES, hostLog, open, paneHead, resourceFrame, signIn, paneItem, menusSettled } from './rt.ts';

export type Event = Record<string, unknown> & { kind: string };

/** terminal: another than termA, once it is made. */
export async function host(what: string, body?: string, more = '', terminal: string = RES.termA.id): Promise<void> {
  const r = await fetch(`${HOST_API}/agent?terminal=${terminal}&do=${what}${more}`, { method: 'POST', ...(body === undefined ? {} : { body }) });
  expect(r.status, await r.text()).toBe(204);
}

export const SESSION = { agent: 'claude-code', version: '2.1.353', id: 'f3ffd625-0000-4000-8000-000000000000', cwd: '/home/rt/dev/api' };

export const agent = {
  /** Offer the stream to terminals opened from now on. Pair with off() in afterEach. */
  on: () => host('on'),
  /** Terminals opened from now on carry no files, as the engine answers a guest who may type. */
  guest: () => host('guest'),
  off: async () => {
    await host('focus', '');
    await host('session', 'null');
    await host('chunk', undefined, '&n=16384');
    await host('can', '[]');
    await host('outcome', '{"ok":true}');
    await host('off');
  },
  /** A session begins, in a new epoch with nothing said yet; null: none runs now. */
  session: (s: object | null = SESSION) => host('session', JSON.stringify(s)),
  /** Events without their seq. */
  say: (...events: Event[]) => host('say', events.map((e) => JSON.stringify(e)).join('\n')),
  /** The actions offered, from the next session() or stream. */
  can: (...names: string[]) => host('can', JSON.stringify(names)),
  /** Every n bytes a frame of its own: 1 cuts inside characters. */
  chunk: (n: number) => host('chunk', undefined, `&n=${n}`),
  /** What every action is answered with, less `kind` and `re`; null: nothing. */
  outcome: (o: object | null) => host('outcome', JSON.stringify(o)),
  /** Resets the open streams; forget: what is held gets a new epoch. */
  break: (code: string, { forget = false } = {}) => host('break', undefined, `&code=${code}${forget ? '&forget=1' : ''}`),
  /** The streams end, as with their terminal. */
  end: () => host('end'),
  /** Streams opened since t0, with the `from` each asked for. */
  opens: async (t0: number) => (await hostLog('agent')).filter((l) => l.at >= t0 && l['open'] === true),
  /** Actions received since t0. */
  actions: async (t0: number) => (await hostLog('agent')).filter((l) => l.at >= t0 && l['action'] !== undefined).map((l) => l['action'] as Record<string, unknown>),
};

export const at = 1797590520000;
export const user = (id: string, text: string): Event => ({ kind: 'message', id, at, role: 'user', text, done: true, source: 'terminal' });
/** Sent from a Lem page. */
export const sent = (id: string, text: string): Event => ({ ...user(id, text), source: 'lem' });
export const says = (id: string, text: string, done = true): Event => ({ kind: 'message', id, at, role: 'assistant', text, done });
export const delta = (id: string, text: string): Event => ({ kind: 'delta', id, text });
export const tool = (id: string, name: string, input: unknown, more: object = {}): Event => ({ kind: 'tool', id, at, name, input, state: 'running', ...more });
export const result = (id: string, text = '', more: object = {}): Event => ({ kind: 'result', id, state: 'done', text, ...more });
/** A change that worked, as the lines of its patch. */
export const edited = (id: string, path: string, lines: string[]): Event[] => [
  tool(id, 'Edit', { file_path: `${SESSION.cwd}/${path}`, old_string: 'a', new_string: 'b' }),
  result(id, 'ok', { patch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines }] }),
];
export const state = (status: string, more: object = {}): Event => ({ kind: 'state', status, ...more });

/** A short session with one of each thing. */
export const STORY: Event[] = [
  user('u1', 'Fix the flaky login test'),
  says('a1', "The test races the session write. I'll wait for it before the redirect is read."),
  tool('t1', 'Read', { file_path: `${SESSION.cwd}/auth/session.ts` }),
  result('t1', 'export …'),
  tool('t2', 'Read', { file_path: `${SESSION.cwd}/auth/login.test.ts` }),
  result('t2', 'test …'),
  tool('t3', 'Grep', { pattern: 'writeSession' }),
  result('t3', 'auth/session.ts:12'),
  tool('t4', 'Edit', { file_path: `${SESSION.cwd}/auth/session.ts`, old_string: 'writeSession(s);', new_string: 'await writeSession(s);' }),
  result('t4', 'ok', { patch: [{ oldStart: 10, oldLines: 3, newStart: 10, newLines: 4, lines: [' const s = newSession(user);', '-writeSession(s);', '+await writeSession(s);', '+log.debug("session written");', ' return redirect("/");'] }] }),
  tool('t5', 'Bash', { command: 'npm test -- login', description: 'the login tests' }),
  result('t5', '12 passed'),
  tool('s1', 'Agent', { description: 'look for other races' }),
  tool('t6', 'Grep', { pattern: 'writeSession\\(' }, { agent: 's1' }),
  result('t6', 'none'),
  { ...says('a2', 'Nothing else writes it.'), agent: 's1' },
  result('s1', 'No other races.'),
  says('a3', 'The login test passes. Nothing else has the same race.'),
  state('idle', { model: 'claude-opus-5-5' }),
];

/** A herdr in termA with a session in each pane, by key; the first has the focus. None is told of on the
 *  sessions stream until hostEveryPane does. */
export const herdr = {
  begin: async (sessions: readonly { key: string; id: string; cwd?: string; story: Event[] }[]) => {
    for (const { key, id, cwd = SESSION.cwd, story } of sessions) {
      await host('can', JSON.stringify(['send', 'queue', 'interrupt']), '', key);
      await host('session', JSON.stringify({ ...SESSION, id, key, cwd }), '', key);
      await host('say', story.map((e) => JSON.stringify(e)).join('\n'), '', key);
    }
    if (sessions[0] !== undefined) await herdr.focus(sessions[0].key);
  },
  /** Someone at the machine goes to that session's pane. */
  focus: (key: string) => host('focus', key),
  say: (key: string, ...events: Event[]) => host('say', events.map((e) => JSON.stringify(e)).join('\n'), '', key),
  /** Whether readings of it opened from now on wait to begin. */
  hold: (key: string, on: boolean) => host('hold', JSON.stringify(on), '', key),
  /** What its actions are answered with; null: nothing. */
  outcome: (key: string, o: object | null) => host('outcome', JSON.stringify(o), '', key),
  /** Its agent ends, and the machine forgets the key. */
  end: (key: string) => host('session', 'null', '', key),
};

export const view = (f: Frame) => f.locator('.lem-agent');
/** What was said and done, without the line that ends a turn. */
export const units = (f: Frame) => f.locator('.lem-agent-scroll > .lem-agent-list > .lem-agent-units > .lem-agent-unit:not(.lem-agent-end)');
/** What the agent does now, at the foot of the conversation. */
export const live = (f: Frame) => f.locator('.lem-agent-live');
// The bar over the frame has the state and the control for the views: the pane's, or the own tab's.
const bar = (f: Frame): Locator =>
  new URL(f.page().url()).origin === D ? paneHead(f.page(), RES.termA) : f.page().getByTestId('tab-bar');
export const agentBar = (f: Frame): Locator => bar(f).getByRole('group', { name: 'View' });
export const agentState = (f: Frame): Locator => bar(f).getByTestId('agent-state');
export const layoutButton = (f: Frame, name: 'Agent' | 'Terminal') => agentBar(f).getByRole('button', { name, exact: true });

/** Before the page opens: from scroll() to let(), a frame of its own does not come, and it is not told
 *  that it was scrolled. A browser tells it a frame late, and events may come in between. */
export async function frameHeld(page: Page) {
  type Held = Window & { rtFrame?: { hold(): void; let(): void } };
  await page.addInitScript(() => {
    const w = window as Held;
    const frame = w.requestAnimationFrame.bind(w);
    let held: FrameRequestCallback[] | null = null;
    w.requestAnimationFrame = (fn) => (held === null ? frame(fn) : held.push(fn));
    w.addEventListener('scroll', (e) => { if (held !== null) e.stopImmediatePropagation(); }, true);
    w.rtFrame = {
      hold: () => { held = []; },
      let: () => {
        const all = held ?? [];
        held = null;
        document.querySelector('.lem-agent-scroll')!.dispatchEvent(new Event('scroll'));
        for (const fn of all) frame(fn);
      },
    };
  });
  return {
    scroll: (f: Frame, to: number) => f.evaluate((y) => {
      (window as Held).rtFrame!.hold();
      document.querySelector('.lem-agent-scroll')!.scrollTop = y;
    }, to),
    let: (f: Frame) => f.evaluate(() => (window as Held).rtFrame!.let()),
  };
}

/** All that a page or frame keeps past itself, by name, less what the tab keeps of the conversation
 *  where that is only the words in the message box and that `seen` was the last item seen: a draft
 *  not sent yet is the user's own, a file they named in it included. */
export const storedPastDraft = (f: Frame, seen: string) =>
  f.evaluate((last) => {
    const words = document.querySelector<HTMLTextAreaElement>('.lem-box-field')?.value;
    const own = ([k, v]: [string, string]) => {
      if (!k.startsWith('lem.term.agent.kept.v1 ')) return false;
      const { at, draft, seen, ...more } = JSON.parse(v) as Record<string, unknown>;
      return typeof at === 'number' && draft === words && seen === last && Object.keys(more).length === 0;
    };
    const tab = Object.entries(sessionStorage).filter((e) => !own(e));
    return [...Object.entries(localStorage), ...tab, ['history', JSON.stringify(history.state)], ['address', location.href]] as [string, string][];
  }, seen);

/** Both views: in a pane its menu offers them. */
export async function showBoth(f: Frame): Promise<void> {
  await paneItem(f.page(), RES.termA, 'Show both');
  await menusSettled(f.page());
}

/** termA open with its shell up; the keys are wherever the dashboard put them. */
export async function terminal(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  return f;
}
