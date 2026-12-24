// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Coming back to a conversation: at the first thing not seen yet, under a "New" line, with what
// was being written still in the box. Both are the tab's own, and one conversation's.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, closeConnections, cpSaw, needle, originOf, resourceFrame } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';
import { SESSION, agent, delta, frameHeld, layoutButton, result, says, sent, state, terminal, tool, units, user, view, type Event } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
});
test.afterEach(() => agent.off());

const OTHER = { ...SESSION, id: '0b5c1d7e-0000-4000-8000-000000000000' };
const key = (id = SESSION.id) => `lem.term.agent.kept.v1 ${RES.termA.id} ${id}`;
const field = (f: Frame) => f.locator('.lem-box-field');
const line = (f: Frame) => f.getByRole('separator', { name: 'New' });
const many = (from: number, to: number): Event[] => Array.from({ length: to - from }, (_, i) => says(`m${from + i}`, `message ${from + i}\n\nand some more`));
const kept = (f: Frame, id?: string) => f.evaluate((k) => JSON.parse(sessionStorage.getItem(k) ?? 'null') as { draft: string; seen: string } | null, key(id));

async function inView(page: Page, f: Frame): Promise<Frame> {
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(field(f)).toBeVisible();
  // The box is there a frame before the conversation: until that is drawn, nothing of it was seen.
  await expect(units(f).first()).toBeAttached();
  return f;
}

async function opened(page: Page, ...events: Event[]): Promise<Frame> {
  await agent.session();
  await agent.say(...events);
  return inView(page, await terminal(page));
}

/** The page gone from its tab while `meanwhile` happens, and there again. Through a page with the
 *  dashboard's own COOP: from about:blank WebKit now and then has the answer and never shows it. */
async function back(page: Page, meanwhile = async () => {}): Promise<Frame> {
  const from = page.url();
  await page.goto(`${D}/gone.txt`);
  await meanwhile();
  await page.goto(from);
  const f = await resourceFrame(page, RES.termA);
  await expect(view(f)).toBeVisible();
  await expect(units(f).first()).toBeAttached();
  return f;
}

/** A message from this page, and its copy from the session. */
async function send(page: Page, f: Frame, id: string, text: string): Promise<void> {
  await activateFrame(page, f);
  await field(f).fill(text);
  await field(f).press('Enter');
  await expect(field(f)).toHaveValue('');
  await agent.say(sent(id, text));
}

/** The unit right under the line. */
const under = (f: Frame) => line(f).evaluate((e) => e.nextElementSibling?.textContent ?? '');

// The box takes its room, as tall as the draft makes it, and the line is in what is left.
for (const [name, draft] of [['with nothing written', ''], ['with a draft of a few lines', 'a\nb\nc\nd']] as const) {
  test(`a page that comes back ${name} opens at the first thing not seen, under a line, and at the end once all was`, async ({ page }) => {
    const f = await opened(page, user('u', 'Count'), ...many(0, 30));
    await expect(units(f).last()).toBeInViewport();
    await expect(line(f)).toHaveCount(0);
    await field(f).fill(draft);

    const g = await back(page, () => agent.say(...many(30, 60), state('idle')));
    await expect(line(g)).toBeInViewport();
    expect(await under(g)).toContain('message 30');
    const at = () => line(g).evaluate((e) => e.getBoundingClientRect().top - document.querySelector('.lem-agent-scroll')!.getBoundingClientRect().top);
    await expect.poll(async () => Math.abs((await at()) - 12), 'the line is at the top').toBeLessThan(3);
    await expect(units(g).filter({ hasText: 'message 59' })).not.toBeInViewport();

    // Drawn again after it was scrolled far away, it is where it was, and there once.
    await activateFrame(page, g);
    await g.locator('.lem-agent-scroll').press('End');
    await expect(units(g).last()).toBeInViewport();
    await g.locator('.lem-agent-scroll').press('Home');
    await expect(units(g).first()).toContainText('Count');
    await g.locator('.lem-agent-scroll').press('End');
    await expect(units(g).last()).toContainText('message 59');

    const h = await back(page);
    await expect(units(h).last()).toContainText('message 59');
    await expect(units(h).last()).toBeInViewport();
    await expect(line(h)).toHaveCount(0);
  });
}

