// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The web pages a terminal's programs ask to have opened: the rule for an address, and the frame's
// end of the stream that brings them. The engine holds the shared cases in internal/protocol/wire,
// the dashboard in its own tests.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, mock, test } from 'node:test';
import { FLAG_DAT, FLAG_FIN, FLAG_SYN } from '../connection.js';
import { openAddress, returnedAddress, validateFrameMessage } from '../lem-wire.js';
import { OPENS, OpenStream, openLine } from '../open-stream.js';
import { synOpen } from '../term.js';

const { cases, returns, backs } = JSON.parse(readFileSync(new URL('../../../../protocol/vectors/wire/open-ask.json', import.meta.url), 'utf8'));
const TERMINAL = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const ID = (n) => String(n).padStart(32, '0');
const enc = (s) => new TextEncoder().encode(s);
// The engine leaves a name under localhost to the page, which has no app for one.
const taken = (c) => c.ok && !c.host.endsWith('.localhost');

beforeEach(() => {
    mock.timers.reset();
    mock.timers.enable({ apis: ['setTimeout'] });
});

test('openAddress: the shared cases, each naming the host its vector says', () => {
    assert.ok(cases.length > 20);
    for (const c of cases) {
        const a = openAddress(c.url);
        assert.equal(a !== null, taken(c), c.id);
        if (a !== null) assert.equal(new URL(a.href).hostname, c.host, c.id);
    }
    for (const v of [undefined, null, 7, {}, ['https://a.example/']]) assert.equal(openAddress(v), null);
});

test('openAddress: what the browser would tidy into an address is none', () => {
    for (const s of ['https:///a.example/', 'https:a.example', 'https:/a.example/', 'https://@a.example/', 'https://:@a.example/', ' https://a.example/', 'https://a.exa\tmple/', 'https:\\\\a.example/']) {
        assert.notEqual(new URL(s).hostname, '', s);
        assert.equal(openAddress(s), null, s);
    }
    assert.equal(openAddress(`https://a.example/${'../'.repeat(3000)}`), null);
});

test('openAddress: a host the browser reads as another is none', () => {
    for (const [s, host] of [['http://2130706433:3000/', '127.0.0.1'], ['http://0x7f000001/', '127.0.0.1'], ['http://127.1/', '127.0.0.1'], ['http://0/', '0.0.0.0'], ['http://%6cocalhost/', 'localhost'],
        ['http://[::ffff:127.0.0.1]/', '[::ffff:7f00:1]'], ['https://ex%61mple.com/', 'example.com'], ['https://\uff45xample.com/', 'example.com'], ['https://exam\u00adple.com/', 'example.com'],
        ['https://bank\u3002example/', 'bank.example'], ['https://b\u0430nk.example/', 'xn--bnk-6cd.example']]) {
        assert.equal(new URL(s).hostname, host);
        assert.equal(openAddress(s), null, s);
    }
});

test('openAddress: what is shown is what the browser opens, in printable ASCII', () => {
    const href = (s) => openAddress(s)?.href;
    assert.equal(href('HTTPS://GitHub.com'), 'https://github.com/');
    assert.equal(href('https://a.example/\u202egnp.exe#\u2066x'), 'https://a.example/%E2%80%AEgnp.exe#%E2%81%A6x');
    // Within the bound as given, past it as the browser writes it.
    assert.equal(openAddress(`https://a.example/${'\u0430'.repeat(3000)}`), null);
    for (const c of cases.filter(taken)) {
        const h = href(c.url);
        assert.match(h, /^[\x21-\x7e]+$/, c.id);
        assert.equal(new URL(h).href, h, c.id);
        validateFrameMessage({ v: 1, t: 'open_ask', id: ID(1), url: h });
    }
});

