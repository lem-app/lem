// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The page's end of the "agent" stream: what a coding agent's session in this terminal says, as
// JSON objects a line, and the actions sent back the same way. The engine is the user's machine,
// but what it passes on is an agent's and its tools': every member is checked for its type here,
// and is text to whoever draws it. Nothing of it is stored, logged or posted to another window.

import { FLAG_DAT, FLAG_FIN, FLAG_SYN, SWSP_CHUNK_SIZE } from './connection.js';
import { isSessionKey } from './lem-wire.js';

// line: characters of one line, over the engine's own most. action: bytes of one action. items:
// how many are held, dropped from the oldest, spare at a time.
export const AGENT = Object.freeze({ line: 4 << 20, action: 256 << 10, items: 4000, spare: 500, retry: 500, retryMax: 15000 });

export const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const ROLES = ['user', 'assistant', 'thinking', 'summary'];
const TOOL_STATES = ['writing', 'running', 'done', 'failed', 'refused', 'stopped'];
const QUESTION_STATES = ['open', 'answered', 'gone'];
const APPROVAL_STATES = ['open', 'allowed', 'denied', 'gone'];
const STATUSES = ['idle', 'busy', 'waiting'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, or = '') => (typeof v === 'string' ? v : or);
const strings = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []);
const objects = (v) => (Array.isArray(v) ? v.filter(isObject) : []);

function hunks(v) {
    const n = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : 0);
    const out = objects(v).map((h) => ({ oldStart: n(h.oldStart), newStart: n(h.newStart), lines: strings(h.lines) }));
    return out.length > 0 ? out : null;
}

function questions(v) {
    return objects(v).map((q) => ({
        question: str(q.question), header: str(q.header), multi: q.multi === true, only: q.only === true,
        options: objects(q.options).map((o) => ({ label: str(o.label), description: str(o.description) })),
    }));
}

// A whole item out of its event, null for one that is not of the shape.
function itemOf(e) {
    if (typeof e.id !== 'string' || !ID.test(e.id)) return null;
    const base = {
        kind: e.kind, id: e.id, at: Number.isSafeInteger(e.at) ? e.at : 0,
        agent: typeof e.agent === 'string' && ID.test(e.agent) && e.agent !== e.id ? e.agent : null, cut: e.cut === true,
    };
    switch (e.kind) {
    case 'message':
        if (!ROLES.includes(e.role)) return null;
        return { ...base, role: e.role, text: str(e.text), done: e.done !== false, source: str(e.source) };
    case 'tool':
        if (!TOOL_STATES.includes(e.state)) return null;
        return { ...base, name: str(e.name, 'Tool'), input: e.input ?? null, state: e.state, text: '', patch: null };
    // What waits for the user is in the conversation itself, whoever asks: never inside a
    // subagent's closed fold.
    case 'question': {
        if (!QUESTION_STATES.includes(e.state)) return null;
        // Keyed by the question's own words, which may be any: a map, never an object's members.
        const answers = new Map(isObject(e.answers) ? Object.entries(e.answers).map(([k, v]) => [k, strings(v)]) : []);
        return { ...base, agent: null, tool: str(e.tool), state: e.state, questions: questions(e.questions), answers };
    }
    case 'approval':
        if (!APPROVAL_STATES.includes(e.state)) return null;
        return {
            ...base, agent: null, tool: str(e.tool), name: str(e.name, 'Tool'), input: e.input ?? null, reason: str(e.reason),
            state: e.state, plan: typeof e.plan === 'string' ? e.plan : null, choices: strings(e.choices),
        };
    default:
        return null;
    }
}

// What the session has said so far: the items by id, in the order they came (a Map keeps it, and
// an item put again keeps its place), and the last state, commands, choices and session.
export class AgentModel {
    constructor() {
        this.items = new Map();
        this.session = null;
        this.can = [];
        this.cut = false;
        this.state = null;
        this.commands = [];
        // The models and modes the session takes, { models, modes }; null until it says.
        this.choices = null;
        // Between a start and its ready: what is held is not whole yet.
        this.loading = true;
        this.open = new Set();
        // What is being written now: a message not yet whole, a call whose input still comes.
        this.writing = new Set();
        // The calls with no result yet.
        this.running = new Set();
    }