test('what came while the conversation was out of sight is under the line too, until the user says something', async ({ page }) => {
  const f = await opened(page, user('u', 'Count'), ...many(0, 30));
  await expect(units(f).last()).toBeInViewport();
  await layoutButton(f, 'Terminal').click();
  await expect(view(f)).toBeHidden();
  // What it does now says nothing yet: the line is over the first that does.
  await agent.say(tool('t', 'Bash', { command: 'ls' }), says('n', 'Something new'));
  await layoutButton(f, 'Agent').click();
  await expect(line(f)).toBeInViewport();
  expect(await under(f)).toContain('Something new');
  await send(page, f, 'u2', 'Thanks');
  await expect(units(f).last()).toContainText('Thanks');
  await expect(line(f)).toHaveCount(0);
});

/** The agent's stream lost, and asked for again at the call of what this returns. */
async function streamLost(f: Frame, more = {}): Promise<() => Promise<void>> {
  await f.evaluate(() => {
    const w = window as unknown as { setTimeout: unknown; rtRetry?: () => void };
    const own = w.setTimeout;
    const held: (() => void)[] = [];
    w.setTimeout = (fn: () => void) => held.push(fn);
    w.rtRetry = () => { w.setTimeout = own; for (const fn of held) fn(); };
  });
  await agent.break('unavailable', more);
  return () => f.evaluate(() => (window as unknown as { rtRetry: () => void }).rtRetry());
}

/** Those said while the stream was lost, and there once it is had again. */
async function missed(f: Frame, events: Event[], more = {}): Promise<void> {
  const regain = await streamLost(f, more);
  await expect(f.locator('.lem-agent-status')).toHaveText('Reconnecting');
  await agent.say(...events);
  await regain();
  await expect(f.locator('.lem-agent-status')).not.toHaveText('Reconnecting');
}

