// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentNames } from '../agent-names.js';
import { AgentStart, START, atPrompt, PromptLine } from '../agent-start.js';

const settle = () => new Promise((r) => setImmediate(r));

// A terminal whose shell is at its prompt, on a machine with the plugin; over says what is not so.
function setup({ of = 'claude-code', what = 'start', text = 'hello', states = ['installed'], again, touched, ...over } = {}) {
    const typed = [];
    const said = [];
    const now = { opened: true, asks: true, agent: true, prompt: true, full: false, shown: undefined, opens: 0, ...over };
    const timers = new Map();
    let n = 0;
    const ask = {
        stream: { ask: async () => { const s = states.length > 1 ? states.shift() : states[0]; if (s === null) throw new Error('no'); return { state: s }; } },
        open: () => { now.opens++; },
    };
    const host = {
        opened: () => now.opened, asks: () => now.asks, ask: () => (now.loading ? null : ask), agent: () => now.agent,
        prompt: () => now.prompt, changed: () => now.changed === true, full: () => now.full, held: () => now.held === true, type: (l) => { typed.push(l); said.push(l); },
        show: (w) => { now.shown = w; }, told: (is) => said.push(is),
    };
    const s = new AgentStart({ host, agent: of, name: agentNames(of).short, what, text, again, touched, later: (fn, ms) => { timers.set(++n, { fn, ms }); return n; }, cancel: (t) => timers.delete(t) });
    const pass = (ms) => { for (const [k, t] of [...timers]) if (t.ms === ms && timers.delete(k)) t.fn(); };
    return { s, typed, said, now, pass };
}

test('types one fixed line, once, whatever the message is', async () => {
    for (const text of ['hello', '; id', '$(id)', '`id`', '\n', "'\"", '-p x', '\x1b[201~id\r', '\x03id\r']) {
        for (const [of, what, line] of [['claude-code', 'start', 'claude\r'], ['claude-code', 'resume', 'claude --resume\r'],
            ['opencode', 'start', 'opencode\r'], ['opencode', 'resume', 'opencode -c\r']]) {
            const { s, typed } = setup({ of, what, text });
            await settle();
            s.step();
            s.step();
            s.type();
            assert.deepEqual(typed, [line], JSON.stringify(text));
        }
    }
});

test('what is no line of its own types nothing', async () => {
    for (const what of ['wait', 'toString', '__proto__', 'claude; id']) {
        const { s, typed, now } = setup({ what });
        await settle();
        s.step();
        s.type();
        assert.deepEqual(typed, [], what);
        assert.deepEqual(now.shown, { label: 'Waiting for Claude', name: 'Claude', text: 'hello', startable: false });
    }
});

test('held until it is known whose it is, it shows the message, types nothing and tells what the user typed', async () => {
    const { s, typed, said, now, pass } = setup({ of: 'claude-code', what: 'hold' });
    await settle();
    s.step();
    pass(START.plugin);
    pass(START.prompt);
    s.type();
    s.press();
    const held = { label: 'Starting…', name: 'Claude', text: 'hello', startable: false };
    assert.deepEqual(now.shown, held);
    s.typed();
    s.typed();
    assert.deepEqual([typed, said, now.shown], [[], ['typed'], held]);
    s.end();
    assert.deepEqual([said, now.shown], [['typed', 'done'], null]);
});

// Planted: a program of the page's own choosing.
test('an agent that is not one of the frame\'s own types nothing, and is offered no Start', async () => {
    for (const of of ['bash', 'pi', 'opencode; id', 'toString', '__proto__', '', null]) {
        for (const what of ['start', 'resume', 'name']) {
            const { s, typed, now, pass } = setup({ of, what });
            await settle();
            s.step();
            pass(START.prompt);
            s.press();
            s.type();
            assert.deepEqual(typed, [], `${of} ${what}`);
            assert.equal(now.shown.startable, false);
        }
    }
});

test('OpenCode is started and named as itself, and asks nothing about Claude Code\'s plugin', async () => {
    const { s, typed, now, pass } = setup({ of: 'opencode', states: ['no_claude'], prompt: false });
    await settle();
    assert.equal(now.shown.label, 'Starting OpenCode');
    pass(START.prompt);
    assert.deepEqual(now.shown, { label: 'OpenCode was not started', name: 'OpenCode', text: 'hello', startable: true });
    s.press();
    assert.deepEqual(typed, ['opencode\r']);
    assert.equal(now.shown.label, 'Waiting for OpenCode');
    assert.equal(now.opens, 0);
    assert.equal(setup({ of: 'opencode', what: 'resume', again: true }).now.shown.label, 'Type opencode -c to start');
});

