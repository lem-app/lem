// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT, AgentModel, AgentStream, TurnMark, working } from '../agent-stream.js';
import { diffCounts, diffRows, shownText } from '../agent-diff.js';
import { clock, inputText, layoutNow, oneLine, proseText, runLabel, toolLabel } from '../agent-view.js';
import { shownStatus, synAgent } from '../term.js';
import { FLAG_DAT, FLAG_FIN, FLAG_SYN } from '../connection.js';

let drawn = 0;

const enc = (v) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));

class FakeChannel {
    constructor() {
        this.next = 1;
        this.opened = [];
        this.dats = [];
        this.resets = [];
        this.takes = true;
    }
    newStreamId() { return this.next++; }
    openCredit() {}
    dropCredit() {}
    onArrived() {}
    send(id, flags, payload) {
        this.opened.push(JSON.parse(payload));
        return true;
    }
    queueOnStream(s, id, frames) {
        for (const [, p] of frames) this.dats.push(p);
        return Promise.resolve(this.takes);
    }
    resetStream(id, code) { this.resets.push({ id, code }); }
}

function setup() {
    const swsp = new FakeChannel();
    const seen = [];
    const timers = [];
    const s = new AgentStream({
        resource: () => 'trm_x', changed: (w) => seen.push(w), gone: () => seen.push('gone'),
        later: (fn, ms) => timers.push({ fn, ms }), cancel: () => { timers.length = 0; }, random: () => [++drawn, 2],
    });
    s.connect(swsp);
    const bytes = (b, flags = FLAG_DAT) => s.onFrame({ streamId: s.s.id, flags, payload: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
    const say = (...events) => bytes(enc(events.map((e) => `${JSON.stringify(e)}\n`).join('')));
    return { swsp, seen, timers, s, bytes, say };
}
const START = { kind: 'start', epoch: '0123456789abcdef', resumed: false, cut: false, can: ['send'], session: { agent: 'claude-code', version: '1', id: 'x', cwd: '/w' } };
const msg = (seq, id, text, done = true) => ({ kind: 'message', seq, id, at: 1, role: 'assistant', text, done });
const READY = { kind: 'ready' };

test('only a SYN reply that says so offers the agent stream', () => {
    assert.equal(synAgent(enc({ agent: true })), true);
    for (const v of [{}, { agent: 1 }, { agent: 'true' }, null, [], 'x']) assert.equal(synAgent(enc(v)), false);
    assert.equal(synAgent(new Uint8Array(0)), false);
});

test('lines are joined across frames, cut anywhere, also inside a character', () => {
    const { s, bytes, swsp } = setup();
    assert.deepEqual(swsp.opened, [{ type: 'agent', resource: 'trm_x', v: 1 }]);
    const all = enc([START, READY, msg(1, 'a', 'né ', false), { kind: 'delta', seq: 2, id: 'a', text: '日本🙂' }, { kind: 'delta', seq: 3, id: 'a', text: '\n!' }]
        .map((e) => `${JSON.stringify(e)}\n`).join(''));
    for (let i = 0; i < all.length; i++) bytes(all.slice(i, i + 1));
    assert.equal(s.model.items.get('a').text, 'né 日本🙂\n!');
});

test('an item sent again keeps its place, and what is not known is passed over', () => {
    const { s, say, bytes } = setup();
    say(START, READY, msg(1, 'a', '1'), msg(2, 'b', '2'), { ...msg(3, 'a', 'new'), later: { x: 1 } }, { kind: 'hologram', seq: 4, id: 'z' });
    bytes(enc('not json\n[]\nnull\n'));
    say({ kind: 'message', seq: 5, id: 'bad id', role: 'assistant', text: 'x' }, { ...msg(6, 'c', 'x'), role: 'system' },
        { kind: 'tool', seq: 7, id: 'a', name: 'Bash', state: 'running' }, { kind: 'delta', seq: 8, id: 'none', text: 'x' }, { ...msg(9, 'd', 4) });
    assert.deepEqual([...s.model.items].map(([id, i]) => [id, i.text]), [['a', 'new'], ['b', '2'], ['d', '']]);
    say({ ...msg(10, '__proto__', 'p') }, { ...msg(11, 'constructor', 'c') });
    assert.equal(s.model.items.get('constructor').text, 'c');
    assert.equal({}.text, undefined);
});

test('a question takes no words of one\'s own only where it says exactly that', () => {
    const { s, say } = setup();
    const asked = (only) => ({ question: 'Run it?', header: '', multi: false, only, options: [{ label: 'Yes', description: '' }] });
    say(START, READY, { kind: 'question', seq: 1, id: 'q', at: 1, tool: '', state: 'open', questions: [true, false, undefined, 'true', 1].map(asked) });
    assert.deepEqual(s.model.items.get('q').questions.map((q) => q.only), [true, false, false, false, false]);
});

test('a result changes its tool, and a tool sent again keeps it', () => {
    const { s, say } = setup();
    const tool = { kind: 'tool', seq: 1, id: 't', at: 1, name: 'Edit', input: {}, state: 'running' };
    say(START, READY, tool, { kind: 'result', seq: 2, id: 't', state: 'done', text: 'ok', patch: [{ oldStart: 1, newStart: 1, lines: ['+a', 3] }], cut: true });
    say({ ...tool, seq: 3, state: 'done' });
    const t = s.model.items.get('t');
    assert.deepEqual([t.state, t.text, t.patch, t.resultCut], ['done', 'ok', [{ oldStart: 1, newStart: 1, lines: ['+a'] }], true]);
});

test('a lost stream goes on from what came whole: never from the middle of its history', () => {
    const { s, say, swsp, timers } = setup();
    say(START, msg(5, 'a', '1'));
    s.onReset(1, 'unavailable');
    timers.shift().fn();
    assert.equal(swsp.opened[1].from, undefined, 'asked to go on from a history it had half of');
    say(START, msg(5, 'a', '1'), msg(3, 'b', '2'), READY, msg(6, 'c', '3'));
    s.onReset(2, 'unavailable');
    timers.shift().fn();
    assert.deepEqual(swsp.opened[2].from, { epoch: START.epoch, seq: 6 });
    say({ ...START, resumed: true }, msg(8, 'b', 'changed'));
    // Lost again before ready: what came is not all that changed.
    s.onReset(3, 'unavailable');
    timers.shift().fn();
    assert.deepEqual(swsp.opened[3].from, { epoch: START.epoch, seq: 6 });
    say({ ...START, resumed: true }, msg(7, 'a', 'new'), msg(8, 'b', 'changed'), READY);
    assert.deepEqual([...s.model.items.values()].map((i) => i.text), ['new', 'changed', '3']);
    // A new epoch drops everything held.
    say({ ...START, epoch: 'fedcba9876543210' }, msg(1, 'z', 'z'), READY);
    assert.deepEqual([...s.model.items.keys()], ['z']);
    // The next connection goes on the same way.
    const next = new FakeChannel();
    s.disconnect();
    s.connect(next);
    assert.deepEqual(next.opened[0].from, { epoch: 'fedcba9876543210', seq: 1 });
});

test('cut in the middle of the first reading, which comes in no order of seq, it has every item once', () => {
    const { s, say, swsp, timers, seen } = setup();
    const all = [msg(9, 'a', '1'), msg(2, 'b', '2'), msg(7, 'c', '3'), msg(4, 'd', '4')];
    say(START, ...all.slice(0, 2));
    s.onReset(1, 'unavailable');
    timers.shift().fn();
    assert.equal('from' in swsp.opened[1], false);
    const before = seen.length;
    say(START, ...all, READY);
    assert.equal(seen[before], 'reset', 'what came of the first time was not dropped');
    assert.deepEqual([...s.model.items.keys()], ['a', 'b', 'c', 'd']);
    assert.equal(seen.slice(before).filter((w) => w.fresh === true).length, 4);
    // The connection itself gone, the same.
    say({ ...START, epoch: 'fedcba9876543210' }, all[0]);
    const next = new FakeChannel();
    s.disconnect();
    s.connect(next);
    assert.equal('from' in next.opened[0], false);
});

test('waits are longer each time, and over once the session is there again', () => {
    const { s, say, timers, swsp } = setup();
    for (const ms of [500, 1000, 2000]) {
        s.onReset(swsp.next - 1, 'unavailable');
        assert.equal(timers[0].ms, ms);
        timers.shift().fn();
    }
    say(START, READY);
    s.onReset(swsp.next - 1, 'unavailable');
    assert.equal(timers[0].ms, AGENT.retry);
});

test('refused or ended, it is not asked for again', () => {
    const a = setup();
    a.s.onReset(1, 'not_found');
    assert.deepEqual([a.timers.length, a.seen.at(-1)], [0, 'gone']);
    const b = setup();
    b.say(START, READY, msg(1, 'a', '1'));
    b.bytes(new Uint8Array(0), FLAG_FIN);
    assert.equal(b.timers.length, 0);
    assert.equal(b.s.model.items.size, 1);
    const c = setup();
    c.s.onFrame({ streamId: 1, flags: FLAG_SYN, payload: enc({ v: 1 }).buffer });
    assert.equal(c.s.owns(1), true);
});

test('a session that ended leaves what it said', () => {
    const { s, say } = setup();
    say(START, READY, msg(1, 'a', '1'), { kind: 'state', seq: 2, status: 'busy' });
    say({ ...START, epoch: 'aaaaaaaaaaaaaaaa', session: null }, READY);
    assert.deepEqual([s.model.session, s.model.state, s.model.items.size], [null, null, 1]);
});

test('an action gets an id and one outcome; a broken stream says unknown and sends nothing again', async () => {
    const { s, say, swsp, timers } = setup();
    assert.deepEqual(await s.act({ do: 'send', text: 'x' }), { ok: false, code: 'unsupported' });
    say(START, READY);
    const sent = () => new TextDecoder().decode(swsp.dats.at(-1));
    const one = s.act({ do: 'send', text: 'é', id: 'mine' });
    const id = JSON.parse(sent()).id;
    assert.deepEqual(JSON.parse(sent()), { do: 'send', text: 'é', id, epoch: START.epoch });
    let told = null;
    void s.act({ do: 'send', text: 'x' }, (n) => { told = n; });
    assert.equal(told, JSON.parse(sent()).id, 'the caller was told another id than went out');
    assert.notEqual(told, id);
    assert.match(id, /^[A-Za-z0-9_.:-]{1,64}$/);
    assert.notEqual(id, 'mine');
    assert.ok(sent().endsWith('\n'));
    say({ kind: 'outcome', re: 'other', ok: true }, { kind: 'outcome', re: id, ok: false, code: 'gone' });
    assert.deepEqual(await one, { ok: false, code: 'gone' });
    assert.deepEqual(await s.act({ do: 'interrupt' }), { ok: false, code: 'unsupported' });
    assert.deepEqual(await s.act({ do: 'send', text: 'x'.repeat(AGENT.action) }), { ok: false, code: 'invalid' });
    const two = s.act({ do: 'send', text: '2' });
    const n = swsp.dats.length;
    s.onReset(1, 'unavailable');
    assert.deepEqual(await two, { ok: false, code: 'unknown' });
    timers.shift().fn();
    say({ ...START, resumed: true }, READY);
    assert.equal(swsp.dats.length, n, 'an action was sent again');
    // Large ones go in frames the channel takes.
    void s.act({ do: 'send', text: 'y'.repeat(40000) });
    assert.ok(swsp.dats.slice(n).every((d) => d.byteLength <= 16384));
});

test('a session that gives way to another leaves no action waiting', async () => {
    const { s, say } = setup();
    say({ ...START, can: ['send'] }, READY);
    const one = s.act({ do: 'send', text: 'x' });
    say({ ...START, epoch: 'bbbbbbbbbbbbbbbb' }, READY);
    assert.deepEqual(await one, { ok: false, code: 'unknown' });
});

test('commands are names and words, or not there', () => {
    const { s, say } = setup();
    say(START, READY, { kind: 'commands', seq: 1, commands: [null, 'x', { name: 3 }, { name: '' }, { name: 'a', description: {}, html: '<b>' }, { name: 'b', description: 'B' }] });
    assert.deepEqual(s.model.commands, [{ name: 'a', description: '' }, { name: 'b', description: 'B' }]);
    say({ kind: 'commands', seq: 2, commands: 'x' });
    assert.deepEqual(s.model.commands, []);
});

test('the models and modes the session takes are held whole, and replaced whole', () => {
    const { s, say } = setup();
    say(START, READY);
    assert.equal(s.model.choices, null);
    const opus = { name: 'opus', label: 'Opus' };
    say({ kind: 'choices', seq: 1, models: [opus, null, { name: 'x' }, { name: '', label: 'y' }, { name: 'sonnet', label: 'Sonnet', html: '<b>' }], modes: [{ name: 'plan', label: 'plan' }] });
    assert.deepEqual(s.model.choices, { models: [opus, { name: 'sonnet', label: 'Sonnet' }], modes: [{ name: 'plan', label: 'plan' }] });
    say({ kind: 'commands', seq: 2, commands: [{ name: 'compact', description: 'C' }] }, { kind: 'choices', seq: 3, models: [opus], modes: 'x' });
    assert.deepEqual(s.model.choices, { models: [opus], modes: [] });
    assert.deepEqual(s.model.commands, [{ name: 'compact', description: 'C' }]);
    // Another session's start drops them; one that comes back keeps them.
    say({ ...START, resumed: true }, READY);
    assert.deepEqual([s.model.choices.models, s.model.commands.length], [[opus], 1]);
    say({ ...START, epoch: 'cccccccccccccccc' }, READY);
    assert.deepEqual([s.model.choices, s.model.commands], [null, []]);
});

test('asking: waited for, and nothing here shows what', () => {
    const { s, say } = setup();
    say(START, READY, { kind: 'state', seq: 1, status: 'waiting', waiting_for: 'permission' });
    assert.equal(s.model.asking, true);
    const q = { kind: 'approval', seq: 2, id: 'p', at: 1, tool: 't', name: 'Bash', input: {}, state: 'open', choices: [] };
    say(q);
    assert.equal(s.model.asking, false);
    say({ ...q, seq: 3, state: 'allowed' });
    assert.equal(s.model.asking, true);
    say({ kind: 'state', seq: 4, status: 'busy' });
    assert.equal(s.model.asking, false);
});

test('the oldest items are dropped past the most held', () => {
    const { s, say, seen } = setup();
    const n = AGENT.items + AGENT.spare;
    say(START, ...Array.from({ length: n }, (_, i) => msg(i + 1, `m${i}`, 'x')), READY);
    assert.equal(s.model.items.size, n);
    say(msg(n + 1, 'last', 'x'));
    assert.equal(s.model.items.size, AGENT.items);
    assert.equal(seen.at(-1).gone.size, AGENT.spare + 1);
    assert.equal(s.model.cut, true);
});

test('a tool in a line', () => {
    assert.equal(toolLabel({ name: 'Edit', input: { file_path: '/w/a/b.ts' } }, '/w'), 'Edited a/b.ts');
    assert.equal(toolLabel({ name: 'Read', input: { file_path: '/wx/b.ts' } }, '/w'), 'Read /wx/b.ts');
    assert.equal(toolLabel({ name: 'Bash', input: { command: 'a\n\tb' } }), 'Ran a b');
    assert.equal(toolLabel({ name: 'mcp__x__y', input: { n: 1, q: 'hello' } }), 'mcp__x__y: hello');
    for (const input of [null, 3, 'x', [], { file_path: 7 }]) for (const name of ['Bash', 'Edit', 'Read', 'Grep', 'Agent', 'WebFetch', 'x']) assert.equal(typeof toolLabel({ name, input }), 'string');
    assert.equal(oneLine('x'.repeat(500)).length, 201);
});

test('a run of calls in a line: what changed first, and a file counted once', () => {
    const call = (name, input = {}) => ({ name, input });
    assert.equal(runLabel([call('Bash', { command: 'ls' })]), 'Ran ls');
    assert.equal(runLabel([call('Read'), call('Read'), call('Grep')]), 'Read 2 files, searched once');
    assert.equal(runLabel([call('Glob'), call('Grep')]), 'Searched 2 times');
    assert.equal(runLabel([call('Read', { file_path: '/a' }), call('Edit', { file_path: '/a' }), call('Edit', { file_path: '/a' }), call('Write', { file_path: '/b' }), call('Bash'), call('Bash')]),
        'Edited 2 files, ran 2 commands, read 1 file');
    assert.equal(runLabel([call('Read'), call('WebFetch'), call('mcp__x__y'), call('TodoWrite')]), 'Read 1 file and 1 page, used 2 other tools');
});

test('how long, as a clock', () => {
    assert.deepEqual([0, 999, 42_000, 61_500, 3_599_999, 3_600_000, 36_061_000].map(clock), ['0:00', '0:00', '0:42', '1:01', '59:59', '1:00:00', '10:01:01']);
});

test('the step now: the agent\'s thought, else the call it made last, never a subagent\'s', () => {
    const m = new AgentModel();
    const call = (id, state, more = {}) => m.take({ kind: 'tool', id, name: 'Bash', input: {}, state, ...more });
    const now = () => m.step?.id ?? null;
    assert.equal(now(), null);
    call('a', 'running');
    call('b', 'writing');
    call('c', 'running', { agent: 'a' });
    assert.equal(now(), 'b');
    m.take({ kind: 'result', id: 'b', state: 'failed', text: '' });
    assert.equal(now(), 'a');
    m.take({ kind: 'message', id: 't', role: 'thinking', text: '', done: false });
    assert.equal(now(), 't');
    m.take({ kind: 'message', id: 't', role: 'thinking', text: 'hm', done: true });
    assert.equal(now(), 'a');
    m.take({ kind: 'state', status: 'idle' });
    assert.equal(now(), null, 'an idle session runs nothing');
    call('d', 'running');
    m.expire();
    assert.equal(now(), null);
});

test('the user\'s message ends the calls of the conversation, a subagent\'s run on; idle ends those of one not in the background', () => {
    const m = new AgentModel();
    const call = (id, more = {}) => m.take({ kind: 'tool', id, name: 'Bash', input: {}, state: 'running', ...more });
    call('front');
    call('f1', { agent: 'front' });
    call('back');
    m.take({ kind: 'result', id: 'back', state: 'done', text: 'Started.' });
    call('b1', { agent: 'back' });
    call('own');
    m.take({ kind: 'message', id: 'b2', role: 'assistant', text: '', done: false, agent: 'back' });
    m.take({ kind: 'message', id: 'u', role: 'user', text: 'Go on' });
    assert.deepEqual([[...m.running], [...m.writing]], [['f1', 'b1'], ['b2']]);
    m.take({ kind: 'state', status: 'idle' });
    assert.deepEqual([[...m.running], [...m.writing]], [['b1'], ['b2']]);
});

test('what hides or reorders text is seen', () => {
    assert.equal(shownText('rm \u202e fdp.\u200b\x1b[31m\r\nx\ty'), 'rm \ufffd fdp.\ufffd\ufffd[31m\nx\ty');
    // Joiners are spelling in words, and hide in a command.
    assert.equal(shownText('a\u200cb\u200dc'), 'a\ufffdb\ufffdc');
    assert.equal(proseText('a\u200cb\u200dc\u200b\u202e'), 'a\u200cb\u200dc\ufffd\ufffd');
    assert.equal(toolLabel({ name: 'Bash', input: { command: 'rm -rf x', description: 'List files' } }), 'Ran rm -rf x');
});

test('a change: its patch, or what it was asked to do', () => {
    const patch = [{ lines: [' a', '-b', '+c', '+d'] }, { lines: ['+e'] }];
    assert.deepEqual(diffCounts(diffRows({ name: 'Edit', input: {}, patch })), { added: 3, removed: 1 });
    assert.deepEqual(diffRows({ name: 'Edit', input: { old_string: 'a\nb\nc', new_string: 'a\nx\nc' }, patch: null }), [[' ', 'a'], ['-', 'b'], ['+', 'x'], [' ', 'c']]);
    assert.deepEqual(diffRows({ name: 'Write', input: { content: 'a\nb\n' }, patch: null }), [['+', 'a'], ['+', 'b']]);
    assert.deepEqual(diffRows({ name: 'Edit', input: null, patch: null }), []);
});

test('every argument is in the text but those shown another way', () => {
    assert.equal(inputText({ command: 'ls', run_in_background: true, x: { y: 1 } }, ['command']), 'run_in_background: true\nx: {\n  "y": 1\n}');
});

test('the layout: none without a session, both only with room, the terminal while it asks there', () => {
    const on = { present: true, choice: 'agent', width: 400, asking: false };
    assert.equal(layoutNow({ ...on, present: false }), null);
    assert.equal(layoutNow(on), 'agent');
    assert.equal(layoutNow({ ...on, asking: true }), 'asking');
    assert.equal(layoutNow({ ...on, choice: 'both' }), 'agent');
    assert.equal(layoutNow({ ...on, choice: 'both', width: 1200, asking: true }), 'both');
    assert.equal(layoutNow({ ...on, choice: 'terminal', asking: true }), 'terminal');
});

// A session as a page holds it: the events in order, and the mark after each.
function marks(can, events) {
    const model = new AgentModel();
    const mark = new TurnMark();
    const session = { agent: 'claude-code', version: '1', id: 's', cwd: '/' };
    model.take({ kind: 'start', epoch: 'e', resumed: false, can, session });
    return events.map((e) => {
        if (e === 'ready') model.take({ kind: 'ready' });
        else if (e === 'end') model.take({ kind: 'start', epoch: 'e', resumed: false, can: [], session: null });
        else if (e === 'again') model.take({ kind: 'start', epoch: 'e', resumed: true, can, session });
        else if (typeof e === 'string') model.take({ kind: 'state', seq: 1, status: e, ...(e === 'waiting' ? { waiting_for: 'permission' } : {}) });
        else model.take({ kind: 'state', seq: 1, ...e });
        return mark.next({ model, whole: true, ended: false });
    });
}

test('the mark: the owner\'s page is called when the agent waits, and told a turn it saw is done', () => {
    assert.deepEqual(marks(['send', 'decide'], ['ready', 'idle', 'busy', 'waiting', 'busy', 'idle', 'busy']),
        ['none', 'idle', 'working', 'blocked', 'working', 'done', 'working']);
});

test('the mark: a guest\'s page is never called for what the agent asks the owner', () => {
    // The engine leaves decide out of a guest's `can`; without it waiting is only work going on.
    const guest = marks(['send', 'queue'], ['ready', 'busy', 'waiting', 'idle']);
    assert.deepEqual(guest, ['none', 'working', 'working', 'done']);
    assert.ok(!marks([], ['ready', 'waiting']).includes('blocked'));
});

test('the mark: nothing is done that this page did not see at work, nor while messages wait', () => {
    // History told before ready is not a turn ending now.
    assert.deepEqual(marks(['decide'], ['busy', 'idle', 'ready']), ['none', 'none', 'idle']);
    assert.deepEqual(marks(['decide'], ['ready', 'busy', { status: 'idle', queue: [{ id: 'a', text: 'next' }] }, 'idle']),
        ['none', 'working', 'working', 'done']);
    // A session that ended says nothing, and the next one starts clean.
    assert.deepEqual(marks(['decide'], ['ready', 'busy', 'end', 'ready']), ['none', 'working', 'none', 'none']);
});

test('the mark: holds its last word while the stream is not whole', () => {
    const model = new AgentModel();
    const mark = new TurnMark();
    model.take({ kind: 'start', epoch: 'e', resumed: false, can: ['decide'], session: { agent: 'a', version: '1', id: 's', cwd: '/' } });
    model.take({ kind: 'ready' });
    model.take({ kind: 'state', seq: 1, status: 'waiting', waiting_for: 'permission' });
    assert.equal(mark.next({ model, whole: true, ended: false }), 'blocked');
    model.take({ kind: 'state', seq: 2, status: 'idle' });
    assert.equal(mark.next({ model, whole: false, ended: false }), 'blocked');
    assert.equal(mark.next({ model, whole: true, ended: false }), 'done');
    assert.equal(mark.next({ model, whole: true, ended: true }), 'none');
});

test('the mark carries a fixed word only, and the agent\'s goes before the program\'s', () => {
    const words = ['none', 'idle', 'working', 'blocked', 'done'];
    const model = new AgentModel();
    const mark = new TurnMark();
    model.take({ kind: 'start', epoch: 'e', resumed: false, can: ['decide'], session: { agent: 'SECRET', version: 'SECRET', id: 'SECRET', cwd: '/SECRET' } });
    model.take({ kind: 'ready' });
    model.take({ kind: 'approval', seq: 1, id: 'p', at: 1, tool: 't', name: 'Bash', input: { command: 'SECRET' }, reason: 'SECRET', state: 'open', choices: ['allow', 'deny'] });
    model.take({ kind: 'state', seq: 2, status: 'waiting', waiting_for: 'SECRET', model: 'SECRET', mode: 'SECRET' });
    assert.ok(words.includes(mark.next({ model, whole: true, ended: false })));
    assert.equal(shownStatus('error', 'blocked'), 'blocked');
    assert.equal(shownStatus('working', 'none'), 'working');
    // Anything but a status word from the view changes nothing.
    assert.equal(shownStatus('working', 'SECRET'), 'working');
    assert.equal(shownStatus('none', undefined), 'none');
});

const SUB = { endpoint: 'https://web.push.apple.com/abc', p256dh: 'B'.repeat(87), auth: 'A'.repeat(22), key: 'K'.repeat(43) };

test('the machine is given the browser\'s subscription once each time the stream opens, with no epoch', () => {
    const { s, say, swsp, timers } = setup();
    const lines = () => swsp.dats.map((d) => JSON.parse(new TextDecoder().decode(d)));
    s.push(SUB);
    assert.equal(swsp.dats.length, 0, 'sent before the stream was whole');
    // No session there: the engine says start and ready all the same.
    say({ ...START, can: [], session: undefined }, READY);
    assert.equal(lines().length, 1);
    const { id, ...rest } = lines()[0];
    assert.deepEqual(rest, { do: 'push', ...SUB });
    assert.match(id, /^[0-9a-f]{16}$/);
    // Another session on the same stream: not again.
    say(START, READY);
    s.push(SUB);
    assert.equal(lines().length, 1, 'given twice on one stream');
    // Its outcome is nobody's: nothing waits for it.
    say({ kind: 'outcome', re: id, ok: false, code: 'unsupported' });
    // A stream opened again: given again, which heals a machine that lost it.
    s.onReset(s.s.id, 'unavailable');
    timers.shift().fn();
    say({ ...START, resumed: false }, READY);
    assert.equal(lines().length, 2);
    assert.equal(lines()[1].do, 'push');
    assert.notEqual(lines()[1].id, id);
    // A new key for the same browser is given at once.
    s.push({ ...SUB, key: 'L'.repeat(43) });
    assert.equal(lines().at(-1).key, 'L'.repeat(43));
});

test('unpush tells the machine now, or not at all, and nothing is given after it', () => {
    const { s, say, swsp, timers } = setup();
    const lines = () => swsp.dats.map((d) => JSON.parse(new TextDecoder().decode(d)));
    s.push(SUB);
    s.unpush(SUB.endpoint);
    say(START, READY);
    assert.equal(lines().length, 0, 'a subscription that was taken back was given');
    s.push(SUB);
    s.unpush(SUB.endpoint);
    const { id, ...rest } = lines().at(-1);
    assert.deepEqual(rest, { do: 'unpush', endpoint: SUB.endpoint });
    assert.ok(typeof id === 'string');
    const n = lines().length;
    s.onReset(s.s.id, 'unavailable');
    timers.shift().fn();
    say({ ...START, resumed: false }, READY);
    assert.equal(lines().length, n, 'given again after it was taken back');
});

// The model and what working() says after each event: the session and its history taken first.
function workings(events, { expecting = () => false, whole = true, ended = false } = {}) {
    const model = new AgentModel();
    model.take({ kind: 'start', epoch: 'e', resumed: false, can: ['send'], session: { agent: 'claude-code', version: '1', id: 's', cwd: '/' } });
    model.take({ kind: 'ready' });
    model.take({ kind: 'state', status: 'idle' });
    return events.map((e, i) => {
        model.take(e);
        return working({ model, whole, ended, expecting: expecting(i) });
    });
}

const st = (status, more = {}) => ({ kind: 'state', status, ...more });
const said = (id, role, done, text = 'x') => ({ kind: 'message', id, role, text, done });

test('working: from the turn\'s start to its first words, again in a pause, never while words are written, asked or idle', () => {
    assert.deepEqual(workings([
        said('u', 'user', true),
        st('busy'),
        said('t', 'thinking', false),
        { kind: 'delta', id: 't', text: 'more' },
        said('t', 'thinking', true),
        said('a', 'assistant', false),
        said('a', 'assistant', true),
        { kind: 'tool', id: 'c', name: 'Bash', input: undefined, state: 'writing' },
        { kind: 'tool', id: 'c', name: 'Bash', input: { command: 'ls' }, state: 'running' },
        { kind: 'result', id: 'c', state: 'done', text: '' },
        { kind: 'approval', id: 'p', tool: 'c2', name: 'Bash', input: {}, state: 'open', choices: ['allow'] },
        st('waiting', { waiting_for: 'permission' }),
        { kind: 'approval', id: 'p', tool: 'c2', name: 'Bash', input: {}, state: 'allowed', choices: ['allow'] },
        st('busy'),
        st('waiting', { waiting_for: 'input' }),
        st('busy'),
        { ...said('s', 'assistant', false), agent: 'c' },
        said('b', 'assistant', false),
        st('idle'),
    ]), [false, true, true, true, true, false, true, true, true, true, false, false, false, true, false, true, true, false, false]);
});

test('a question is the same card whether or not the engine says that only its options answer it', () => {
    const card = (more) => ({
        kind: 'question', seq: 1, id: 'q', at: 1, tool: 't', state: 'open',
        questions: [{ question: 'Go on?', header: '', multi: false, ...more, options: [{ label: 'Yes', description: '' }, { label: 'No', description: 'stop' }] }],
    });
    for (const more of [{}, { only: true }]) {
        const { s, say } = setup();
        say(START, READY, card(more));
        const [q] = s.model.items.get('q').questions;
        assert.deepEqual([q.question, q.multi, q.options], ['Go on?', false, [{ label: 'Yes', description: '' }, { label: 'No', description: 'stop' }]]);
        assert.ok(s.model.open.has('q'));
    }
});

test('working: a message this page sent and the session took shows it before the session says busy', () => {
    assert.deepEqual(workings([st('idle'), said('u', 'user', true), st('busy')], { expecting: (i) => i < 2 }), [true, true, true]);
    // Not over an ended session, a lost stream, or a question the agent asks.
    assert.deepEqual(workings([st('idle')], { expecting: () => true, ended: true }), [false]);
    assert.deepEqual(workings([st('busy')], { whole: false }), [false]);
    assert.deepEqual(workings([{ kind: 'question', id: 'q', tool: 'x', state: 'open', questions: [] }, st('busy')]), [false, false]);
});

test('working: what a stopped turn left being written is let go once the session is idle', () => {
    assert.deepEqual(workings([st('busy'), said('a', 'assistant', false), st('idle'), st('busy')]), [true, false, false, true]);
    // Started again: nothing of the last session is being written.
    const model = new AgentModel();
    const session = { agent: 'claude-code', version: '1', id: 's', cwd: '/' };
    model.take({ kind: 'start', epoch: 'e', resumed: false, can: [], session });
    model.take(said('a', 'assistant', false));
    model.take({ kind: 'start', epoch: 'f', resumed: false, can: [], session });
    assert.equal(model.writing.size, 0);
});

// A multiplexer's panes: a session each, by key. The terminal's own reading follows the focus.
const KEYS = ['a', 'b', 'c'].map((c) => c.repeat(16));
const of = (n, over = {}) => ({ ...START, epoch: String(n).repeat(16), session: { ...START.session, id: `s${n}`, key: KEYS[n] }, ...over });
const RESUMED = (n) => of(n, { resumed: true });
const last = (swsp) => swsp.opened.at(-1);

test('a session stays shown as the focus moves: read by its key, from where it was, with nothing lost', () => {
    const { s, say, swsp, seen } = setup();
    say(of(0), msg(1, 'm', 'of a'), READY);
    s.stay(true);
    assert.equal(swsp.opened.length, 1, 'read anew though it is the one in focus');
    seen.length = 0;
    say(of(1), msg(1, 'm', 'of b'), READY);
    assert.deepEqual(last(swsp), { type: 'agent', resource: 'trm_x', v: 1, session: KEYS[0], from: { epoch: '0'.repeat(16), seq: 1 } });
    assert.deepEqual([seen, s.live, s.model.items.get('m').text], [[], true, 'of a']);
    say(RESUMED(0), READY);
    assert.equal(s.key, KEYS[0]);
    s.stay(false);
    assert.equal('session' in last(swsp), false);
    say(of(1), msg(1, 'm', 'of b'), READY);
    assert.deepEqual([s.key, s.model.items.get('m').text], [KEYS[1], 'of b']);
    say(of(2), READY);
    assert.equal(s.key, KEYS[2], 'it no longer follows');
});

test('the focus on a pane with no agent leaves the session that stays', () => {
    const { s, say, swsp } = setup();
    say(of(0), READY);
    s.stay(true);
    say(of(0, { session: null }), READY);
    assert.equal(last(swsp).session, KEYS[0]);
});

test('an engine that names no key is followed as ever', () => {
    const { s, say, swsp } = setup();
    say(START, READY);
    s.stay(true);
    say({ ...START, epoch: 'f'.repeat(16), session: { ...START.session, id: 'y' } }, READY);
    assert.deepEqual([swsp.opened.length, s.model.session.id], [1, 'y']);
});

test('a session opened by its key: the terminal\'s own reading where it is the one in focus, else its own', () => {
    for (const focused of [0, 1]) {
        const swsp = new FakeChannel();
        const { s, say } = setup();
        s.disconnect();
        s.show(KEYS[0]);
        s.connect(swsp);
        assert.equal('session' in swsp.opened[0], false);
        say(of(focused), READY);
        assert.deepEqual(swsp.opened.slice(1).map((o) => o.session), focused === 0 ? [] : [KEYS[0]]);
    }
    const { s, say, swsp } = setup();
    say(of(0), READY);
    s.show(KEYS[1]);
    assert.deepEqual(last(swsp), { type: 'agent', resource: 'trm_x', v: 1, session: KEYS[1] });
});

test('a key the engine does not know: with nothing shown the page follows the focus', () => {
    const { s, say, swsp } = setup();
    s.show(KEYS[2]);
    s.onReset(s.s.id, 'not_found');
    assert.equal('session' in last(swsp), false);
    say(of(1), READY);
    assert.equal(s.key, KEYS[1]);
});

test('a session that ended while the page was away stays, ended; one with a new key goes on', () => {
    const { s, say, seen } = setup();
    say(of(0), msg(1, 'm', 'of a'), READY);
    s.stay(true);
    say(of(1), READY);
    say(RESUMED(0), READY);
    const next = new FakeChannel();
    s.connect(next);
    s.onReset(s.s.id, 'not_found');
    say(of(0, { session: { ...START.session, id: 's0', key: KEYS[2] } }), READY);
    assert.equal(s.key, KEYS[2], 'an engine that started anew ended it');
    say(of(1), READY);
    s.onReset(s.s.id, 'not_found');
    seen.length = 0;
    say(of(1), READY);
    assert.deepEqual([seen, s.s], [['end'], null]);
    s.stay(false);
    assert.equal('session' in last(next), false);
});

// Planted: a frame of the reading before, on its way as the next one opened.
test('nothing of the reading before is taken for the one after it', () => {
    const { s, say } = setup();
    say(of(0), READY);
    const was = s.s.id;
    s.show(KEYS[1]);
    const b = enc(`${JSON.stringify(of(0))}\n`);
    s.onFrame({ streamId: was, flags: FLAG_DAT, payload: b.buffer });
    assert.equal(s.owns(was), false);
    say(of(1), READY);
    assert.equal(s.key, KEYS[1]);
});

// Planted: a press meant for the session that was in sight.
test('an action is refused between two sessions, and one on its way is not known to have come', async () => {
    const { s, say, swsp } = setup();
    say(of(0), READY);
    const before = s.act({ do: 'send', text: 'x' });
    s.show(KEYS[1]);
    assert.deepEqual([await before, await s.act({ do: 'send', text: 'y' })], [{ ok: false, code: 'unknown' }, { ok: false, code: 'failed' }]);
    assert.equal(swsp.dats.length, 1);
});