// The page is looked at before what it missed has come: on a phone that was locked, the connection
// is made again only then, and may be found lost only then.
const LOST: Record<string, (page: Page, f: Frame) => Promise<() => unknown>> = {
  'its connection': async (page) => {
    let connect = () => {};
    const held = new Promise<void>((ok) => { connect = ok; });
    await page.route('**/v1/connections', async (r) => { await held; await r.continue(); });
    await closeConnections(page);
    return connect;
  },
  "the agent's stream": (_, f) => streamLost(f),
};
for (const [what, lose] of Object.entries(LOST)) for (const found of ['before', 'after'] as const) {
  test(`out of sight long enough to lose ${what}, found ${found} it is looked at again: what was missed is under the line`, async ({ page }) => {
    const f = await opened(page, user('u', 'Count'), ...many(0, 30));
    await expect.poll(async () => (await kept(f))?.seen).toBe('m29');
    const sight = (state: 'visible' | 'hidden') => f.evaluate((v) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
    await sight('hidden');
    if (found === 'after') await sight('visible');
    const regain = await lose(page, f);
    await expect(f.locator('.lem-agent-status')).toHaveText('Reconnecting');
    await sight('visible');
    await agent.say(...many(30, 60), state('idle'));
    await regain();
    await expect(line(f)).toBeInViewport({ timeout: 60_000 });
    expect(await under(f)).toContain('message 30');
  });
}

test('watched as it comes, what a short loss of the stream held back has no line, and the end is followed', async ({ page }) => {
  const f = await opened(page, user('u', 'Count'), ...many(0, 30));
  await agent.say(says('n', 'told live'));
  await expect(units(f).last()).toContainText('told live');
  await missed(f, many(30, 60));
  await expect(units(f).last()).toContainText('message 59');
  await expect(units(f).last()).toBeInViewport();
  await expect(line(f)).toHaveCount(0);
});

test('told again from its start, the conversation is back in sight: a loss while it is watched moves no line', async ({ page }) => {
  const f = await opened(page, user('u', 'Count'), ...many(0, 30));
  await missed(f, many(30, 32), { forget: true });
  await expect(line(f)).toBeInViewport();
  expect(await under(f)).toContain('message 30');
  await agent.say(says('n', 'told live'));
  await expect(units(f).last()).toContainText('told live');
  await missed(f, [says('n2', 'held back')]);
  await expect(units(f).last()).toContainText('held back');
  await expect(line(f)).toHaveCount(1);
  expect(await under(f)).toContain('message 30');
});

test('a message sent as the stream was lost is not new to who wrote it: the line is over the answer', async ({ page }) => {
  const f = await opened(page, user('u', 'Count'), ...many(0, 30));
  await agent.outcome(null);
  const t0 = Date.now();
  await field(f).fill('My own words');
  await field(f).press('Enter');
  await expect.poll(async () => (await agent.actions(t0)).length).toBe(1);
  await missed(f, [sent('u2', 'My own words'), says('r', 'The answer')]);
  await expect(line(f)).toBeInViewport();
  expect(await under(f)).toContain('The answer');
});

for (const [where, up, id] of [['under it', 0, 32], ['above it', 1500, 10]] as const) {
  test(`the line goes with what is read ${where} kept where it is`, async ({ page }) => {
    await opened(page, user('u', 'Count'), ...many(0, 30));
    const f = await back(page, () => agent.say(...many(30, 60), state('idle')));
    await expect(line(f)).toBeInViewport();
    await f.locator('.lem-agent-scroll').evaluate((e, by) => { e.scrollTop -= by; }, up);
    if (up > 0) await expect(line(f)).not.toBeInViewport();
    const read = units(f).filter({ hasText: `message ${id}` });
    await expect(read).toBeInViewport();
    const top = () => read.evaluate((u) => u.getBoundingClientRect().top);
    const before = await top();
    await send(page, f, 'u2', 'Thanks');
    await expect(line(f)).toHaveCount(0);
    await expect(f.locator('.lem-agent-down')).toHaveText(/new$/);
    expect(Math.abs((await top()) - before), 'what was being read moved').toBeLessThanOrEqual(1);
  });
}

test('the line goes in the moment of a scroll, and what is read above it stays', async ({ page }) => {
  const frames = await frameHeld(page);
  await opened(page, user('u', 'Count'), ...many(0, 30));
  const f = await back(page, () => agent.say(...many(30, 32), state('idle')));
  await expect(line(f)).toBeInViewport();
  await expect(f.locator('.lem-agent-down')).toBeHidden();
  await activateFrame(page, f);
  await field(f).fill('Thanks');
  await field(f).press('Enter');
  await expect(field(f)).toHaveValue('');
  await frames.scroll(f, -1000);
  await expect(line(f)).not.toBeInViewport();
  const read = await units(f).evaluateAll((all) => all.findIndex((e) => e.getBoundingClientRect().top > 100));
  const top = () => units(f).nth(read).evaluate((u) => u.getBoundingClientRect().top);
  const before = await top();
  await agent.say(sent('u2', 'Thanks'));
  await expect(line(f)).toHaveCount(0);
  expect(Math.abs((await top()) - before), 'what was being read moved').toBeLessThanOrEqual(1);
  await frames.let(f);
});

test('a message from the terminal or another page leaves the line, and what is read under it, where they are', async ({ page }) => {
  await opened(page, user('u', 'Count'), ...many(0, 30));
  const f = await back(page, () => agent.say(...many(30, 60), state('idle')));
  await expect(line(f)).toBeInViewport();
  const top = () => units(f).filter({ hasText: 'message 32' }).evaluate((u) => u.getBoundingClientRect().top);
  const before = await top();
  for (const e of [user('t', 'typed there'), sent('p', 'sent elsewhere')]) {
    const n = await f.locator('.lem-agent-down').textContent();
    await agent.say(e);
    await expect(f.locator('.lem-agent-down')).not.toHaveText(n!);
    await expect(line(f)).toBeInViewport();
    expect(Math.abs((await top()) - before), 'what was being read moved').toBeLessThanOrEqual(1);
  }
});

test('what was not scrolled to is not seen: the line is over it the next time', async ({ page }) => {
  await opened(page, user('u', 'Count'), ...many(0, 30));
  const f = await back(page, () => agent.say(...many(30, 90), state('idle')));
  await expect(line(f)).toBeInViewport();
  const seen = await units(f).evaluateAll((all) => all.filter((e) => e.getBoundingClientRect().top < document.querySelector('.lem-agent-scroll')!.getBoundingClientRect().bottom - 8).at(-1)!.textContent!);
  const n = Number(/message (\d+)/.exec(seen)![1]);
  expect(n).toBeGreaterThan(30);
  expect(n).toBeLessThan(80);
  const g = await back(page);
  await expect(line(g)).toBeInViewport();
  expect(await under(g)).toContain(`message ${n + 1}`);
});

const long = `The first words.\n\n${Array.from({ length: 80 }, (_, i) => `paragraph ${i}`).join('\n\n')}`;
const written = [delta('a', long.slice('The first words.'.length)), says('a', long), state('idle')];

for (const how of ['the page gone', 'the conversation out of sight'] as const) {
  test(`an answer that was still being written is not seen: ${how}, it is there from its start`, async ({ page }) => {
    const f = await opened(page, user('u', 'Explain'), state('busy'), says('a', 'The first words.', false));
    await expect(units(f).last()).toContainText('The first words.');
    let g = f;
    if (how === 'the page gone') g = await back(page, () => agent.say(...written));
    else {
      await layoutButton(f, 'Terminal').click();
      await expect(view(f)).toBeHidden();
      await agent.say(...written);
      await layoutButton(f, 'Agent').click();
    }
    await expect(line(g)).toBeInViewport();
    expect(await under(g)).toContain('The first words.');
    await expect(g.getByText('The first words.')).toBeInViewport();
  });
}

test('a call that ran as the page was left, and the run it is in, are under the line', async ({ page }) => {
  const f = await opened(page, ...many(0, 30), tool('b0', 'Bash', { command: 'ls' }), result('b0', 'x'), tool('b', 'Bash', { command: 'npm test' }), state('busy'));
  await expect(f.locator('.lem-agent-live')).toContainText('npm test');
  await expect.poll(async () => (await kept(f))?.seen).toBe('b0');
  const failed = { state: 'failed' };
  const g = await back(page, () => agent.say(result('b', '3 failed', failed), tool('b2', 'Bash', { command: 'git push' }), result('b2', 'no', failed), ...many(30, 60), state('idle')));
  await expect(line(g)).toBeInViewport();
  expect(await under(g)).toContain('npm testFailed');
  await expect(g.getByText('git push')).toBeInViewport();
});

test('left at what was asked and answered, it is there again, with no line', async ({ page }) => {
  const ask = (s: string): Event => ({ kind: 'approval', id: 'p', at: 1, tool: 'b', name: 'Bash', input: { command: 'npm publish' }, reason: '', state: s, choices: [] });
  const f = await opened(page, user('u', 'Go on'), tool('b', 'Bash', { command: 'npm publish' }), ask('denied'), result('b', 'No.', { state: 'refused' }), state('idle'));
  await expect.poll(async () => (await kept(f))?.seen).toBe('p');
  const g = await back(page);
  await expect(units(g).last()).toHaveText('Denied: npm publish');
  await expect(units(g).last()).toBeInViewport();
  await expect(line(g)).toHaveCount(0);
});

test('out of sight for a moment with nothing said, an answer still being written has no line over it', async ({ page }) => {
  const f = await opened(page, user('u', 'Explain'), ...many(0, 30), state('busy'), says('a', 'The first words.', false));
  await expect(units(f).last()).toContainText('The first words.');
  await layoutButton(f, 'Terminal').click();
  await expect(view(f)).toBeHidden();
  await layoutButton(f, 'Agent').click();
  await expect(units(f).last()).toBeInViewport();
  await agent.say(delta('a', ' And more.'));
  await expect(units(f).last()).toContainText('And more.');
  await expect(line(f)).toHaveCount(0);
});

test('at the end and in sight all along, more work brings no line, and the end is followed', async ({ page }) => {
  const frames = await frameHeld(page);
  const ran = (id: string): Event[] => [tool(id, 'Bash', { command: `ls ${id}` }), result(id, 'x')];
  const f = await opened(page, user('u', 'Go on'), ...many(0, 30), ...ran('b1'), state('busy'));
  await expect.poll(async () => (await kept(f))?.seen).toBe('b1');
  await expect(f.locator('.lem-agent-title')).toContainText('Working');
  await frames.scroll(f, 0);
  await agent.say(...ran('b2'), ...many(30, 60), state('idle'));
  await expect(f.locator('.lem-agent-title')).toContainText('Ready');
  // Looked at again, and told of a scroll, before what came is drawn.
  await f.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await frames.let(f);
  await expect(units(f).last()).toContainText('message 59');
  await expect(units(f).last()).toBeInViewport();
  await expect(line(f)).toHaveCount(0);
});

test('a place that is no longer in the conversation opens it at the end', async ({ page }) => {
  const f = await opened(page, ...many(0, 30));
  await expect.poll(async () => (await kept(f))?.seen).toBe('m29');
  const g = await back(page, async () => {
    await agent.session();
    await agent.say(...many(100, 140));
  });
  await expect(units(g).last()).toContainText('message 139');
  await expect(units(g).last()).toBeInViewport();
  await expect(line(g)).toHaveCount(0);
});

test('a draft is there after a reload, and gone once it was sent or taken out', { tag: '@security' }, async ({ page }) => {
  const f = await opened(page, says('a', 'Ready.'));
  await field(f).fill('half a\nthought');
  let g = await back(page);
  await expect(field(g)).toHaveValue('half a\nthought');
  await activateFrame(page, g);
  await field(g).press('Enter');
  await expect(field(g)).toHaveValue('');
  expect(await kept(g)).toEqual({ at: expect.any(Number), draft: '', seen: 'a' });
  g = await back(page);
  await expect(field(g)).toBeVisible();
  await expect(field(g)).toHaveValue('');

  await activateFrame(page, g);
  await field(g).fill('another');
  await expect.poll(async () => (await kept(g))?.draft).toBe('another');
  await field(g).fill('');
  expect((await kept(g))?.draft).toBe('');
  g = await back(page);
  await expect(field(g)).toBeVisible();
  await expect(field(g)).toHaveValue('');
});

test('a page that opens in a conversation has the draft of that one alone', { tag: '@security' }, async ({ page }) => {
  const f = await opened(page, says('a', 'Ready.'));
  await field(f).fill('for the first');
  const g = await back(page, async () => {
    await agent.session(OTHER);
    await agent.say(says('b', 'Another.'));
  });
  await expect(units(g)).toHaveText(['Another.']);
  await expect(field(g)).toHaveValue('');
  expect((await kept(g))?.draft).toBe('for the first');

  // To an empty box, the draft of the conversation that comes is offered.
  await agent.session();
  await agent.say(says('a', 'Ready.'));
  await expect(units(g)).toHaveText(['Ready.']);
  await expect(field(g)).toHaveValue('for the first');
});

test('the conversation changes under what is being written: the words stay, and are the new one\'s', { tag: '@security' }, async ({ page }) => {
  const f = await opened(page, says('a', 'Ready.'));
  await f.evaluate((k) => sessionStorage.setItem(k, JSON.stringify({ at: 1, draft: 'older', seen: '' })), key(OTHER.id));
  await field(f).pressSequentially('my next mess');
  await agent.session(OTHER);
  await agent.say(says('b', 'Another.'));
  await expect(units(f)).toHaveText(['Another.']);
  await field(f).pressSequentially('age here');
  await expect(field(f)).toHaveValue('my next message here');
  expect((await kept(f, OTHER.id))?.draft).toBe('my next message here');
  expect((await kept(f))?.draft).toBe('');
});


/** All that a page or frame keeps past itself but the tab's own storage. */
const lasting = (f: Frame) =>
  f.evaluate(async () => {
    const all = [location.href, document.title, document.cookie, JSON.stringify(history.state), JSON.stringify({ ...localStorage })];
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((ok, no) => {
        const r = indexedDB.open(name ?? '');
        r.onsuccess = () => ok(r.result);
        r.onerror = () => no(r.error);
      });
      for (const s of db.objectStoreNames)
        all.push(await new Promise<string>((ok) => {
          const r = db.transaction(s).objectStore(s).getAll();
          r.onsuccess = () => ok(JSON.stringify(r.result));
          r.onerror = () => ok('');
        }));
      db.close();
    }
    return all.join('\n');
  });