test('waits for the stream and the prompt; with no prompt it types nothing, and the user may start it', async () => {
    const { s, typed, now, pass } = setup({ opened: false, prompt: false });
    await settle();
    assert.equal(now.shown.label, 'Starting Claude');
    now.opened = true;
    s.step();
    await settle();
    s.step();
    assert.deepEqual(typed, []);
    pass(START.prompt);
    assert.deepEqual(now.shown, { label: 'Claude was not started', name: 'Claude', text: 'hello', startable: true });
    now.prompt = true;
    s.step();
    assert.deepEqual(typed, [], 'too late: only a press starts it');
    s.type();
    s.type();
    assert.deepEqual(typed, ['claude\r']);
    assert.equal(now.shown.label, 'Waiting for Claude');
});

test('a program that has the whole screen is offered no Start', async () => {
    const { now, pass } = setup({ prompt: false, full: true });
    await settle();
    pass(START.prompt);
    assert.equal(now.shown.startable, false);
});

test('once the user has typed nothing is typed after them, and none is offered', async () => {
    const { s, typed, now } = setup({ prompt: false });
    await settle();
    s.typed();
    now.prompt = true;
    s.step();
    assert.deepEqual(typed, []);
    assert.deepEqual(now.shown, { label: 'Claude was not started', name: 'Claude', text: 'hello', startable: false });
});

test('a lost connection is waited for', async () => {
    const { s, typed, now, pass } = setup({ prompt: false });
    await settle();
    now.opened = false;
    pass(START.prompt);
    assert.equal(now.shown.label, 'Starting Claude');
    now.opened = now.prompt = true;
    s.step();
    assert.deepEqual(typed, ['claude\r']);
});

test('without the plugin its question comes first; left as it was, the message is not sent', async () => {
    for (const [states, label] of [[['not_installed', 'installed'], 'Waiting for Claude'], [['broken', 'broken'], 'Message not sent']]) {
        const { s, typed, now } = setup({ states: [...states] });
        await settle();
        assert.equal(now.opens, 1);
        s.step();
        assert.deepEqual(typed, []);
        s.answered();
        await settle();
        assert.deepEqual(typed, ['claude\r']);
        assert.equal(now.shown.label, label);
    }
});

test('Claude Code not found is said, and the shell says it too', async () => {
    const { typed, now } = setup({ states: ['no_claude'] });
    await settle();
    assert.deepEqual(typed, ['claude\r']);
    assert.equal(now.shown.label, 'Claude Code was not found');
});

test('an answer that never comes, or is refused, holds nothing up', async () => {
    const slow = setup({ loading: true });
    slow.pass(START.plugin);
    assert.deepEqual(slow.typed, ['claude\r']);
    const refused = setup({ states: [null] });
    await settle();
    assert.deepEqual(refused.typed, ['claude\r']);
});

test('let go of, it types nothing more', async () => {
    const { s, typed, said, now, pass } = setup({ prompt: false });
    await settle();
    s.end();
    now.prompt = true;
    s.step();
    pass(START.prompt);
    s.type();
    assert.deepEqual(typed, []);
    assert.equal(now.shown, null);
    assert.deepEqual(said, ['done']);
});

test('that the line is typed is told before it is', async () => {
    const { said } = setup();
    await settle();
    assert.deepEqual(said, ['typed', 'claude\r']);
});

test('typed in before it was there: nothing is typed after that, and it is told once', async () => {
    const { s, typed, said, now, pass } = setup({ touched: true });
    await settle();
    s.step();
    pass(START.plugin);
    pass(START.prompt);
    s.press();
    s.typed();
    assert.deepEqual(typed, []);
    assert.deepEqual(said, ['typed']);
    assert.deepEqual(now.shown, { label: 'Claude was not started', name: 'Claude', text: 'hello', startable: false });
});

