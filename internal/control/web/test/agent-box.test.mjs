// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    choices, cleanCommands, contextPercent, enterMeans, filterCommands, messageAction, messageText, modelName, outcomeOf,
    slashToken, tooLong,
} from '../agent-box.js';
import { plain } from '../paths.js';

const key = (o = {}) => ({ isComposing: false, keyCode: 13, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, repeat: false, ...o });

test('Enter: sends on a desktop, a new line on a phone, and never ends a composition by sending', () => {
    assert.equal(enterMeans(key(), false), 'send');
    assert.equal(enterMeans(key({ shiftKey: true }), false), 'line');
    assert.equal(enterMeans(key(), true), 'line');
    assert.equal(enterMeans(key({ metaKey: true }), true), 'send');
    assert.equal(enterMeans(key({ repeat: true }), false), 'none');
    for (const coarse of [true, false]) {
        assert.equal(enterMeans(key({ isComposing: true }), coarse), 'line');
        assert.equal(enterMeans(key({ keyCode: 229 }), coarse), 'line');
        assert.equal(enterMeans(key({ keyCode: 229, ctrlKey: true }), coarse), 'line');
    }
});

test('a message loses the blank lines around it and keeps its first indent', () => {
    assert.equal(messageText('\n  \n    if (x) {\n    }\n\n'), '    if (x) {\n    }');
    assert.equal(messageText(' \n\t '), '');
});

test('a message is queued where the session can queue, a known command is a command, a path is neither', () => {
    const all = new Set(['send', 'queue', 'command']);
    const commands = cleanCommands([{ name: 'compact' }, { name: '/review' }]);
    assert.deepEqual(messageAction('hello', all, commands), { do: 'queue', text: 'hello' });
    assert.deepEqual(messageAction('hello', new Set(['send']), commands), { do: 'send', text: 'hello' });
    assert.equal(messageAction('hello', new Set(['interrupt']), commands), null);
    assert.deepEqual(messageAction('/compact', all, commands), { do: 'command', name: 'compact' });
    assert.deepEqual(messageAction('/compact keep\nthe plan', all, commands), { do: 'command', name: 'compact', args: 'keep\nthe plan' });
    assert.deepEqual(messageAction('/review', all, commands), { do: 'command', name: '/review' });
    assert.deepEqual(messageAction('/compact', new Set(['queue']), commands), { do: 'queue', text: '/compact' });
    assert.deepEqual(messageAction('/home/u/x is gone', all, commands), { do: 'queue', text: '/home/u/x is gone' });
});

test('the limit counts the bytes of the line the engine gets', () => {
    assert.equal(tooLong({ do: 'queue', text: 'a'.repeat(250_000) }), false);
    assert.equal(tooLong({ do: 'queue', text: 'a'.repeat(262_144) }), true);
    assert.equal(tooLong({ do: 'queue', text: 'é'.repeat(140_000) }), true);
    assert.equal(tooLong({ do: 'queue', text: '\n'.repeat(140_000) }), true);
});

test('an answer that is no outcome counts as unknown, never as sent or refused', () => {
    assert.deepEqual(outcomeOf({ ok: true }), { ok: true, code: '' });
    assert.deepEqual(outcomeOf({ ok: false, code: 'busy' }), { ok: false, code: 'busy' });
    for (const o of [null, undefined, 'ok', {}, { ok: 1 }, { ok: 'true' }, { ok: false }, { ok: false, code: 'constructor' }, { ok: false, code: 'new' }]) assert.deepEqual(outcomeOf(o), { ok: false, code: 'unknown' });
});

test('commands: names that could pass for another are left out', () => {
    const got = cleanCommands([
        { name: 'clear', description: 'Start\nover\u202e now' }, { name: 'clear' }, { name: 'a b' }, { name: 'co\u200bmpact' },
        { name: '\u202etcapmoc' }, { name: '' }, { name: '//x' }, { name: 'x'.repeat(200) }, null, { name: 4 }, { name: 'mcp:do-it' },
    ]);
    assert.deepEqual(got, [{ name: 'clear', send: 'clear', description: 'Start over now' }, { name: 'mcp:do-it', send: 'mcp:do-it', description: '' }]);
    assert.deepEqual(cleanCommands('x'), []);
});