test('openAddress: the machine itself over http is its own, and no other form of it is taken', () => {
    for (const s of ['http://localhost:3000/', 'http://LOCALHOST/', 'http://127.0.0.1:3000/a?b=c#d', 'http://127.9.9.9/', 'http://[::1]:80/', 'http://0.0.0.0:5173/']) {
        assert.equal(openAddress(s)?.local, true, s);
    }
    for (const s of ['https://localhost/', 'https://127.0.0.1:8443/', 'https://[::1]/', 'http://localhost./', 'http://a.localhost:3000/', 'https://a.b.LOCALHOST./',
        'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f01:2]:3000/', 'http://[::127.0.0.1]/', 'http://[::]/', 'http://[::ffff:7f00:1]/', 'http://[::ffff:a00:1]/', 'http://[::7f00:1]/', 'http://[::ffff:0:0]/']) {
        assert.equal(openAddress(s), null, s);
    }
    for (const s of ['https://localhost.example/', 'https://notlocalhost/', 'https://a.example/localhost', 'http://128.0.0.1/', 'http://[2001:db8::7f00:1]/']) {
        assert.equal(openAddress(s)?.local, false, s);
    }
});

test('openAddress: where a sign-in returns to on the machine, by the shared cases', () => {
    assert.ok(returns.length > 20 && backs.length > 10);
    for (const c of returns) {
        assert.equal(openAddress(c.url)?.back ?? '', c.at, c.id);
        if (c.at !== '') assert.equal(returnedAddress(c.at, `${c.at}?code=a`), `${c.at}?code=a`, c.id);
    }
    for (const c of backs) assert.equal(returnedAddress(returns[0].at, c.url), c.ok ? c.url : null, c.id);
    for (const v of [undefined, null, 7, {}, [returns[0].at]]) assert.equal(returnedAddress(returns[0].at, v), null);
});

