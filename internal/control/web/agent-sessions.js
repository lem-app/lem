// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The frame's end of a machine's "sessions" stream: the live agent sessions of the whole machine,
// for the dashboard's list. The stream is opened only when the dashboard asks (sessions_ask) and
// ended when it stops asking. What the engine passes on is what an agent and its tools chose to
// call things, so every member is checked and cleaned here, before it leaves for the dashboard,
// which does the same again. Nothing of it is stored or logged, and it goes to the dashboard only.

import { FLAG_FIN, FLAG_SYN } from './connection.js';
import { isSessionKey, sanitizeText } from './lem-wire.js';

// line: characters of one line, the engine's own most in bytes. every: the least time between two
// lists told to the dashboard, in ms.
export const SESSIONS = Object.freeze({ line: 64 << 10, rows: 64, title: 120, folder: 512, every: 300, retry: 2000, retryMax: 60000 });

const TERMINAL = /^trm_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const AGENTS = ['claude-code', 'opencode'];
const STATES = ['idle', 'working', 'blocked'];
const SHOWN_IN = 8;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// One line of plain text: a line end or a tab is a space, so two words stay two, and what cannot
// be seen, or turns the text around it, goes.
export function lineText(raw, most) {
    const spaced = raw.slice(0, 8 * most).replace(/[\t\n\r\v\f\u0085\u2028\u2029]/g, ' ');
    const clean = sanitizeText(spaced, 8 * most).replace(/\s+/g, ' ').trim();
    return sanitizeText(clean, most).trimEnd();
}

const isTerminal = (v) => typeof v === 'string' && TERMINAL.test(v);

// A row's session and the terminals that show it, none where it names neither; null for a row that is
// not as it should be.
function keyed({ session, terminal, terminals }) {
    if (session === undefined && terminals === undefined) return {};
    const ok = isSessionKey(session) && Array.isArray(terminals) && terminals.length <= SHOWN_IN
        && terminals[0] === terminal && terminals.every(isTerminal);
    return ok ? { session, terminals } : null;
}

// A line's list as the dashboard is told it, or null for a line that is none. A row that is not
// as it should be is left out alone: a later engine may say more than this page knows.
export function sessionList(line, every = false) {
    let v = null;
    try {
        v = JSON.parse(line);
    } catch (e) {
    }
    if (!isObject(v) || !Array.isArray(v.sessions) || typeof v.more !== 'boolean') return null;
    const sessions = [];
    let more = v.more;
    for (const r of v.sessions) {
        if (!isObject(r) || !isTerminal(r.terminal) || !STATES.includes(r.state)
            || typeof r.title !== 'string' || typeof r.folder !== 'string' || !Number.isSafeInteger(r.since) || r.since < 0) continue;
        const own = every ? keyed(r) : {};
        if (own === null) continue;
        if (sessions.length === SESSIONS.rows) {
            more = true;
            break;
        }
        sessions.push({ terminal: r.terminal, title: lineText(r.title, SESSIONS.title), folder: sanitizeText(r.folder, SESSIONS.folder), state: r.state, since: r.since, ...own });
    }
    const agents = Array.isArray(v.agents) ? AGENTS.filter((a) => v.agents.includes(a)) : [];
    return { sessions, more, ...(agents.length === 0 ? {} : { agents }) };
}