const guest = async (page: Page): Promise<Frame> => {
  await openAsViewer(page, { typist: true });
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  return f;
};

for (const [who, open] of [['the owner', terminal], ['a guest who may type', guest]] as const) {
  test(`${who}: a draft and a place are in the tab's storage of the terminal's origin, and nowhere else`, { tag: '@security' }, async ({ page, context }) => {
    const [draft, said] = [needle(), needle()];
    const out: string[] = [];
    context.on('request', (r) => out.push(`${r.url()} ${r.postData() ?? ''}`));
    context.on('console', (m) => out.push(m.text()));
    await page.addInitScript(() => {
      if (window !== window.top) return;
      const w = window as Window & { rtSaid?: string[] };
      w.rtSaid = [];
      window.addEventListener('message', (e) => w.rtSaid?.push(JSON.stringify(e.data)));
    });
    const t0 = Date.now();
    await agent.session();
    await agent.say(says('a', said));
    const f = await inView(page, await open(page));
    await expect(units(f)).toHaveText([said]);
    await field(f).pressSequentially(draft);
    await expect.poll(() => kept(f)).toEqual({ at: expect.any(Number), draft, seen: 'a' });
    expect(await f.evaluate(() => location.origin)).toBe(await originOf(RES.termA));
    expect(await f.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith('lem.term.agent')))).toEqual([key()]);

    const heard = () => page.evaluate(() => (window as Window & { rtSaid?: string[] }).rtSaid ?? []);
    const before = await heard();
    await page.reload();
    const g = await resourceFrame(page, RES.termA);
    await expect(field(g)).toHaveValue(draft);
    expect(before.length, 'precondition: the frame posts to the dashboard').toBeGreaterThan(0);
    const posted = [...before, ...(await heard())].join('\n');
    const tab = await page.evaluate(() => JSON.stringify({ ...sessionStorage }));
    for (const word of [draft, said]) {
      expect(await lasting(g)).not.toContain(word);
      expect(await lasting(page.mainFrame()) + tab).not.toContain(word);
      expect(posted).not.toContain(word);
      expect(out.join('\n')).not.toContain(word);
    }
    expect(await cpSaw(t0, [draft, said])).toEqual([]);
    // Another tab has nothing of it.
    const other = await context.newPage();
    const h = await inView(other, await open(other));
    await expect(units(h)).toHaveText([said]);
    await expect(field(h)).toHaveValue('');
  });
}