test('the list: the name under the caret, the best match first', () => {
    assert.equal(slashToken('/', 1), '');
    assert.equal(slashToken('/com', 4), 'com');
    assert.equal(slashToken('/com', 0), null);
    assert.equal(slashToken('/com x', 6), null);
    assert.equal(slashToken('a /com', 6), null);
    const c = cleanCommands(['recap', 'plugin:compact', 'compact-all', 'compact', 'clear'].map((name) => ({ name })));
    assert.deepEqual(filterCommands(c, 'COMPACT').map((x) => x.name), ['compact', 'compact-all', 'plugin:compact']);
    assert.deepEqual(filterCommands(c, 'ca').map((x) => x.name), ['recap']);
    assert.equal(filterCommands(c, '').length, 5);
});

test('models, modes and context as they are shown', () => {
    assert.deepEqual(modelName('claude-opus-5-5'), ['opus', 'Opus 5.5']);
    assert.deepEqual(modelName('claude-sonnet-5-20261001'), ['sonnet', 'Sonnet 5']);
    assert.deepEqual(modelName('my\u202emodel'), ['my\u202emodel', 'my model']);
    const given = {
        models: [{ name: 'opus', label: 'Opus' }, { name: 'sonnet', label: 'Sonnet' }, { name: 1, label: 'x' }, null],
        modes: [{ name: 'default', label: 'Default' }, { name: 'plan', label: 'Plan\u202e' }],
    };
    const m = choices('model', 'claude-code', 'claude-opus-5-5', given);
    assert.deepEqual([m.list[m.at], m.list.length, m.offered], [['opus', 'Opus 5.5', 'Opus 5.5'], 2, true]);
    const other = choices('mode', 'claude-code', 'bypassPermissions', given);
    assert.deepEqual([other.at, other.list[0][0], other.list.length], [0, 'bypassPermissions', 3]);
    assert.ok(!choices('mode', 'claude-code', 'default', given).list.some(([v]) => v === 'bypassPermissions'));
    assert.deepEqual(choices('mode', 'claude-code', 'default', null), { list: [['default', 'Ask before edits', 'Ask']], at: 0, offered: false });
    // Another agent's are shown as it calls them, though one is spelled as Claude's.
    assert.deepEqual(choices('model', 'pi', 'claude-opus-5-5', given).list[0], ['claude-opus-5-5', 'claude-opus-5-5', 'claude-opus-5-5']);
    assert.deepEqual(choices('mode', 'opencode', 'plan', null).list, [['plan', 'plan', 'plan']]);
    const two = { models: [], modes: ['Build', 'Plan'].map((name) => ({ name, label: name })) };
    assert.deepEqual(choices('mode', 'opencode', 'Plan', two), { list: [['Build', 'Build', 'Build'], ['Plan', 'Plan', 'Plan']], at: 1, offered: true });
    // Another agent's id, which its plugin quotes: what is cut off leaves the quote it begins with.
    assert.deepEqual(choices('mode', 'opencode', `“Plan${' '.repeat(80)}mine”`, two).list.map(([, label]) => label), ['“Plan', 'Build', 'Plan']);
    // From an engine or a plugin before those that let it be set.
    assert.deepEqual(choices('mode', 'opencode', 'Plan', { models: [], modes: [] }), { list: [['Plan', 'Plan', 'Plan']], at: 0, offered: false });
    assert.deepEqual(choices('mode', 'constructor', 'x'), { list: [['x', 'x', 'x']], at: 0, offered: false });
    assert.deepEqual(choices('mode', 'codex', undefined, { modes: 'x' }), { list: [], at: -1, offered: false });
    // Claude Code names its modes and gives no label but the name.
    const bare = { models: [], modes: ['default', 'acceptEdits', 'auto', 'odd'].map((name) => ({ name, label: name })) };
    assert.deepEqual(choices('mode', 'claude-code', 'acceptEdits', bare).list,
        [['default', 'Ask before edits', 'Ask'], ['acceptEdits', 'Accept edits', 'Edits'], ['auto', 'Auto', 'Auto'], ['odd', 'odd', 'odd']]);
    assert.equal(contextPercent({ used: 76000, max: 200000 }), 38);
    for (const c of [undefined, null, {}, { used: 1, max: 0 }, { used: '1', max: 2 }]) assert.equal(contextPercent(c), null);
    assert.equal(plain('a\u0000\nb\u2066c'), 'a b c');
});