    // Takes one event; says what changed: 'reset', 'ready', 'session', 'state', 'commands', 'choices',
    // {item, fresh} for an item, or null for nothing.
    take(e) {
        switch (e.kind) {
        case 'start': {
            this.session = isObject(e.session) ? {
                agent: str(e.session.agent), version: str(e.session.version), id: str(e.session.id), cwd: str(e.session.cwd), key: str(e.session.key, null),
            } : null;
            this.can = strings(e.can);
            this.cut = e.cut === true || (e.resumed === true && this.cut);
            this.loading = true;
            // A session that ended leaves what it said, to be read; the next one's start drops it.
            if (e.resumed === true || this.session === null) {
                if (this.session === null) {
                    this.state = null;
                    this.commands = [];
                    this.choices = null;
                }
                return 'session';
            }
            this.items.clear();
            this.open.clear();
            this.writing.clear();
            this.running.clear();
            this.state = null;
            this.commands = [];
            this.choices = null;
            return 'reset';
        }
        case 'ready':
            this.loading = false;
            return 'ready';
        case 'state':
            if (!STATUSES.includes(e.status)) return null;
            this.state = {
                status: e.status, waiting_for: str(e.waiting_for, null), model: str(e.model, null), mode: str(e.mode, null),
                context: isObject(e.context) && Number.isFinite(e.context.used) && Number.isFinite(e.context.max)
                    ? { used: e.context.used, max: e.context.max } : null,
                queue: objects(e.queue).map((q) => ({ id: str(q.id), text: str(q.text) })),
            };
            // An idle session writes and runs nothing: what a stopped turn left open goes on no more.
            // A subagent whose own call is done was started in the background, and works on.
            if (e.status === 'idle') this.over((i) => i.agent === null || this.items.get(i.agent)?.state !== 'done');
            return 'state';
        case 'commands':
            this.commands = objects(e.commands).filter((c) => str(c.name) !== '')
                .map((c) => ({ name: c.name, description: str(c.description) }));
            return 'commands';
        case 'choices': {
            const named = (v) => objects(v).filter((c) => str(c.name) !== '' && str(c.label) !== '')
                .map((c) => ({ name: c.name, label: c.label }));
            this.choices = { models: named(e.models), modes: named(e.modes) };
            return 'choices';
        }
        case 'delta': {
            const it = this.items.get(e.id);
            if (it === undefined || it.kind !== 'message' || typeof e.text !== 'string') return null;
            it.text += e.text;
            return { item: it, fresh: false };
        }
        case 'result': {
            const it = this.items.get(e.id);
            if (it === undefined || it.kind !== 'tool' || !TOOL_STATES.includes(e.state)) return null;
            it.state = e.state;
            this.writing.delete(it.id);
            this.running.delete(it.id);
            it.text = str(e.text);
            it.patch = hunks(e.patch);
            it.resultCut = e.cut === true;
            return { item: it, fresh: false };
        }
        default: {
            const it = itemOf(e);
            if (it === null) return null;
            const had = this.items.get(it.id);
            // An id means one thing within an epoch.
            if (had !== undefined && had.kind !== it.kind) return null;
            // A tool sent again without its result keeps the one it had.
            if (had !== undefined && it.kind === 'tool' && it.text === '' && it.patch === null) {
                Object.assign(it, { text: had.text, patch: had.patch, resultCut: had.resultCut });
            }
            this.items.set(it.id, it);
            // Nothing that is held says whether what the turn before left open still goes on.
            if (had === undefined && it.kind === 'message' && it.role === 'user' && it.agent === null) this.over((i) => i.agent === null);
            if ((it.kind === 'message' && !it.done) || (it.kind === 'tool' && it.state === 'writing')) this.writing.add(it.id);
            else this.writing.delete(it.id);
            if (it.kind === 'tool' && (it.state === 'writing' || it.state === 'running')) this.running.add(it.id);
            else this.running.delete(it.id);
            if (it.kind === 'question' || it.kind === 'approval') {
                if (it.state === 'open') this.open.add(it.id);
                else this.open.delete(it.id);
            }
            return { item: it, fresh: had === undefined };
        }
        }
    }

    // What is written or run goes on no more, of the items that `of` picks.
    over(of) {
        for (const ids of [this.writing, this.running]) for (const id of ids) if (of(this.items.get(id))) ids.delete(id);
    }

    // Drops the oldest items once there are too many; the ids dropped, or null.
    trim() {
        if (this.items.size <= AGENT.items + AGENT.spare) return null;
        const gone = new Set();
        for (const id of this.items.keys()) {
            if (this.items.size - gone.size <= AGENT.items) break;
            gone.add(id);
        }
        for (const id of gone) {
            this.items.delete(id);
            this.open.delete(id);
            this.writing.delete(id);
            this.running.delete(id);
        }
        this.cut = true;
        return gone;
    }