test('started again after another page it types nothing and offers nothing: it says what to type', async () => {
    for (const [what, line] of [['start', 'claude\r'], ['resume', 'claude --resume\r']]) {
        const { s, typed, now, pass } = setup({ what, text: '', again: true });
        await settle();
        s.step();
        pass(START.plugin);
        pass(START.prompt);
        assert.deepEqual(typed, []);
        assert.deepEqual(now.shown, { label: `Type ${line.trim()} to start`, name: 'Claude', text: '', startable: false });
        s.press();
        assert.deepEqual(typed, []);
        s.typed();
        assert.deepEqual(now.shown, { label: 'Claude was not started', name: 'Claude', text: '', startable: false });
    }
});

test('Start is offered while it can be pressed, and a press at any other time types nothing', async () => {
    const { s, typed, now, pass } = setup({ asks: false, prompt: false });
    pass(START.prompt);
    now.opened = false;
    const offered = (want, why) => {
        s.step();
        assert.equal(now.shown.startable, want, why);
        if (!want) s.press();
        assert.deepEqual(typed, [], why);
    };
    offered(false, 'no stream');
    now.opened = now.full = true;
    offered(false, 'a program has the screen');
    now.full = false;
    offered(true, 'a shell');
});

test('what is shown follows the stream as it opens', async () => {
    const { s, now } = setup({ what: 'wait', opened: false, agent: false });
    assert.equal(now.shown.label, 'Waiting for Claude');
    now.opened = true;
    s.step();
    assert.equal(now.shown.label, 'Message not sent');
});

test('a prompt is on the normal screen, with the editor taking a paste, and drawn whole', () => {
    const term = (type, bracketedPasteMode) => ({ buffer: { active: { type } }, modes: { bracketedPasteMode } });
    assert.equal(atPrompt(term('normal', true), true), true);
    assert.equal(atPrompt(term('normal', true), false), false);
    assert.equal(atPrompt(term('alternate', true), true), false);
    assert.equal(atPrompt(term('normal', false), true), false);
});

test('words on their way there count as typed: nothing is typed by itself, and Start waits for them', async () => {
    const { s, typed, now } = setup({ prompt: false, held: true });
    await settle();
    now.prompt = true;
    s.step();
    assert.deepEqual(now.shown, { label: 'Claude was not started', name: 'Claude', text: 'hello', startable: false });
    s.press();
    assert.deepEqual(typed, []);
    now.held = false;
    s.step();
    assert.equal(now.shown.startable, true, 'they came to nothing');
    s.press();
    assert.deepEqual(typed, ['claude\r']);
});

test('the message is sent by itself by the first page alone', () => {
    assert.equal(setup().s.sends, true);
    for (const what of ['start', 'wait']) assert.equal(setup({ what, again: true }).s.sends, false);
});

test('a prompt line changed by anyone counts as typed in, whenever it was', async () => {
    for (const over of [{ what: 'hold' }, { prompt: false }, { states: ['not_installed'] }]) {
        const { s, typed, said, now, pass } = setup(over);
        await settle();
        now.changed = now.prompt = true;
        s.step();
        s.answered();
        await settle();
        pass(START.prompt);
        s.press();
        assert.deepEqual(typed, []);
        assert.deepEqual(said, ['typed']);
        assert.equal(now.shown.startable, false);
    }
});

test('a line changed since the screen was last looked at is not typed after', async () => {
    const { s, typed, now, pass } = setup({ prompt: false });
    await settle();
    pass(START.prompt);
    assert.equal(now.shown.startable, true);
    now.changed = true;
    s.press();
    assert.deepEqual(typed, []);
    assert.deepEqual(now.shown, { label: 'Claude was not started', name: 'Claude', text: 'hello', startable: false });
});

test('started again, a line changed by who knows whom still says what to type', async () => {
    const { s, typed, now } = setup({ again: true, text: '', changed: true });
    await settle();
    s.step();
    assert.deepEqual(typed, []);
    assert.deepEqual(now.shown, { label: 'Type claude to start', name: 'Claude', text: '', startable: false });
    s.typed();
    assert.equal(now.shown.label, 'Claude was not started');
});

test('what is held says so with no message too', async () => {
    const { now } = setup({ what: 'hold', text: '' });
    await settle();
    assert.deepEqual(now.shown, { label: 'Starting…', name: 'Claude', text: '', startable: false });
});