test('openAddress: any other address that returns to the machine is refused, however it is written', () => {
    const back = 'http://localhost:1234/cb';
    const once = encodeURIComponent(back);
    const twice = encodeURIComponent(once);
    for (const v of [twice, encodeURIComponent('http://localhost/'), encodeURIComponent('HTTPS://LocalHost/'),
        encodeURIComponent('http://127.1:9/'), encodeURIComponent('http://u@localhost:1/'), encodeURIComponent('http://app.localhost/'), encodeURIComponent('http:/localhost:1/'), encodeURIComponent('http:\\\\localhost:1/'), '//localhost:1/', encodeURIComponent('//localhost:1/'), encodeURIComponent('/\\localhost:1/'), encodeURIComponent('\\\\localhost:1/')]) {
        assert.equal(openAddress(`https://id.example/authorize?client_id=a&redirect_uri=${v}&state=b`), null, v);
    }
    for (const v of [back, once, twice]) assert.equal(openAddress(`https://id.example/authorize#redirect_uri=${v}`), null, v);
    assert.equal(openAddress(`https://id.example/a?next=${encodeURIComponent(`https://b.example/?redirect_uri=${once}`)}`), null);
    // Encoded deeper than is read.
    let deep = back;
    for (let i = 0; i < 9; i++) deep = encodeURIComponent(deep);
    assert.equal(openAddress(`https://id.example/a?next=${deep}`), null);
    for (const v of [encodeURIComponent('https://app.example/cb'), 'localhost', encodeURIComponent('100% of it'), 'urn:ietf:wg:oauth:2.0:oob', encodeURIComponent('https://localhost.example/')]) {
        assert.notEqual(openAddress(`https://id.example/authorize?redirect_uri=${v}`), null, v);
    }
});

test('synOpen: only a boolean true in the reply offers the stream', () => {
    assert.equal(synOpen(enc('{"open":true}')), true);
    for (const s of ['{}', '{"open":1}', '{"open":"true"}', '{"open":false}', 'null', '[]', '', 'x']) assert.equal(synOpen(enc(s)), false, s);
});

test('openLine: an ask has the engine\'s id; anything else is none', () => {
    assert.deepEqual(openLine(`{"id":"${ID(1)}","url":"x"}`), { id: ID(1), url: 'x' });
    assert.deepEqual(openLine(`{"id":"${ID(1)}","returned":false}`), { id: ID(1), returned: false });
    for (const s of ['', 'x', 'null', '7', '[]', '{}', '{"id":1,"url":"x"}', '{"id":"1","url":"x"}', `{"id":"${'A'.repeat(32)}","url":"x"}`]) assert.equal(openLine(s), null, s);
});

function setup() {
    const log = { syn: [], sent: [], resets: [], posted: [] };
    let next = 1;
    const channel = () => ({
        newStreamId: () => next++,
        openCredit() {},
        dropCredit() {},
        onArrived() {},
        send(id, flags, payload) { log.syn.push([flags, JSON.parse(payload)]); return true; },
        async queueOnStream(s, id, frames) {
            for (const [flags, b] of frames) {
                assert.equal(flags, FLAG_DAT);
                log.sent.push(new TextDecoder().decode(b));
            }
            return true;
        },
        resetStream(id, code) { log.resets.push([id, code]); },
    });
    const o = new OpenStream({ resource: () => TERMINAL, post: (m) => { validateFrameMessage(m); log.posted.push(m); } });
    const swsp = channel();
    o.connect(swsp);
    const frame = (b, flags = FLAG_DAT) => o.onFrame({ streamId: o.s?.id, flags, payload: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
    frame(enc('{"v":1}'), FLAG_SYN);
    const ask = (n, url) => frame(enc(`${JSON.stringify({ id: ID(n), url })}\n`));
    const later = () => mock.timers.tick(OPENS.settleMs);
    const said = () => log.sent.splice(0).map((l) => { assert.ok(l.endsWith('\n')); return JSON.parse(l); });
    return { ...log, o, swsp, channel, frame, ask, later, said };
}

test('an ask is posted to the dashboard as the browser writes it, and each of its answers goes back', () => {
    const x = setup();
    assert.deepEqual(x.syn, [[FLAG_SYN, { type: 'open', resource: TERMINAL, v: 1 }]]);
    x.ask(1, 'HTTPS://A.example/\u202e');
    x.later();
    assert.deepEqual(x.posted, [{ v: 1, t: 'open_ask', id: ID(1), url: 'https://a.example/%E2%80%AE' }]);
    assert.deepEqual(x.said(), [], 'said before the dashboard did');
    x.o.answer(ID(1), 'shown');
    x.o.answer(ID(1), 'closed');
    assert.deepEqual(x.said(), [{ id: ID(1), state: 'shown' }, { id: ID(1), state: 'closed' }]);
    // Over: nothing more is said of it, nor of one never asked.
    x.o.answer(ID(1), 'closed');
    x.o.answer(ID(2), 'shown');
    assert.deepEqual(x.said(), []);
});

test('the frame alone: every address the shared cases refuse is refused here and never posted', () => {
    for (const c of cases) {
        const x = setup();
        x.ask(1, c.url);
        x.later();
        assert.equal(x.posted.length, taken(c) ? 1 : 0, c.id);
        assert.deepEqual(x.said(), taken(c) || c.url === '' ? [] : [{ id: ID(1), state: 'refused' }], c.id);
    }
});

test('asks without an answer are held to a bound', () => {
    const x = setup();
    for (let n = 0; n < 1000; n++) x.ask(n, 'https://a.example/');
    x.later();
    assert.equal(x.posted.length, OPENS.asks);
    assert.equal(x.said().filter((m) => m.state === 'refused').length, 1000 - OPENS.asks);
});

test('an ask may come in pieces, a character cut between them', () => {
    const x = setup();
    const b = enc(`${JSON.stringify({ id: ID(1), url: 'https://a.example/\u0431' })}\n${JSON.stringify({ id: ID(2), url: 'https://a.example/' })}\n`);
    for (const c of b) x.frame(Uint8Array.of(c));
    x.later();
    assert.deepEqual(x.posted.map((m) => m.id), [ID(1), ID(2)]);
});

test('what is no ask, or a line without an end, ends the stream', () => {
    for (const bad of ['{"id":"1","url":"https://a.example/"}\n', 'x\n', 'a'.repeat(OPENS.line + 1)]) {
        const x = setup();
        x.frame(enc(bad));
        x.later();
        assert.deepEqual(x.posted, []);
        assert.equal(x.resets.length, 1);
        assert.equal(x.o.owns(1), false);
    }
});

test('an answer to an ask of a stream that has ended goes to no other', () => {
    const x = setup();
    x.ask(1, 'https://a.example/');
    x.later();
    x.ask(2, 'https://a.example/');
    x.frame(new Uint8Array(0), FLAG_FIN);
    x.later();
    assert.equal(x.posted.length, 1, 'posted for a stream that has ended');
    x.o.connect(x.channel());
    x.o.answer(ID(1), 'closed');
    assert.deepEqual(x.said(), []);
    assert.equal(x.syn.length, 2);
});

test('an ask withdrawn as it arrives is never posted; one withdrawn later is taken back, and neither is answered', () => {
    const x = setup();
    x.ask(1, 'https://a.example/');
    x.ask(1, '');
    x.later();
    assert.deepEqual(x.posted, []);
    x.ask(2, 'https://a.example/');
    x.later();
    x.ask(2, '');
    // One the page does not have.
    x.ask(3, '');
    assert.deepEqual(x.posted.map((m) => [m.t, m.id]), [['open_ask', ID(2)], ['open_gone', ID(2)]]);
    x.o.answer(ID(2), 'closed');
    assert.deepEqual(x.said(), []);
});

const SIGN_IN = 'https://id.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback';
const ENDED = 'http://localhost:54545/callback?code=a';

// One the dashboard shows.
function signIn() {
    const x = setup();
    x.ask(1, SIGN_IN);
    x.later();
    x.o.answer(ID(1), 'shown');
    x.said();
    x.posted.length = 0;
    x.back = (returned, id = ID(1)) => x.frame(enc(`${JSON.stringify({ id, returned })}\n`));
    return x;
}

test('the address a sign-in ended on goes to the engine, one at a time, and what became of it to the dashboard', () => {
    const x = signIn();
    x.back(true);
    assert.deepEqual(x.posted, [], 'told of a return nobody made');
    x.o.giveBack(ID(1), ENDED);
    x.o.giveBack(ID(1), ENDED);
    assert.deepEqual(x.said(), [{ id: ID(1), return: ENDED }]);
    x.back(true, ID(2));
    x.back(false);
    x.back(true);
    assert.deepEqual(x.posted, [{ v: 1, t: 'open_returned', id: ID(1), ok: false }]);
    x.o.giveBack(ID(1), ENDED);
    assert.equal(x.said().length, 1, 'not tried again');
    x.o.answer(ID(1), 'closed');
    x.said();
    x.o.giveBack(ID(1), ENDED);
    assert.deepEqual(x.said(), [], 'given once it was over');
});

test('the frame alone: an address that is not the sign-in\'s, or of an ask that is none, goes nowhere', () => {
    for (const c of backs) {
        const x = signIn();
        x.o.giveBack(ID(1), c.url);
        assert.equal(x.said().length, c.ok ? 1 : 0, c.id);
    }
    const x = setup();
    x.ask(1, 'https://a.example/');
    x.later();
    x.o.answer(ID(1), 'shown');
    x.said();
    x.o.giveBack(ID(1), ENDED);
    x.o.giveBack(ID(2), ENDED);
    assert.deepEqual(x.said(), []);
});

test('a sign-in outlives its stream: its return and its end go to the next', () => {
    const x = signIn();
    x.frame(new Uint8Array(0), FLAG_FIN);
    x.o.giveBack(ID(1), ENDED);
    assert.deepEqual(x.posted, [{ v: 1, t: 'open_returned', id: ID(1), ok: false }], 'silent without a stream');
    x.o.answer(ID(1), 'shown');
    assert.deepEqual(x.said(), []);
    x.o.connect(x.channel());
    x.o.giveBack(ID(1), ENDED);
    x.o.answer(ID(1), 'closed');
    assert.deepEqual(x.said(), [{ id: ID(1), return: ENDED }, { id: ID(1), state: 'closed' }]);
});

test('a stream that ends with a return on its way takes the question with it', () => {
    const x = signIn();
    x.o.giveBack(ID(1), ENDED);
    x.frame(new Uint8Array(0), FLAG_FIN);
    assert.deepEqual(x.posted, [{ v: 1, t: 'open_gone', id: ID(1) }]);
});