    // The session is over, and what it asked with it; the ids of what was still open.
    expire() {
        const ids = [...this.open];
        for (const id of ids) this.items.get(id).state = 'gone';
        this.open.clear();
        this.writing.clear();
        this.running.clear();
        return ids;
    }

    // What the conversation's own agent does now: the thought it writes, else the call it made
    // last of those with no result yet. null: nothing that has a name.
    get step() {
        const own = (ids) => [...ids].map((id) => this.items.get(id)).filter((i) => i.agent === null);
        return own(this.writing).find((i) => i.role === 'thinking') ?? own(this.running).at(-1) ?? null;
    }

    // The agent waits for something that no item here shows.
    get asking() {
        return this.session !== null && this.state !== null && this.state.waiting_for !== null && this.open.size === 0;
    }
}

// Whether the conversation shows that the agent is at work: while the session says it is busy,
// or this page's own message was taken and the session has not said busy since, and no words are
// being written that show it already. Not while it waits on the person (what it asks has its own
// place), nor with no session, an ended one, a stream lost or a history not whole yet.
export function working({ model, whole, ended, expecting }) {
    if (ended || !whole || model.loading || model.session === null || model.state === null) return false;
    const { status } = model.state;
    if (status === 'waiting' || model.open.size > 0) return false;
    if (status !== 'busy' && !expecting) return false;
    return ![...model.writing].some((id) => {
        const { kind, role, agent } = model.items.get(id);
        return kind === 'message' && role === 'assistant' && agent === null;
    });
}

// What a session's state is to the mark on its terminal's tab, in the words a program's own
// status has there (term.js programStatus): none, idle, working, blocked, done. Only the state
// goes into it, never a word the session said. Blocked is said only to a page that may answer
// (`can` has decide, which the engine gives the terminal's owner alone): what the agent asks of
// the owner must never call a guest. Done is a turn this page saw at work come to its end, so a
// session found idle as the page opens says idle, and one with messages still waiting is not
// done.
export class TurnMark {
    constructor() {
        this.worked = false;
        this.said = 'none';
    }

    // whole: the stream is open and has told everything up to now. Until then the last word stays.
    next({ model, whole, ended }) {
        if (model.session === null || ended) {
            this.worked = false;
            this.said = 'none';
        } else if (whole && !model.loading && model.state !== null) {
            const { status, queue } = model.state;
            if (status === 'idle' && queue.length === 0) this.said = this.worked ? 'done' : 'idle';
            else {
                this.worked = true;
                this.said = status === 'waiting' && model.can.includes('decide') ? 'blocked' : 'working';
            }
        }
        return this.said;
    }
}