// rows: the screen's, a wrapped one with a leading '+'. The cursor is at the last one's end, less back.
const screen = (rows, { back = 0, paste = true, type = 'normal' } = {}) => {
    const lines = rows.map((r) => ({ isWrapped: r.startsWith('+'), text: r.replace(/^\+/, '') }));
    return {
        modes: { bracketedPasteMode: paste },
        buffer: { active: { type, baseY: 0, cursorY: rows.length - 1, cursorX: lines.at(-1).text.length - back,
            getLine: (y) => lines[y] && { isWrapped: lines[y].isWrapped, translateToString: () => (lines[y + 1]?.isWrapped ? lines[y].text : lines[y].text.padEnd(20)) } } },
    };
};

test('the prompt line is changed by whatever stands there that did not before', () => {
    const after = (...looks) => {
        const line = new PromptLine();
        return looks.map(([term, whole = true]) => line.changed(term, whole)).at(-1);
    };
    const shell = [screen(['$ '])];
    const echo = (rows) => [screen(rows, { paste: false })];
    for (const [what, looks, want] of [
        ['nothing', [shell, shell], false],
        ['words', [shell, [screen(['$ rm -rf '])]], true],
        ['a blank alone', [shell, [screen(['$  '])]], true],
        ['words taken back', [shell, [screen(['$ rm'])], shell], true],
        ['the cursor in them', [[screen(['$ rm'])], [screen(['$ rm'], { back: 2 })]], true],
        ['words that wrap', [[screen(['$ aaaa'])], [screen(['$ aaaa', '+b'])]], true],
        ['the row it is in', [shell, [screen(['motd', '$ '])]], false],
        ['a narrower screen', [[screen(['long name $ '])], [screen(['long na', '+me $ '])]], false],
        ['the first row a prompt has', [[screen([''])], shell], false],
        ['a row cleared to be drawn again', [shell, [screen([''])], shell], false],
        ['a half-drawn past', [shell, [screen(['$ old']), false], shell], false],
        ['a program with the whole screen', [shell, [screen(['menu'], { type: 'alternate' })], shell], false],
        ['what the shell shows at the right, cleared and drawn again', [[screen(['$     12:00'], { back: 9 })], shell, [screen(['$   12:00'], { back: 7 })]], false],
        ['words before the cursor, with the prompt as it was', [shell, [screen(['$ rm'], { back: 2 })]], true],
        ['words before the prompt was there, and more at the right', [echo(['rm ']), [screen(['$ rm    12:00'], { back: 8 })]], true],
        ['words before the prompt was there', [echo(['rm -rf ']), [screen(['rm -rf $ rm -rf '])]], true],
        // zsh marks an unfinished line with a % and spaces to the row's end before its prompt.
        ['words before a prompt zsh is slow to draw', [echo(['rm -rf ']), echo(['rm -rf %            ', '+       ']),
            [screen(['rm -rf %            ', '~ % rm -rf '])]], true],
        ['no words before a prompt zsh is slow to draw', [echo(['%                   ']), echo(['']), echo(['~ % ']), [screen(['~ % '])]], false],
        ['what the shell said before it', [echo(['Last login']), shell], false],
        ['a prompt drawn before its editor waits', [echo(['$ ']), shell], false],
    ]) assert.equal(after(...looks), want, what);
});

test('one let go for another types nothing, says nothing and shows nothing more', async () => {
    for (const over of [{}, { prompt: false }, { asks: false, opened: false }, { states: ['not_installed'] }]) {
        const { s, typed, said, now, pass } = setup({ loading: true, ...over });
        const { shown } = now;
        s.drop();
        now.loading = false;
        now.opened = now.prompt = true;
        s.step();
        s.answered();
        await settle();
        pass(START.plugin);
        pass(START.prompt);
        s.press();
        assert.deepEqual([typed, said], [[], []]);
        assert.equal(now.shown, shown);
    }
});

test('it has begun once anything was typed, by it or by someone', async () => {
    const held = setup({ what: 'hold' }).s;
    held.typed();
    assert.equal(held.begun, false, 'whose it is is still to come');
    const late = setup({ prompt: false });
    late.pass(START.plugin);
    late.pass(START.prompt);
    assert.equal(late.s.begun, false);
    late.s.press();
    assert.equal(late.s.begun, true);
    const again = setup({ again: true }).s;
    assert.equal(again.begun, false);
    again.typed();
    assert.equal(again.begun, true);
    assert.equal(setup({ again: true, changed: true }).s.begun, true);
});