export class SessionsStream {
    constructor({ resource, post, later = (fn, ms) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t), now = () => performance.now() }) {
        this.resource = resource;
        this.post = post;
        this.later = later;
        this.cancel = cancel;
        this.now = now;
        this.on = false;
        this.panes = 'focused';
        // The engine of this connection does not know the choice.
        this.plain = false;
        this.swsp = null;
        this.s = null;
        this.retryMs = SESSIONS.retry;
        this.retryTimer = 0;
        this.next = null;
        this.toldAt = -Infinity;
        this.tellTimer = 0;
    }

    owns(id) { return this.s !== null && this.s.id === id; }

    // The dashboard asks for the list, or no longer does.
    want(on, panes = 'focused') {
        if (on === this.on && panes === this.panes) return;
        this.stop();
        this.on = on;
        this.panes = panes;
        this.open();
    }

    // The connection there is now.
    connect(swsp) {
        if (this.swsp === swsp) return;
        this.disconnect();
        this.swsp = swsp;
        this.open();
    }

    disconnect() {
        this.stop();
        this.plain = false;
        this.swsp = null;
    }

    stop() {
        this.cancel(this.retryTimer);
        this.retryTimer = 0;
        this.retryMs = SESSIONS.retry;
        const s = this.drop();
        if (s !== null) s.swsp.resetStream(s.id, 'cancelled', 'no longer asked for');
    }

    // Takes the stream down, and what was still to be told of it.
    drop() {
        const s = this.s;
        this.s = null;
        this.cancel(this.tellTimer);
        this.tellTimer = 0;
        this.next = null;
        if (s !== null) s.swsp.dropCredit(s.id);
        return s;
    }

    open() {
        this.retryTimer = 0;
        if (!this.on || this.swsp === null || this.s !== null) return;
        const swsp = this.swsp;
        const id = swsp.newStreamId();
        const every = this.panes === 'every' && !this.plain;
        this.s = { id, swsp, text: new TextDecoder(), line: '', every, answered: false };
        swsp.openCredit(id);
        // A channel that takes nothing more is ending, which comes as disconnect().
        if (!swsp.send(id, FLAG_SYN, JSON.stringify({ type: 'sessions', resource: this.resource(), v: 1, ...(every ? { panes: 'every' } : {}) }))) this.drop();
    }

    // cannot: no list on this connection. ended: not through this terminal any more. Nothing asks
    // again after either until there is another connection or the dashboard asks anew.
    finish(why) {
        this.drop();
        this.post({ v: 1, t: 'sessions', s: why });
    }

    onFrame(f) {
        const s = this.s;
        if (s === null || f.streamId !== s.id) return;
        s.answered = true;
        s.swsp.onArrived(f, true);
        if (!(f.flags & FLAG_SYN) && f.payload.byteLength > 0) {
            const parts = (s.line + s.text.decode(new Uint8Array(f.payload), { stream: true })).split('\n');
            s.line = parts.pop();
            // Each is the whole list: only the last matters.
            const last = parts.pop();
            const list = last === undefined ? undefined : last.length > SESSIONS.line ? null : sessionList(last, s.every);
            if (list === null || s.line.length > SESSIONS.line) {
                s.swsp.resetStream(s.id, 'cancelled', 'not a list');
                this.finish('cannot');
                return;
            }
            if (list !== undefined) {
                this.retryMs = SESSIONS.retry;
                this.tell(list);
            }
        }
        if (f.flags & FLAG_FIN) this.finish('ended');
    }

    onReset(id, code) {
        if (!this.owns(id)) return;
        if (code === 'unavailable') {
            // Busy, not refused.
            this.drop();
            this.retryTimer = this.later(() => this.open(), this.retryMs);
            this.retryMs = Math.min(this.retryMs * 2, SESSIONS.retryMax);
            return;
        }
        if (code === 'invalid_argument' && this.s.every && !this.s.answered) {
            this.plain = true;
            this.drop();
            this.open();
            return;
        }
        // Before the first list or after any: an older engine, one that refuses, or one whose
        // agent view was switched off. It has no list, which is not a list of none.
        this.finish('cannot');
    }

    tell(list) {
        this.next = list;
        if (this.tellTimer !== 0) return;
        const wait = SESSIONS.every - (this.now() - this.toldAt);
        if (wait <= 0) this.flush();
        else this.tellTimer = this.later(() => this.flush(), wait);
    }

    flush() {
        this.tellTimer = 0;
        this.toldAt = this.now();
        const list = this.next;
        this.next = null;
        this.post({ v: 1, t: 'sessions', s: 'list', ...list });
    }
}