// changed(what) is told of each change of `model` (AgentModel.take), {gone} with the ids of items
// dropped as too old, 'link' when the stream is lost, and 'end' when it ended with its terminal.
// gone() is told when the engine offers the stream no more.
export class AgentStream {
    constructor({ resource, changed, gone, later = (fn, ms) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t), random = () => crypto.getRandomValues(new Uint32Array(4)) }) {
        this.resource = resource;
        this.changed = changed;
        this.gone = gone;
        this.later = later;
        this.cancel = cancel;
        this.model = new AgentModel();
        this.swsp = null;
        this.s = null;
        // Where a stream opened again goes on from: only ever past what came whole, so a stream
        // lost in the middle of its history asks for that history again.
        this.epoch = null;
        this.seq = null;
        this.retryMs = AGENT.retry;
        this.timer = 0;
        this.waiting = new Map();
        this.random = random;
        // This browser's push subscription, which the machine is given each time the stream opens:
        // a machine keeps what it was given, and this heals one that lost it.
        this.pushSub = null;
        // The session shown, by the engine's key for it and by the agent's id; null where not known.
        this.key = null;
        this.sid = null;
        // Whether it stays when a multiplexer's focus moves to another pane. The terminal's reading
        // follows the focus, so once that happened, or another session is opened, the session is read
        // by its key (only). keyGone: the engine does not know that key.
        this.staying = false;
        this.only = null;
        this.keyGone = false;
    }

    // Also between one reading and the next on the same connection, when nothing was lost.
    get live() { return this.s !== null && (this.s.ready || this.s.anew); }

    owns(id) { return this.s !== null && this.s.id === id; }

    // On the connection the terminal is on now; nothing more to do where it is open already.
    connect(swsp) {
        if (this.swsp === swsp && (this.s !== null || this.timer !== 0)) return;
        this.disconnect();
        this.swsp = swsp;
        this.retryMs = AGENT.retry;
        this.openStream();
    }

    stay(on) {
        if (on === this.staying) return;
        this.staying = on;
        if (on) return;
        this.keyGone = false;
        if (this.only === null) return;
        this.only = null;
        this.readAnew();
    }

    show(key) {
        this.key = key;
        this.sid = this.epoch = this.seq = null;
        this.staying = true;
        this.keyGone = false;
        // With none open yet it may be the focused pane's, which the terminal's own reading tells.
        this.only = this.s === null && this.only === null ? null : key;
        this.readAnew();
    }

    readAnew() {
        this.cancel(this.timer);
        this.letGo();
        if (this.swsp !== null) this.openStream(true);
    }

    letGo() {
        const s = this.s;
        this.s = null;
        this.unknown();
        if (s === null) return;
        s.swsp.dropCredit(s.id);
        s.swsp.resetStream(s.id, 'cancelled', 'read anew');
    }

    // Whether a start is not for this page: of another session than the one it stays on.
    strays({ session }) {
        const key = isSessionKey(session?.key) ? session.key : null;
        const id = str(session?.id, null);
        const same = isObject(session) && (key === this.key || (id !== null && id === this.sid));
        if (this.staying && this.key !== null && this.only === null && !same) {
            if (!this.keyGone) {
                this.only = this.key;
                this.readAnew();
                return true;
            }
            if (this.sid !== null) {
                this.only = this.key;
                this.letGo();
                this.changed('end');
                return true;
            }
        }
        this.keyGone = false;
        if (isObject(session) || this.only === null) {
            this.key = key;
            this.sid = id;
        }
        return false;
    }

    openStream(anew = false) {
        this.timer = 0;
        const swsp = this.swsp;
        const id = swsp.newStreamId();
        this.s = { id, swsp, ready: false, anew, text: new TextDecoder(), line: '', epoch: null, seq: null };
        swsp.openCredit(id);
        const from = this.epoch !== null && this.seq !== null ? { from: { epoch: this.epoch, seq: this.seq } } : {};
        const session = this.only === null ? {} : { session: this.only };
        if (!swsp.send(id, FLAG_SYN, JSON.stringify({ type: 'agent', resource: this.resource(), v: 1, ...session, ...from }))) this.lost(false);
    }

    // The connection is gone; the next one's connect() goes on from here.
    disconnect() {
        this.cancel(this.timer);
        this.timer = 0;
        this.swsp = null;
        if (this.s !== null) this.lost(false);
    }

    // Ends the stream for good.
    close() {
        const s = this.s;
        this.disconnect();
        if (s !== null) s.swsp.resetStream(s.id, 'cancelled', 'agent view closed');
    }

    // Nothing said so far is kept.
    forget() {
        this.model = new AgentModel();
        this.epoch = this.seq = null;
        this.key = this.sid = this.only = null;
        this.keyGone = false;
    }

    // Sent, and no answer will come: each may have happened.
    unknown() {
        for (const done of this.waiting.values()) done({ ok: false, code: 'unknown' });
        this.waiting.clear();
    }

    lost(again, what = 'link') {
        const s = this.s;
        this.s = null;
        s.swsp.dropCredit(s.id);
        this.unknown();
        if (again) {
            this.timer = this.later(() => this.openStream(), this.retryMs);
            this.retryMs = Math.min(this.retryMs * 2, AGENT.retryMax);
        }
        this.changed(what);
    }

    onFrame(f) {
        const s = this.s;
        if (s === null || f.streamId !== s.id) return;
        s.swsp.onArrived(f, true);
        if (!(f.flags & FLAG_SYN) && f.payload.byteLength > 0) {
            // The decoder holds back the start of a character a frame cut; a line is taken once
            // its end is here.
            const parts = (s.line + s.text.decode(new Uint8Array(f.payload), { stream: true })).split('\n');
            s.line = parts.pop();
            for (const line of parts) {
                this.take(s, line);
                // What changed may have closed the stream.
                if (this.s !== s) return;
            }
            if (s.line.length > AGENT.line) {
                s.swsp.resetStream(s.id, 'cancelled', 'line too long');
                this.lost(true);
                return;
            }
        }
        if (f.flags & FLAG_FIN) {
            // Nothing to go on from: what was open is no longer held as it was.
            this.epoch = this.seq = null;
            this.lost(false, 'end');
        }
    }

    onReset(id, code) {
        if (!this.owns(id)) return;
        if (code === 'unavailable') {
            this.lost(true);
            return;
        }
        if (this.only !== null) {
            this.only = null;
            this.keyGone = true;
            this.readAnew();
            return;
        }
        this.lost(false);
        // The permit or the switch is gone, or an engine that reads this page otherwise: not asked
        // again on this connection.
        this.gone();
    }

    take(s, line) {
        let e = null;
        try {
            e = JSON.parse(line);
        } catch (err) {
        }
        if (!isObject(e)) return;
        if (e.kind === 'outcome') {
            const done = this.waiting.get(e.re);
            if (done === undefined) return;
            this.waiting.delete(e.re);
            done(e.ok === true ? { ok: true } : { ok: false, code: str(e.code, 'failed') });
            return;
        }
        if (e.kind === 'start') {
            if (this.strays(e)) return;
            const epoch = str(e.epoch);
            if (e.resumed === true && epoch !== this.epoch) {
                // Not what is held here: everything is asked for instead.
                this.epoch = null;
                this.seq = null;
                s.swsp.resetStream(s.id, 'cancelled', 'another epoch');
                this.lost(true);
                return;
            }
            if (e.resumed !== true) {
                this.seq = null;
                // Sent to the session before this one.
                this.unknown();
            }
            this.epoch = epoch;
            s.ready = false;
            s.seq = this.seq;
        }
        if (Number.isSafeInteger(e.seq) && e.seq >= 0) s.seq = Math.max(s.seq ?? 0, e.seq);
        if (e.kind === 'ready') {
            s.ready = true;
            s.anew = false;
            this.retryMs = AGENT.retry;
            this.givePush(s);
        }
        if (s.ready) this.seq = s.seq;
        const what = this.model.take(e);
        if (what === null) return;
        this.changed(what);
        const gone = what.fresh === true ? this.model.trim() : null;
        if (gone !== null) this.changed({ gone });
    }

    newId() { return [...this.random()].map((n) => n.toString(16).padStart(8, '0')).join(''); }

    // The browser's push subscription and the key made for it ({ endpoint, p256dh, auth, key }),
    // for the machine to keep. Only the terminal owner's page is ever given one, and the engine
    // takes it from no other.
    push(sub) {
        this.pushSub = sub;
        if (this.s !== null && this.s.ready) this.givePush(this.s);
    }

    // The machine is told to forget it, if it can be told now. Otherwise the push service tells
    // it: the browser has ended the subscription.
    unpush(endpoint) {
        if (this.pushSub?.endpoint === endpoint) this.pushSub = null;
        if (this.s !== null && this.s.ready) this.machine(this.s, { do: 'unpush', endpoint });
    }

    // Once for each stream and subscription.
    givePush(s) {
        const sub = this.pushSub;
        if (sub === null || s.pushed === sub) return;
        s.pushed = sub;
        this.machine(s, { do: 'push', endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: sub.key });
    }

    // An action that is the machine's and no session's: it names no epoch, no session's can
    // lists it, and its outcome changes nothing here.
    machine(s, action) {
        const bytes = new TextEncoder().encode(`${JSON.stringify({ ...action, id: this.newId() })}\n`);
        s.swsp.queueOnStream(s, s.id, [[FLAG_DAT, bytes]]).then((whole) => {
            if (whole || this.s !== s) return;
            s.swsp.resetStream(s.id, 'cancelled', 'not sent');
            this.lost(true);
        });
    }

    // Sends one action of the contract, for the session shown now; resolves to its outcome, and
    // never rejects. 'unknown': the stream broke first, and it may have happened. sent is told
    // the id made here, by which the session's own list of waiting messages names it.
    act(action, sent = () => {}) {
        const no = (code) => Promise.resolve({ ok: false, code });
        if (!isObject(action) || !this.model.can.includes(action.do)) return no('unsupported');
        const s = this.s;
        if (s === null || !s.ready) return no('failed');
        // Never counted: another page of this terminal, or this one before a reload, would count the
        // same, and the engine resets a stream that uses an id again.
        const id = this.newId();
        // An action may name the epoch it was meant for: what was in sight when it was pressed.
        const epoch = typeof action.epoch === 'string' ? action.epoch : this.epoch;
        const bytes = new TextEncoder().encode(`${JSON.stringify({ ...action, id, epoch })}\n`);
        if (bytes.byteLength > AGENT.action) return no('invalid');
        const frames = [];
        for (let at = 0; at < bytes.byteLength; at += SWSP_CHUNK_SIZE) frames.push([FLAG_DAT, bytes.slice(at, at + SWSP_CHUNK_SIZE)]);
        return new Promise((resolve) => {
            this.waiting.set(id, resolve);
            sent(id);
            s.swsp.queueOnStream(s, s.id, frames).then((whole) => {
                if (whole || this.s !== s) return;
                // A hole in what was sent: the stream is of no more use.
                s.swsp.resetStream(s.id, 'cancelled', 'not sent');
                this.lost(true);
            });
        });
    }
}
