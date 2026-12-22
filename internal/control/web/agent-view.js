// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A coding agent's session drawn as a conversation, in the terminal's own frame: the same live
// session as the terminal beneath, never started again or lost by looking.
// Everything drawn is hostile text: what an agent wrote after reading anyone's files, and what
// its tools printed. It becomes text nodes only; no markup, no class and no address comes of it,
// and nothing of it leaves the frame, is stored or logged. What hides or reorders text shows as
// U+FFFD, so a command reads as it would run.

import { asTaken, createBox, drawPicture, isSent, shownMessage } from './agent-box.js';
import { createDecide } from './agent-decide.js';
import { AgentStream, TurnMark, working } from './agent-stream.js';
import { MD, markdown } from './markdown.js';

// first, more: units drawn at once; few, as a phone draws them between two frames of a scroll.
// near, far: heights of the view, drawn ahead of what is in sight and taken away again past it.
// lines: of a diff or an output, before "Show all". under: what the ask bar and a phone's key
// bar take at the end of the grid, and some.
export const VIEW = Object.freeze({ more: 20, words: 20000, near: 2, far: 5, lines: 40, label: 200, both: 720, askWait: 300, under: 120, endWait: 1000 });
export const LAYOUTS = Object.freeze(['agent', 'terminal', 'both']);
const LAYOUT_KEY = 'lem.term.agent.v1';

const HIDDEN = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/g;
export const shownText = (s) => s.replace(/\r\n/g, '\n').replace(HIDDEN, '\ufffd');
// Words, not what is run or written: the joiners that Persian, Hindi and many emoji are spelled
// with stay.
export const proseText = (s) => s.replace(/\r\n/g, '\n').replace(HIDDEN, (c) => (c === '\u200c' || c === '\u200d' ? c : '\ufffd'));

// One line of it, for a label.
export function oneLine(s, max = VIEW.label) {
    const line = shownText(s.slice(0, 4 * max)).replace(/\s+/g, ' ').trim();
    return line.length > max ? `${line.slice(0, max)}…` : line;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const member = (input, ...names) => {
    for (const n of names) if (isObject(input) && typeof input[n] === 'string' && input[n] !== '') return input[n];
    return '';
};
export const shortPath = (path, cwd) => (cwd !== '' && cwd !== '/' && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path);

const READS = new Set(['Read', 'NotebookRead', 'LS']);
const SEARCHES = new Set(['Grep', 'Glob', 'WebSearch', 'ToolSearch']);
const CHANGES = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const AGENTS = new Set(['Task', 'Agent']);
const quiet = (name) => READS.has(name) || SEARCHES.has(name) || name === 'WebFetch';
const STATE_WORDS = { writing: 'writing', running: 'running', done: '', failed: 'failed', refused: 'refused', stopped: 'stopped' };
const pathOf = (input) => member(input, 'file_path', 'notebook_path', 'path');

// What a tool call did, in a line.
export function toolLabel({ name, input }, cwd = '') {
    const path = oneLine(shortPath(pathOf(input), cwd));
    if (name === 'Bash') return `Ran ${oneLine(member(input, 'command')) || 'a command'}`;
    if (CHANGES.has(name)) return `${name === 'Write' ? 'Wrote' : 'Edited'} ${path || 'a file'}`;
    if (READS.has(name)) return `Read ${path || 'a file'}`;
    if (name === 'WebFetch') return `Read ${oneLine(member(input, 'url')) || 'a page'}`;
    if (SEARCHES.has(name)) return `Searched for ${oneLine(member(input, 'pattern', 'query')) || 'something'}`;
    if (AGENTS.has(name)) return `Subagent: ${oneLine(member(input, 'description', 'prompt')) || 'working'}`;
    const what = oneLine(isObject(input) ? Object.values(input).find((v) => typeof v === 'string' && v !== '') ?? '' : '');
    return `${oneLine(name, 80)}${what === '' ? '' : `: ${what}`}`;
}

// Several reads and searches in a row, in a line.
export function quietLabel(items, cwd = '') {
    if (items.length === 1) return toolLabel(items[0], cwd);
    const read = items.filter((i) => !SEARCHES.has(i.name));
    const pages = read.filter((i) => i.name === 'WebFetch').length;
    const files = read.length - pages;
    const searches = items.length - read.length;
    const n = (k, one, many) => (k === 0 ? [] : [`${k} ${k === 1 ? one : many}`]);
    const readText = [...n(files, 'file', 'files'), ...n(pages, 'page', 'pages')].join(' and ');
    const parts = [];
    if (readText !== '') parts.push(`read ${readText}`);
    if (searches > 0) parts.push(`searched ${searches === 1 ? 'once' : `${searches} times`}`);
    const all = parts.join(', ');
    return all[0].toUpperCase() + all.slice(1);
}

// A change as rows [mark, text], mark '+', '-', ' ' or '@' between its pieces. The patch the tool
// gave, or, until there is one, what it was asked to put in place of what.
export function diffRows({ name, input, patch }) {
    if (patch !== null && patch !== undefined) {
        return patch.flatMap((h, i) => [...(i > 0 ? [['@', '']] : []),
            ...h.lines.map((l) => (l[0] === '+' || l[0] === '-' ? [l[0], l.slice(1)] : [' ', l.slice(1)]))]);
    }
    if (!isObject(input)) return [];
    const lines = (s) => (s === '' ? [] : (s.endsWith('\n') ? s.slice(0, -1) : s).split('\n'));
    if (name === 'Write') return lines(member(input, 'content')).map((l) => ['+', l]);
    const swap = (e) => {
        const a = lines(member(e, 'old_string'));
        const b = lines(member(e, 'new_string', 'new_source'));
        let head = 0;
        while (head < a.length && head < b.length && a[head] === b[head]) head++;
        let tail = 0;
        while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
        return [...a.slice(0, head).map((l) => [' ', l]), ...a.slice(head, a.length - tail).map((l) => ['-', l]),
            ...b.slice(head, b.length - tail).map((l) => ['+', l]), ...a.slice(a.length - tail).map((l) => [' ', l])];
    };
    const edits = Array.isArray(input.edits) ? input.edits.filter(isObject) : [input];
    return edits.flatMap((e, i) => [...(i > 0 ? [['@', '']] : []), ...swap(e)]);
}

export function diffCounts(rows) {
    let added = 0;
    let removed = 0;
    for (const [m] of rows) {
        if (m === '+') added++;
        else if (m === '-') removed++;
    }
    return { added, removed };
}

const NOT_HERE = 'This cannot be shown here. The terminal has it.';
const deep = (v, n) => v !== null && typeof v === 'object' && (n === 0 || Object.values(v).some((x) => deep(x, n - 1)));
// Indented only while shallow: the indent of a deep value is the square of its size, and one
// deeper still cannot be written out at all.
function pretty(v) {
    try {
        return JSON.stringify(v, null, deep(v, 32) ? 0 : 2);
    } catch (e) {
        return NOT_HERE;
    }
}

// A call's arguments as text, all of them but those named, which are shown some other way.
// quote: a text of more than one line in quotes, so that none of its lines can pass for another
// member, where what is shown is what is allowed.
export function inputText(input, but = [], quote = false) {
    if (input === null) return '';
    if (!isObject(input)) return pretty(input);
    const rest = Object.entries(input).filter(([k]) => !but.includes(k));
    const text = (v) => (quote && /[\n\r\u2028\u2029]/.test(v) ? JSON.stringify(v) : v);
    return rest.map(([k, v]) => `${text(k)}: ${typeof v === 'string' ? text(v) : pretty(v)}`).join('\n');
}

// Where the keys, the conversation and the terminal are: null where there is no session to show.
// `both` needs the width for two; `asking` is the terminal in place of the conversation while the
// agent asks there.
export function layoutNow({ present, choice, width, asking }) {
    if (!present) return null;
    const base = choice === 'both' && width < VIEW.both ? 'agent' : choice;
    return base === 'agent' && asking ? 'asking' : base;
}

const AGENT_NAMES = new Map([['claude-code', 'Claude Code']]);
const STATUS_WORDS = { idle: 'Ready', busy: 'Working', waiting: 'Needs you' };

function make(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}
function button(cls, text, press) {
    const b = make('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', press);
    return b;
}

// Words that may grow, as they are; markdown() has the same members.
export function plainWords() {
    const el = make('div', 'lem-agent-plain');
    const node = document.createTextNode('');
    el.append(node);
    return { el, append: (t) => node.appendData(proseText(t)) };
}

// The first lines of a long text, and the rest for a press. draw(from, to) makes the rows.
function clipped(box, total, draw, keep) {
    box.append(draw(0, Math.min(total, VIEW.lines)));
    if (total <= VIEW.lines) return;
    const all = button('lem-agent-all', `Show all ${total.toLocaleString('en-US')} lines`, () => keep(all, () => {
        box.append(draw(VIEW.lines, total));
        all.remove();
    }));
    box.after(all);
}

function diffInto(box, rows, keep) {
    const pre = make('div', 'lem-agent-diff');
    box.append(pre);
    clipped(pre, rows.length, (from, to) => {
        const f = document.createDocumentFragment();
        for (const [m, t] of rows.slice(from, to)) {
            const row = make('div', { '+': 'lem-agent-add', '-': 'lem-agent-del', '@': 'lem-agent-gap' }[m] ?? '');
            row.textContent = m === '@' ? '⋯' : `${m}${shownText(t)}`;
            f.append(row);
        }
        return f;
    }, keep);
}

function textInto(box, text, keep) {
    const lines = shownText(text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
    const pre = make('pre', 'lem-agent-pre');
    box.append(pre);
    clipped(pre, lines.length, (from, to) => document.createTextNode(`${from > 0 ? '\n' : ''}${lines.slice(from, to).join('\n')}`), keep);
}

// Of one message's words on the page. A block that grows is made and laid out again whole, and the
// terminal beside it stands still meanwhile.
const WORD_NODES = 12000;

const CUT = 'Shortened here. The terminal has all of it.';

// Over a user's message this page did not send, while someone else may type here: it may be
// theirs. Who wrote it is not known, so it says only what this page knows.
const NOT_MINE = 'Not sent from this page';
// This page's sends still looked for: a few at most, the oldest let go first.
const SENDING_MAX = 8;

// The items in the order they are shown, some of them together: `units`, each one element on the
// page. A lane is the conversation itself, or one subagent's part of it.
class Lane {
    constructor() {
        this.units = [];
        // The unit this lane is folded under, none for the conversation.
        this.holder = null;
        this.loose = false;
        this.el = null;
        this.steps = 0;
    }
}

// host: what the terminal's page does for the view.
//   resource()            the terminal's id
//   link(address), open(href, event)   markdown()'s, with the terminal page's own rules
//   focusTerminal()       gives the terminal the keys, after a press
//   grid(node)            whether it is of the terminal's grid
//   bare(px)              whether the grid shows nothing in its last px
//   leaveTerminal()       closes what lies over the grid
//   laid()                the layout changed
//   tell(state, layout)   what the pane's own bar is to show, each of the schema's fixed words
//   mark(status)          the session's state for the terminal's tab, one of a program status's words
/*
 * A diagnostic, to be removed once a phone's keyboard is understood: this page's own numbers for
 * where the keyboard leaves the message box, drawn over the conversation. Off until five presses
 * on the conversation within two seconds, and off again at five more. Nothing of it is kept,
 * sent or told to another page.
 */
function keyboardReadout(pane, scroller, box) {
    let presses = [];
    let out = null;
    let timer = 0;
    let frame = 0;
    // Each number with the least and the most it has been in the last five to ten seconds, looked
    // at every frame: a box that shows for one key press moves or hides between two looks at a
    // clock, and what the keyboard did as it came up is forgotten by the time a key is pressed.
    let seen = new Map();
    let turned = 0;
    const look = (at) => {
        const v = window.visualViewport;
        const p = pane.getBoundingClientRect();
        const b = box.getBoundingClientRect();
        const now = {
            inner: innerHeight, scroll: scrollY, vvh: v?.height ?? NaN, vvtop: v?.offsetTop ?? NaN,
            pane: p.bottom, top: b.top, end: b.bottom, below: parseInt(pane.style.getPropertyValue('--lem-agent-below'), 10) || 0,
        };
        const turn = at - turned >= 5000;
        if (turn) turned = at;
        for (const [k, raw] of Object.entries(now)) {
            if (Number.isNaN(raw)) continue;
            const n = Math.round(raw);
            const was = seen.get(k) ?? { old: [n, n], cur: [n, n] };
            const old = turn ? was.cur : was.old;
            const cur = turn ? [n, n] : [Math.min(n, was.cur[0]), Math.max(n, was.cur[1])];
            seen.set(k, { now: n, old, cur });
        }
        frame = requestAnimationFrame(look);
    };
    const n = (k) => {
        const s = seen.get(k);
        if (s === undefined) return '?';
        const min = Math.min(s.old[0], s.cur[0]);
        const max = Math.max(s.old[1], s.cur[1]);
        return min === max ? `${s.now}` : `${s.now} (${min}..${max})`;
    };
    const draw = () => {
        const b = box.getBoundingClientRect();
        // What a press in the middle of the box would land on: something lying over it shows here.
        const over = b.height === 0 ? null : document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        out.textContent = [
            `frame inner ${n('inner')} scroll ${n('scroll')}`,
            `vv h ${n('vvh')} top ${n('vvtop')} scale ${(window.visualViewport?.scale ?? 1).toFixed(2)}`,
            `pane end ${n('pane')}`,
            `box ${n('top')} to ${n('end')}`,
            `below ${n('below')} room ${pane.style.getPropertyValue('--lem-agent-room')}`,
            `layout ${document.body.dataset.agent ?? 'none'} focus ${document.activeElement?.tagName ?? 'none'}`,
            `over ${over === null ? 'nothing' : `${over.tagName}.${over.classList[0] ?? ''}`}`,
        ].join('\n');
    };
    scroller.addEventListener('pointerdown', (e) => {
        if (!e.isTrusted) return;
        const at = performance.now();
        presses = [...presses.filter((t) => at - t < 2000), at];
        if (presses.length < 5) return;
        presses = [];
        if (out !== null) {
            clearInterval(timer);
            cancelAnimationFrame(frame);
            out.remove();
            out = null;
            return;
        }
        out = document.createElement('pre');
        out.className = 'lem-agent-readout';
        out.style.cssText = 'position:fixed;top:48px;left:8px;z-index:20;margin:0;padding:4px 6px;border-radius:4px;'
            + 'background:rgba(0,0,0,.8);color:#fff;font:11px/1.3 ui-monospace,Menlo,monospace;pointer-events:none;white-space:pre';
        document.body.append(out);
        seen = new Map();
        turned = performance.now();
        look(turned);
        draw();
        timer = setInterval(draw, 250);
    });
}

export class AgentView {
    constructor({ host }) {
        this.host = host;
        this.stream = new AgentStream({ resource: host.resource, changed: (w) => this.changed(w), gone: () => this.gone() });
        this.main = new Lane();
        this.lanes = new Map();
        this.at = new Map();       // an item's id to its unit
        this.dirty = new Set();
        this.frame = 0;
        // The units on the page: [a, b) of main.units.
        this.a = 0;
        this.b = 0;
        this.stick = true;
        this.owed = 0;
        // The height of what was taken away below, which the list keeps.
        this.pad = 0;
        this.seen = 0;
        this.drawn = false;
        this.ended = false;
        this.present = false;
        this.retold = false;
        this.opened = false;
        this.endTimer = 0;
        this.askTimer = 0;
        this.asks = false;
        this.dismissed = false;
        this.peek = false;
        // The user's last press was on the grid, or on what leads to it.
        this.taken = false;
        // The layout was changed from outside the frame, with no press in it.
        this.turned = false;
        // The pane's own bar shows what this one does.
        this.there = false;
        this.told = 'none none';
        this.turnMark = new TurnMark();
        this.marked = 'none';
        // This page's message was taken while the session was idle, and it has not said busy
        // since: the turn is on its way. turns counts the states other than idle it said.
        this.expecting = false;
        this.turns = 0;
        this.placing = 0;
        // A message carries where it was written, not by whom: a guest who may type writes from a
        // Lem page and in the terminal as the owner does. So while someone else may type here,
        // only the words this page sent (sending, until the session's copy comes back; the ids of
        // those copies in mine) go unmarked; every other, and this page's own after a reload, says
        // it was not sent from this page.
        this.sending = [];
        this.mine = new Set();
        // The files this page sent with a message of mine, by the message's id: shown as files, a
        // picture as itself. A page that did not send them knows only what the words say.
        this.attached = new Map();
        // Whether someone else may type here. Until the dashboard says so, every user message is
        // this user's own, as it is in a terminal nobody else types in, and carries no mark.
        this.others = false;
        this.restTimer = 0;
        this.layout = null;
        this.onScreen = true;
        this.choice = null;
        try {
            const kept = localStorage.getItem(LAYOUT_KEY);
            if (LAYOUTS.includes(kept)) this.choice = kept;
        } catch (e) {
        }
        this.build();
    }

    get model() { return this.stream.model; }

    build() {
        this.bar = make('div', 'lem-agent-bar');
        this.bar.hidden = true;
        const title = make('div', 'lem-agent-title');
        this.name = make('span', 'lem-agent-name');
        this.status = make('span', 'lem-agent-status');
        this.status.setAttribute('role', 'status');
        title.append(this.name, this.status);
        const group = make('div', 'lem-agent-switch');
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', 'Layout');
        this.buttons = new Map(LAYOUTS.map((l) => [l, button('', { agent: 'Agent', terminal: 'Terminal', both: 'Both' }[l], () => this.choose(l))]));
        group.append(...this.buttons.values());
        this.bar.append(title, group);

        this.pane = make('div', 'lem-agent');
        this.pane.hidden = true;
        this.scroller = make('div', 'lem-agent-scroll');
        this.scroller.tabIndex = 0;
        this.scroller.setAttribute('role', 'region');
        this.scroller.setAttribute('aria-label', 'Conversation');
        this.list = make('div', 'lem-agent-list');
        this.edge = make('div', 'lem-agent-edge');
        this.unitsEl = make('div', 'lem-agent-units');
        // The agent at work with nothing being written: in the room kept at the foot of the list,
        // so that it comes and goes with nothing moving. Said once a turn, beside it.
        this.dots = make('div', 'lem-agent-working');
        this.dots.setAttribute('aria-hidden', 'true');
        this.dots.append(make('span'), make('span'), make('span'));
        this.dots.hidden = true;
        this.workingSaid = make('span', 'lem-agent-unseen');
        this.workingSaid.setAttribute('role', 'status');
        this.list.append(this.edge, this.unitsEl, this.dots);
        this.scroller.append(this.list);
        const foot = make('div', 'lem-agent-foot');
        this.down = button('lem-agent-down', '', () => this.goDown());
        this.down.hidden = true;
        foot.append(this.down);
        this.ask = make('div', 'lem-agent-ask');
        this.ask.hidden = true;
        const askText = make('span', '', 'Claude is asking something in the terminal');
        askText.setAttribute('role', 'status');
        this.askOpen = button('', 'Open terminal', () => this.peekTerminal());
        this.ask.append(askText, this.askOpen);
        this.boxEl = make('div', 'lem-agent-box');
        // What the agent asks lies on the box, where the eyes and the thumb are.
        this.decide = createDecide({
            act: (action) => this.stream.act(action),
            body: (el, item) => this.approvalBody(el, item),
            words: (el, text) => { el.textContent = proseText(text); },
        });
        // Over the whole conversation while files are dragged on it, where they may go with a message.
        this.dropping = make('div', 'lem-agent-drop', 'Drop files to attach');
        this.dropping.hidden = true;
        this.pane.append(this.workingSaid, this.scroller, foot, this.ask, this.decide.element, this.boxEl, this.dropping);
        document.body.append(this.bar, this.pane);
        this.drops();

        this.scroller.addEventListener('scroll', () => this.scrolled(), { passive: true });
        this.scroller.addEventListener('keydown', (e) => this.key(e));
        // Focus on the grid is no press: a browser puts it there by itself, with the window or
        // with a key at nobody.
        document.addEventListener('pointerdown', (e) => {
            if (!e.isTrusted) return;
            if (this.owns(e.target)) this.take(false);
            else if (this.host.grid(e.target)) this.take(true);
        }, true);
        document.addEventListener('focusin', (e) => {
            if (this.owns(e.target)) this.take(false);
            else if (this.layout === 'both') this.host.laid();
        }, true);
        document.addEventListener('visibilitychange', () => this.showing());
        new IntersectionObserver((seen) => {
            this.onScreen = seen[seen.length - 1].isIntersecting;
            this.showing();
        }).observe(this.scroller);
        addEventListener('resize', () => this.lay());
        // Safari's keyboard covers the page and only the visual viewport shrinks.
        const room = () => {
            const v = window.visualViewport;
            const below = v ? Math.max(0, Math.round(innerHeight - v.offsetTop - v.height)) : 0;
            this.pane.style.setProperty('--lem-agent-below', `${below}px`);
            // What is in sight above the keyboard: a question laid on the box stays within it.
            this.pane.style.setProperty('--lem-agent-room', `${Math.round(v ? v.height : innerHeight)}px`);
        };
        window.visualViewport?.addEventListener('resize', room);
        window.visualViewport?.addEventListener('scroll', room);
        room();
        keyboardReadout(this.pane, this.scroller, this.boxEl);
        this.box = createBox({
            act: (action, sent, files = []) => {
                const rec = typeof action?.text === 'string'
                    ? { id: null, text: asTaken(action.text), paths: action.files ?? [], files, landed: false } : null;
                const turns = this.turns;
                if (rec !== null) {
                    this.sending.push(rec);
                    if (this.sending.length > SENDING_MAX) this.sending.shift();
                }
                return this.stream.act(action, (id) => {
                    if (rec !== null) rec.id = id;
                    // Stop is sent with none.
                    sent?.(id);
                }).then((o) => {
                    // Taken: its copy may come before or after this, and is looked for until the
                    // session is next idle. Refused: it will not come. Unknown: it may yet, until
                    // the person lets its row go.
                    if (rec !== null && o.ok) {
                        rec.landed = true;
                        // Taken by an idle session that has said nothing since: its turn begins.
                        if (this.turns === turns && this.model.state?.status === 'idle' && !this.ended) {
                            this.expecting = true;
                            this.shows();
                        }
                    }
                    else if (rec !== null && o.code !== 'unknown') this.forgetSent(rec);
                    return o;
                });
            },
            // Its row let go of (Dismiss, Edit, Send again, which sends anew): it is no longer this page's.
            dropped: (id) => this.forgetSent(this.sending.find((r) => r.id === id && !r.landed)),
            files: this.host.files ?? null,
        });
        this.boxEl.append(this.box.element);
    }

    // Files dropped anywhere on the conversation go with the next message, on the owner's page
    // only; elsewhere they do nothing, and nothing shows. A drop here is never the terminal's, nor
    // the browser's, which would open the file in place of the page. Text dropped in the box's
    // field is written there, as the browser does; anywhere else it goes nowhere.
    drops() {
        let timer = 0;
        const hide = () => {
            clearTimeout(timer);
            this.dropping.hidden = true;
        };
        const files = (dt) => Array.from(dt?.types ?? []).includes('Files');
        const inField = (t) => t instanceof HTMLTextAreaElement && this.boxEl.contains(t);
        this.pane.addEventListener('dragover', (e) => {
            e.stopPropagation();
            if (!files(e.dataTransfer)) {
                if (inField(e.target)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'none';
                return;
            }
            e.preventDefault();
            const on = this.box.attachable;
            e.dataTransfer.dropEffect = on ? 'copy' : 'none';
            this.dropping.hidden = !on;
            // A drag that leaves the frame may say nothing of it.
            clearTimeout(timer);
            timer = setTimeout(hide, 1000);
        });
        this.pane.addEventListener('dragleave', (e) => {
            if (!(e.relatedTarget instanceof Node && this.pane.contains(e.relatedTarget))) hide();
        });
        this.pane.addEventListener('drop', (e) => {
            e.stopPropagation();
            hide();
            if (!files(e.dataTransfer)) {
                if (!inField(e.target)) e.preventDefault();
                return;
            }
            e.preventDefault();
            if (this.box.attachable) this.box.drop(e.dataTransfer);
        });
    }

    // --- The terminal's page ---

    connect(swsp) { this.stream.connect(swsp); }
    // This browser's push subscription, for the machine; and that it is over.
    push(sub) { this.stream.push(sub); }
    unpush(endpoint) { this.stream.unpush(endpoint); }
    disconnect() { this.stream.disconnect(); }
    // Not for this page any more: nothing of the session stays on it.
    close() {
        this.stream.close();
        this.gone();
    }

    owns(node) { return node instanceof Node && (this.pane.contains(node) || this.bar.contains(node)); }
    // Whether the terminal is out of sight behind the conversation.
    get front() { return this.layout === 'agent'; }
    // Whether the frame's keys are the view's.
    // A finger that scrolls the grid is a press there, and leaves the keys in the view's own field.
    get keys() { return this.front || (this.layout === 'both' && (!this.taken || this.pane.contains(document.activeElement))); }
    // While the conversation is shown, or the agent asks in the terminal, only the user's own
    // press gives the terminal the keys: one typed blindly could be the answer.
    get holds() { return this.keys || ((this.layout === 'asking' || (this.turned && this.layout === 'terminal')) && !this.taken); }
    take(taken) {
        if (this.taken === taken) return;
        this.taken = taken;
        // It lies over the grid, so that asking resizes nothing: gone at the press.
        if (this.layout === 'asking') this.ask.hidden = taken;
        this.host.laid();
    }
    focus() {
        // A field's focus raises a phone's keyboard, which only a press on it may.
        if (!matchMedia('(pointer: coarse)').matches && !this.boxEl.contains(document.activeElement)) this.box.focus();
        // It takes none where the session takes no messages.
        if (!this.pane.contains(document.activeElement)) this.scroller.focus({ preventScroll: true });
    }
    // Any colour or font is one the page has checked (term.js lookOf); each goes into a property,
    // none into style text. The app's light and dark are agent.css's own; the terminal's colours
    // are set whatever the scheme, for the one that draws in them.
    // Given a theme alone (a caller that knows only the terminal's colours), the Agent view's own
    // look stays as it was last given.
    look(l) {
        const given = l?.theme !== undefined;
        const theme = given ? l.theme : l;
        if (given) this.agentLook = { agent: l.agent, fontFamily: l.fontFamily };
        const { agent, fontFamily } = this.agentLook ?? { agent: { scheme: 'light', size: 14, mono: false }, fontFamily: '' };
        const set = (k, v) => document.body.style.setProperty(`--lem-agent-${k}`, v);
        document.body.dataset['agentLook'] = agent.scheme;
        set('size', `${agent.size}px`);
        if (agent.mono) set('code', fontFamily);
        else document.body.style.removeProperty('--lem-agent-code');
        const [r, g, b] = [1, 3, 5].map((i) => parseInt(theme.background.slice(i, i + 2), 16));
        set('bg', theme.background);
        set('text', theme.foreground);
        // A terminal's own text colour can be faint; words are read for longer.
        set('ink', 0.299 * r + 0.587 * g + 0.114 * b > 128 ? '#000000' : '#ffffff');
        set('green', theme.green);
        set('red', theme.red);
        set('blue', theme.blue);
    }
    wheel(dy) { this.scroller.scrollTop += dy; }

    // --- The layout ---

    choose(layout) {
        this.turned = false;
        this.set(layout);
        this.lay();
        this.giveKeys();
    }

    // The key that changes view, pressed in this frame: to the one the user is not in. While the
    // agent asks in the terminal that is the terminal, with the keys to answer. Whoever presses it
    // has a keyboard, so the view has the keys on a touch screen too.
    flip() {
        const agent = this.layout === 'terminal' || (this.layout === 'both' && !this.keys);
        this.choose(agent ? 'agent' : 'terminal');
        if (!agent) this.host.focusTerminal();
        else if (!this.boxEl.contains(document.activeElement)) this.box.focus();
    }

    // Asked for by the pane's own bar, outside the frame: a layout and no keys. On a touch screen
    // the terminal has them at a press on its grid, as while the agent asks. Elsewhere the press on
    // that bar counts as one on this, so the keys the dashboard gives after it are the terminal's.
    turn(layout) {
        // Pressed where it is already: whoever types there goes on.
        if (this.layout === null || (layout === 'terminal' && this.layout === 'terminal')) return;
        this.turned = true;
        this.taken = layout === 'terminal' && !matchMedia('(pointer: coarse)').matches;
        this.set(layout);
        this.lay();
        this.host.laid();
    }

    set(layout) {
        this.choice = layout;
        this.peek = false;
        this.dismissed = this.asks;
        try {
            localStorage.setItem(LAYOUT_KEY, layout);
        } catch (e) {
        }
        if (this.ended && layout === 'terminal') this.present = false;
    }

    peekTerminal() {
        this.peek = true;
        this.lay();
        this.giveKeys();
    }

    // After a press only.
    giveKeys() {
        if (this.layout === 'agent' || this.layout === 'both') {
            this.focus();
            return;
        }
        this.take(true);
        if (!matchMedia('(pointer: coarse)').matches) this.host.focusTerminal();
    }

    lay() {
        const next = layoutNow({ present: this.present, choice: this.choice ?? 'terminal', width: innerWidth, asking: this.peek || (this.asks && !this.dismissed) });
        const was = this.layout;
        this.layout = next;
        if (next !== was && (next === 'agent' || next === 'both')) this.taken = false;
        const wide = innerWidth >= VIEW.both;
        this.buttons.get('both').hidden = !wide;
        const pressed = next === 'asking' ? 'agent' : next;
        for (const [l, b] of this.buttons) b.setAttribute('aria-pressed', String(l === pressed));
        this.ask.hidden = next === 'asking' ? this.taken : !this.asks;
        this.askOpen.hidden = next === 'both';
        this.tell();
        if (next === was) return;
        if (next === 'asking') this.putAsk();
        // Leaving the terminal: what lies over its grid goes with it.
        if (next === 'agent') this.host.leaveTerminal();
        // Asked before the terminal is hidden, which takes the keys from it.
        const had = document.hasFocus() && (next === 'agent' || next === 'both') && !this.owns(document.activeElement);
        if (next === null) {
            // The press was of that session: the next one finds the user typing in the terminal.
            this.turned = false;
            delete document.body.dataset.agent;
        } else document.body.dataset.agent = next;
        this.pane.hidden = next === null || next === 'terminal';
        // Keys the frame has already stay in it; a frame without them never takes them here.
        // Not in the box: no press asked for that, and an Enter meant for the terminal would send
        // the draft.
        if (had) this.scroller.focus({ preventScroll: true });
        this.host.laid();
        this.showing();
    }

    // The pane's bar can show the state and the switch, and the conversation has the room. This bar
    // goes only once that one says it shows them, and is back before it goes.
    tell() {
        const shown = this.layout !== null;
        const layout = !shown ? 'none' : this.layout === 'asking' ? 'agent' : this.layout;
        const state = !shown ? 'none' : this.ended ? 'ended' : !this.stream.live ? 'reconnecting' : this.model.state?.status ?? 'none';
        if (`${state} ${layout}` !== this.told) {
            this.told = `${state} ${layout}`;
            this.host.tell(Object.hasOwn(STATUS_WORDS, state) || ['ended', 'reconnecting'].includes(state) ? state : 'none', layout);
        }
        const there = shown && this.there;
        // Keys the bar had stay in the frame, and go to no one else with it.
        const had = there && document.hasFocus() && this.bar.contains(document.activeElement);
        this.bar.hidden = this.layout === null || there;
        document.body.classList.toggle('lem-agent-barless', there);
        if (had && this.keys) this.focus();
    }

    barThere(on) {
        this.there = on;
        this.tell();
    }

    // Over what is not the question: a dialog is the last thing on the screen, so the bar is
    // under it where there is room, and else over the oldest lines.
    putAsk() { this.pane.classList.toggle('lem-agent-under', this.host.bare(VIEW.under)); }

    // The grid changed: the dialog may be drawn only now. Never from under a press.
    place() {
        if (this.layout !== 'asking' || this.taken || this.placing !== 0) return;
        this.placing = requestAnimationFrame(() => {
            this.placing = 0;
            if (this.layout === 'asking' && !this.ask.matches(':hover, :active')) this.putAsk();
        });
    }

    gone() {
        clearTimeout(this.endTimer);
        clearTimeout(this.askTimer);
        this.askTimer = 0;
        this.dismissed = false;
        this.present = this.opened = this.ended = this.asks = this.peek = this.expecting = false;
        this.stream.forget();
        this.reset();
        this.unitsEl.replaceChildren();
        // What the user wrote there is theirs, and stays.
        this.box.update({ can: [], state: null, commands: [], choices: null, session: null, epoch: null });
        this.lay();
        this.mark();
    }

    // --- What the session says ---

    changed(what) {
        if (what === 'state' && this.model.state?.status !== 'idle') {
            this.turns++;
            this.expecting = false;
        }
        if (what === 'reset' || what === 'link' || what === 'end') this.expecting = false;
        if (what === 'reset') {
            this.reset();
            this.retold = true;
        } else if (typeof what === 'object' && what.gone !== undefined) this.dropped(what.gone);
        else if (typeof what === 'object') {
            const item = what.item;
            if (what.fresh && !this.retold && item.kind === 'message' && item.role === 'user' && item.source === 'lem') {
                const rec = this.unsend(asTaken(item.text));
                if (rec !== undefined) {
                    this.mine.add(item.id);
                    if (rec.files.length > 0) this.attached.set(item.id, rec.files);
                }
            }
            this.put(item, what.fresh);
            // Told from the start again, the same words may be of long ago.
            if (what.fresh && !this.retold && what.item.role === 'user' && what.item.source === 'lem') this.box.came(what.item.text);
        }
        // Idle, what was taken has been written: a copy not seen by now was not seen live.
        if (what === 'state' && this.model.state?.status === 'idle') this.sending = this.sending.filter((r) => !r.landed);
        if (what === 'ready') {
            this.retold = false;
            this.ready();
        }
        if (what === 'end') this.finish();
        if (typeof what === 'string') this.say();
        this.asked();
        if (!this.model.loading) this.soon();
        if (typeof what === 'string' && what !== 'link' && !this.model.loading) this.tellBox();
        this.decide.update({ model: this.model, can: this.ended ? [] : this.model.can, epoch: this.stream.epoch });
        // The card answered from the panel is not asked twice: in the conversation it is folded.
        this.pane.classList.toggle('lem-agent-deciding', !this.decide.element.hidden);
        this.mark();
    }

    // The state alone, for the mark on the terminal's tab: nothing the session said goes with it.
    mark() {
        this.shows();
        const said = this.turnMark.next({ model: this.model, whole: this.stream.live, ended: this.ended });
        if (said === this.marked) return;
        this.marked = said;
        this.host.mark?.(said);
    }

    // The mark at the foot of the conversation while the agent works and nothing is written; its
    // word for a screen reader from the first time it shows in a turn to the turn's end.
    shows() {
        const on = working({ model: this.model, whole: this.stream.live, ended: this.ended, expecting: this.expecting });
        this.dots.hidden = !on;
        const turn = !this.ended && this.stream.live && (this.model.state?.status === 'busy' || this.expecting);
        const word = on || (turn && this.workingSaid.textContent !== '') ? STATUS_WORDS.busy : '';
        if (this.workingSaid.textContent !== word) this.workingSaid.textContent = word;
    }

    othersType(on) {
        if (on === this.others) return;
        this.others = on;
        for (const unit of this.at.values()) if (unit.kind === 'message') this.touch(unit);
        this.soon();
    }

    // Takes one of this page's sent words off the list: the record of it, undefined when not there.
    unsend(text) {
        const i = this.sending.findIndex((r) => isSent(r.text, r.paths, text));
        return i >= 0 ? this.sending.splice(i, 1)[0] : undefined;
    }

    forgetSent(rec) {
        if (rec !== undefined) this.sending = this.sending.filter((r) => r !== rec);
    }

    tellBox() {
        const { can, state, commands, choices, session } = this.model;
        this.box.update({ can: this.ended ? [] : can, state, commands, choices, session, epoch: this.stream.epoch });
    }

    ready() {
        const session = this.model.session;
        clearTimeout(this.endTimer);
        if (session !== null) {
            // A phone opens in the conversation, when one is there as the page opens. Never
            // later: a session started in the terminal leaves the user where they type.
            if (this.choice === null && !this.opened && innerWidth < 600 && matchMedia('(pointer: coarse)').matches) this.choice = 'agent';
            this.ended = false;
            this.present = true;
        } else this.finish();
        this.opened = true;
        this.lay();
        this.say();
        if (!this.drawn) this.openAt(this.main.units.length);
    }

    // The session is over, or the terminal with it: what it said stays, to be read.
    finish() {
        if (!this.present) return;
        this.ended = true;
        for (const id of this.model.expire()) this.touch(this.at.get(id));
        // Over the terminal alone the switch goes. Not at once: a session cleared or resumed
        // ends and starts again, and each change of the row resizes the terminal.
        clearTimeout(this.endTimer);
        this.endTimer = setTimeout(() => {
            if (this.ended && this.layout === 'terminal') {
                this.present = false;
                this.lay();
            }
        }, VIEW.endWait);
    }

    say() {
        const { session, state } = this.model;
        this.name.textContent = session === null && !this.ended ? '' : AGENT_NAMES.get(session?.agent) ?? (this.ended ? this.name.textContent : 'Agent');
        this.status.textContent = this.ended ? 'Ended' : !this.stream.live ? 'Reconnecting' : state === null ? '' : STATUS_WORDS[state.status];
        this.status.dataset.status = this.ended || !this.stream.live ? '' : state?.status ?? '';
        this.tell();
    }

    // The agent waits for what no item shows. A moment is given to an item on its way.
    asked() {
        // What is held is not whole yet.
        if (this.model.loading) return;
        const now = this.model.asking && !this.ended;
        if (this.peek && this.model.open.size === 0 && !now) {
            this.peek = false;
            this.lay();
        }
        if (now === this.asks && this.askTimer === 0) return;
        if (!now) {
            clearTimeout(this.askTimer);
            this.askTimer = 0;
            this.asks = this.dismissed = false;
            this.lay();
        } else if (!this.asks && this.askTimer === 0) {
            this.askTimer = setTimeout(() => {
                this.askTimer = 0;
                // Asked again at the ready.
                if (this.model.loading) return;
                this.asks = this.model.asking && !this.ended;
                // Not from under someone's hands: what they write goes on, with a way to the
                // terminal over it.
                if (this.asks && this.box.writing) this.dismissed = true;
                this.lay();
            }, VIEW.askWait);
        }
    }

    // --- Items to units ---

    reset() {
        this.mine.clear();
        this.attached.clear();
        this.sending = [];
        this.main = new Lane();
        this.lanes.clear();
        this.at.clear();
        this.dirty.clear();
        this.seen = 0;
        this.drawn = false;
        this.stick = true;
        this.a = this.b = 0;
        this.padTo(0);
    }

    padTo(px) {
        if (px === this.pad) return;
        this.pad = px;
        this.unitsEl.style.paddingBottom = px > 0 ? `${px}px` : '';
    }

    laneOf(id) {
        if (id === null) return this.main;
        let lane = this.lanes.get(id);
        if (lane === undefined) {
            lane = new Lane();
            this.lanes.set(id, lane);
            const tool = this.model.items.get(id)?.kind === 'tool' ? this.at.get(id) : undefined;
            if (tool !== undefined) lane.holder = tool;
            else {
                // The tool that started it is not held: its part is folded by itself.
                lane.loose = true;
                lane.holder = { kind: 'loose', ids: [], lane: this.main, of: id, el: null };
                this.main.units.push(lane.holder);
            }
        }
        return lane;
    }

    put(item, fresh) {
        let unit = this.at.get(item.id);
        if (unit === undefined) {
            if (!fresh) return;
            const lane = this.laneOf(item.agent);
            lane.steps++;
            const last = lane.units[lane.units.length - 1];
            const kind = item.kind === 'tool' ? (quiet(item.name) ? 'quiet' : 'tool') : item.kind === 'message' && (item.role === 'thinking' || item.role === 'summary') ? item.role : item.kind;
            if (kind === 'quiet' && last?.kind === 'quiet') unit = last;
            else {
                unit = { kind, ids: [], lane, el: null };
                lane.units.push(unit);
            }
            unit.ids.push(item.id);
            this.at.set(item.id, unit);
        }
        this.touch(unit);
    }

    touch(unit) {
        // Up to the conversation itself: a fold says how many steps it holds.
        for (let u = unit; u !== null && u !== undefined && !this.dirty.has(u); u = u.lane.holder) this.dirty.add(u);
    }

    dropped(ids) {
        const lanes = new Set();
        const orphans = [];
        const was = { a: this.a, b: this.b, seen: this.seen };
        for (const id of ids) {
            const unit = this.at.get(id);
            this.at.delete(id);
            this.mine.delete(id);
            this.attached.delete(id);
            if (this.lanes.get(id)?.loose === false) orphans.push(id);
            unit.ids.splice(unit.ids.indexOf(id), 1);
            if (unit.ids.length === 0) lanes.add(unit.lane);
            else this.touch(unit);
        }
        // The conversation last: a subagent with nothing left goes from it too.
        lanes.delete(this.main);
        for (const lane of [...lanes, this.main]) {
            lane.units = lane.units.filter((u, i) => {
                if (u.kind === 'loose' ? (this.lanes.get(u.of)?.units.length ?? 0) > 0 : u.ids.length > 0) return true;
                u.el?.remove();
                this.dirty.delete(u);
                if (lane === this.main) {
                    if (i < was.a) this.a--;
                    if (i < was.b) this.b--;
                    if (i < was.seen) this.seen--;
                }
                return false;
            });
        }
        // A subagent outlives the call that started it: what it goes on to say is folded by itself.
        for (const id of orphans) {
            const lane = this.lanes.get(id);
            if (lane.units.length === 0) continue;
            lane.loose = true;
            lane.holder = { kind: 'loose', ids: [], lane: this.main, of: id, el: null };
            this.main.units.unshift(lane.holder);
            this.a++;
            this.b++;
            this.seen++;
        }
        for (const [id, lane] of this.lanes) if (lane.units.length === 0) this.lanes.delete(id);
    }

    // --- Drawing ---

    get visible() { return !this.pane.hidden && this.layout !== 'asking' && this.onScreen && document.visibilityState === 'visible'; }

    soon() {
        if (this.frame !== 0 || !this.visible) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            this.flush();
        });
    }

    // The conversation came into sight or left it. Back at what was not seen yet, where the user
    // had been at the end; where they were reading something older, still there.
    showing() {
        if (!this.visible || this.model.loading) return;
        const units = this.main.units.length;
        if (!this.drawn) this.openAt(units);
        else if (this.stick && this.seen < units) this.openAt(this.seen);
        else this.soon();
    }

    atEnd() { return this.b === this.main.units.length && Math.abs(this.scroller.scrollTop) <= 8; }

    // Draws the units round `at` alone and puts that one at the top; past the last, the end.
    openAt(at) {
        if (!this.visible) return;
        const units = this.main.units;
        this.drawn = true;
        this.dirty.clear();
        for (const u of units.slice(this.a, this.b)) u.el = null;
        this.a = at < units.length ? at : this.step(units.length, -1);
        this.b = at < units.length ? this.step(at, 1) : units.length;
        this.padTo(0);
        this.unitsEl.replaceChildren(...units.slice(this.a, this.b).map((u) => this.draw(u)));
        this.scroller.scrollTop = 0;
        if (at < units.length) {
            // Too little may be below it yet for it to be at the top: in sight first, or fill
            // would take it away as too far, and then at its place.
            this.toTop(units[at]);
            this.fill();
            this.toTop(units[at]);
        }
        this.stick = this.atEnd();
        this.fill();
        this.settle();
    }

    // How far to draw from i in one go, before what came of it is measured: one at least, and only
    // so many words, which take their time.
    step(i, by) {
        const units = this.main.units;
        let words = 0;
        for (let n = 0; n < VIEW.more && words < VIEW.words && (by > 0 ? i < units.length : i > 0); n++, i += by) {
            const unit = units[by > 0 ? i : i - 1];
            if (unit.kind === 'message') words += this.model.items.get(unit.ids[0]).text.length;
        }
        return i;
    }

    toTop(unit) {
        this.scroller.scrollTop += unit.el.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top - 12;
    }

    // Changes the page under fn with the first unit in sight, or `on`, kept where it is.
    // The list hangs from its end (column-reverse): what grows above the view moves nothing.
    hold(on, fn) {
        const before = on?.getBoundingClientRect().top ?? 0;
        fn();
        if (on === null || !on.isConnected) return;
        // Safari scrolls by whole pixels: what it left out is made up the next time, or a long
        // answer read while it is written would creep.
        const by = on.getBoundingClientRect().top - before + this.owed;
        const was = this.scroller.scrollTop;
        this.scroller.scrollTop = was + by;
        const left = by - (this.scroller.scrollTop - was);
        this.owed = Math.abs(left) < 1 ? left : 0;
    }

    keep = (on, fn) => {
        // What is under a press stays under it, at the end too.
        const line = on.closest('.lem-agent-unit') ?? on;
        this.hold(line, fn);
        this.stick = this.atEnd();
        this.settle();
    };

    firstInSight() {
        const top = this.scroller.getBoundingClientRect().top;
        const units = this.main.units;
        let lo = this.a;
        let hi = this.b - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (units[mid].el.getBoundingClientRect().bottom > top) hi = mid;
            else lo = mid + 1;
        }
        return units[lo]?.el ?? null;
    }

    flush() {
        if (!this.visible || this.model.loading) return;
        if (!this.drawn) {
            this.openAt(this.main.units.length);
            return;
        }
        const units = this.main.units;
        const draw = () => {
            const later = [];
            for (const u of this.dirty) {
                if (u.el === null) continue;
                const from = performance.now();
                if (u.rest > from) {
                    later.push(u);
                    continue;
                }
                this.update(u);
                void u.el.offsetHeight;
                // A long one that grows is made and laid out again whole: it takes a fifth of the
                // time at most, and the terminal beside it the rest.
                const now = performance.now();
                u.rest = now + 4 * (now - from);
            }
            this.dirty.clear();
            for (const u of later) this.dirty.add(u);
            if (later.length > 0 && this.restTimer === 0) {
                this.restTimer = setTimeout(() => {
                    this.restTimer = 0;
                    this.soon();
                }, Math.min(...later.map((u) => u.rest)) - performance.now());
            }
            if (this.stick && this.b < units.length) {
                this.unitsEl.append(...units.slice(this.b).map((u) => this.draw(u)));
                this.b = units.length;
            }
        };
        if (this.stick) {
            draw();
            this.scroller.scrollTop = 0;
        } else this.hold(this.firstInSight(), draw);
        this.fill();
        this.settle();
    }

    // Draws ahead each way of what is in sight, and takes away what is far from it: what a frame
    // of a scroll costs goes by how much is on the page.
    fill() {
        const units = this.main.units;
        const near = VIEW.near * this.scroller.clientHeight;
        const far = VIEW.far * this.scroller.clientHeight;
        if (near === 0 || this.a === this.b) return;
        const s = this.scroller.getBoundingClientRect();
        const rect = (i) => units[i].el.getBoundingClientRect();
        const away = (i) => {
            units[i].el.remove();
            units[i].el = null;
        };
        while (this.a > 0 && s.top - rect(this.a).top < near) {
            const from = this.step(this.a, -1);
            this.unitsEl.prepend(...units.slice(from, this.a).map((u) => this.draw(u)));
            this.a = from;
        }
        while (this.b < units.length && rect(this.b - 1).bottom - s.bottom < near) {
            const to = this.step(this.b, 1);
            this.hold(this.firstInSight(), () => {
                const end = rect(this.b - 1).bottom;
                this.unitsEl.append(...units.slice(this.b, to).map((u) => this.draw(u)));
                this.b = to;
                this.padTo(to === units.length ? 0 : Math.max(0, this.pad - (rect(to - 1).bottom - end)));
            });
        }
        // Above, nothing in sight hangs on it. Below, its height stays: to scroll by it would
        // stop the fling of a finger on a phone.
        while (this.a < this.b - 1 && s.top - rect(this.a).bottom > far) away(this.a++);
        let to = this.b;
        while (to > this.a + 1 && rect(to - 1).top - s.bottom > far) to--;
        if (to === this.b) return;
        this.hold(this.firstInSight(), () => {
            const height = rect(this.b - 1).bottom - rect(to - 1).bottom;
            while (this.b > to) away(--this.b);
            this.padTo(this.pad + height);
        });
    }

    scrolled() {
        if (!this.drawn || !this.visible) return;
        this.fill();
        this.stick = this.atEnd();
        this.settle();
    }

    // What has been in sight counts as seen; the button says how much has not.
    settle() {
        const units = this.main.units;
        if (this.stick) this.seen = units.length;
        else {
            const end = this.scroller.getBoundingClientRect().bottom;
            while (this.seen < this.b && (this.seen < this.a || units[this.seen].el.getBoundingClientRect().top < end - 8)) this.seen++;
        }
        const fresh = units.slice(this.seen).filter((u) => !this.empty(u)).length;
        // Nothing new, and the end all but in sight: no button over the words.
        const below = this.unitsEl.getBoundingClientRect().bottom - this.scroller.getBoundingClientRect().bottom;
        this.down.hidden = this.stick || (fresh === 0 && this.b === units.length && below < this.scroller.clientHeight / 2);
        const text = fresh > 0 ? `${fresh} new` : 'Latest';
        if (this.down.textContent !== text) this.down.textContent = text;
        this.edge.textContent = this.a > 0 ? '' : this.model.cut ? 'Older messages are only in the terminal'
            : units.length === 0 ? 'Nothing said yet' : '';
    }

    goDown() {
        this.openAt(this.seen);
        if (document.hasFocus()) this.scroller.focus({ preventScroll: true });
    }

    key(e) {
        if (e.target !== this.scroller || e.ctrlKey || e.altKey || e.metaKey) return;
        if (e.key === 'Home') this.openAt(0);
        else if (e.key === 'End') this.openAt(this.main.units.length);
        else return;
        e.preventDefault();
    }

    // --- One unit ---

    draw(unit) {
        unit.el = make('div', `lem-agent-unit lem-agent-${unit.kind}`);
        unit.form = null;
        this.update(unit);
        return unit.el;
    }

    // Nothing said, as yet or at all: an agent thinks without saying what.
    empty(unit) {
        if (unit.kind !== 'thinking' && unit.kind !== 'message') return false;
        const item = this.model.items.get(unit.ids[0]);
        return item.role !== 'user' && item.text.trim() === '';
    }

    items(unit) { return unit.ids.map((id) => this.model.items.get(id)); }

    // One that cannot be drawn says so, and holds up none of the others.
    update(unit) {
        try {
            this.fillUnit(unit);
        } catch (e) {
            unit.form = null;
            unit.el.replaceChildren(make('div', 'lem-agent-cut', NOT_HERE));
        }
    }

    fillUnit(unit) {
        const items = this.items(unit);
        const item = items[0];
        if (unit.kind === 'message') this.message(unit, item);
        else if (unit.kind === 'question' || unit.kind === 'approval') this.card(unit, item);
        else this.fold(unit, items);
    }

    newWords() { return markdown({ link: this.host.link, open: this.host.open, nodes: WORD_NODES }); }

    // Adds what is new to words already on the page, or makes them again where they changed.
    grow(unit, into, text, form) {
        const f = unit.form;
        if (f?.words !== undefined && text.startsWith(f.text)) f.words.append(text.slice(f.text.length));
        else {
            const words = form();
            words.append(text);
            into.replaceChildren(words.el);
            unit.form = { ...f, words };
        }
        unit.form.text = text;
        if (unit.form.words.cut === true) this.cutNote(unit, true);
    }

    message(unit, item) {
        const user = item.role === 'user';
        unit.el.dataset.role = item.role;
        if (unit.form === null) {
            const body = make('div');
            const who = user ? make('div', 'lem-agent-who') : null;
            unit.el.append(...(who === null ? [] : [who]), body);
            unit.form = { body, who };
        }
        if (unit.form.who !== null) {
            const theirs = this.others && !this.mine.has(item.id);
            unit.form.who.hidden = !theirs;
            unit.form.who.textContent = theirs ? NOT_MINE : '';
        }
        unit.el.classList.toggle('lem-agent-empty', this.empty(unit));
        // The user's own words are as typed, never read as Markdown; the files that end them are
        // shown as files, above them, as they were in the box.
        const { words, files } = user ? shownMessage(item.text, this.attached.get(item.id) ?? null) : { words: item.text, files: [] };
        if (user) this.files(unit, files);
        this.grow(unit, unit.form.body, words, () => (user ? plainWords() : this.newWords()));
        this.cutNote(unit, item.cut);
    }

    files(unit, files) {
        const key = files.map((f) => f.path).join('\n');
        if (unit.form.files?.key === key) return;
        unit.form.files?.el.remove();
        unit.form.files = null;
        if (files.length === 0) return;
        const el = make('div', 'lem-agent-files');
        el.setAttribute('role', 'list');
        el.setAttribute('aria-label', 'Files');
        for (const f of files) {
            const chip = make('div', 'lem-agent-file');
            chip.setAttribute('role', 'listitem');
            chip.title = f.path;
            const c = make('canvas');
            c.setAttribute('aria-hidden', 'true');
            c.width = c.height = Math.round(40 * Math.min(3, window.devicePixelRatio || 1));
            c.hidden = f.into !== 'paste' || !drawPicture(c, f.file);
            chip.append(c, make('span', '', f.name));
            el.append(chip);
        }
        unit.form.body.before(el);
        unit.form.files = { key, el };
    }

    cutNote(unit, cut) {
        if (!cut || unit.form.cut) return;
        unit.form.cut = true;
        unit.el.append(make('div', 'lem-agent-cut', CUT));
    }

    // A line that opens. What is in it is made when it is opened, and again when it changes.
    fold(unit, items) {
        if (unit.form === null) {
            const line = button('lem-agent-line', undefined, () => {
                unit.opened = !unit.opened;
                this.keep(line, () => this.foldBody(unit));
            });
            const label = make('span', 'lem-agent-label');
            const meta = make('span', 'lem-agent-meta');
            line.append(label, meta);
            const body = make('div', 'lem-agent-body');
            unit.el.append(line, body);
            unit.form = { line, label, meta, body, said: null };
        }
        const f = unit.form;
        const item = items[0];
        const cwd = this.model.session?.cwd ?? '';
        const change = unit.kind === 'tool' && CHANGES.has(item.name);
        // A change is open until the user closes it.
        unit.opened ??= change;
        const lane = unit.kind === 'loose' ? this.lanes.get(unit.of) : unit.kind === 'tool' ? this.lanes.get(item.id) : undefined;
        const steps = lane?.steps ?? 0;
        f.label.textContent = unit.kind === 'loose' ? 'Subagent' : unit.kind === 'thinking' ? 'Thinking' : unit.kind === 'summary' ? 'Conversation compacted'
            : unit.kind === 'quiet' ? quietLabel(items, cwd) : toolLabel(item, cwd);
        f.meta.replaceChildren();
        const say = (cls, text) => f.meta.append(make('span', cls, text));
        if (steps > 0) say('', `${steps} ${steps === 1 ? 'step' : 'steps'}`);
        if (change) {
            const { added, removed } = diffCounts(diffRows(item));
            if (added > 0) say('lem-agent-added', `+${added}`);
            if (removed > 0) say('lem-agent-removed', `−${removed}`);
        }
        if (unit.kind === 'tool' || unit.kind === 'quiet') {
            for (const state of ['writing', 'running', 'failed', 'refused', 'stopped']) {
                const n = items.filter((i) => i.state === state).length;
                if (n > 0) say(`lem-agent-state-${state}`, items.length > 1 ? `${n} ${STATE_WORDS[state]}` : STATE_WORDS[state]);
            }
        }
        unit.el.classList.toggle('lem-agent-empty', this.empty(unit));
        this.foldBody(unit);
    }

    foldBody(unit) {
        const f = unit.form;
        f.line.setAttribute('aria-expanded', String(unit.opened));
        f.body.hidden = !unit.opened;
        if (!unit.opened) return;
        const items = this.items(unit);
        if (unit.kind === 'thinking' || unit.kind === 'summary') {
            this.grow(unit, f.body, items[0].text, () => this.newWords());
            return;
        }
        const lane = unit.kind === 'loose' ? this.lanes.get(unit.of) : unit.kind === 'tool' ? this.lanes.get(items[0].id) : undefined;
        // Its own steps are drawn once and added to; the call above them only when it changed.
        const said = JSON.stringify(items.map((i) => [i.state, i.text.length, i.patch?.length, i.input === null]));
        if (f.said !== said) {
            f.said = said;
            f.calls ??= f.body.appendChild(make('div'));
            f.calls.replaceChildren(...items.map((i) => this.call(i, items.length > 1)));
        }
        if (lane !== undefined && (unit.kind === 'loose' || !lane.loose)) {
            lane.el ??= make('div', 'lem-agent-units');
            if (lane.el.parentNode !== f.body) {
                // Drawn anew with the fold it is in.
                for (const u of lane.units) u.el = null;
                lane.el.replaceChildren();
                f.body.append(lane.el);
            }
            lane.el.append(...lane.units.filter((u) => u.el === null).map((u) => this.draw(u)));
        }
    }

    // One call: what it was given and what came of it.
    call(item, many) {
        const box = make('div', 'lem-agent-call');
        const cwd = this.model.session?.cwd ?? '';
        if (many) box.append(make('div', 'lem-agent-what', `${toolLabel(item, cwd)}${STATE_WORDS[item.state] === '' ? '' : `, ${STATE_WORDS[item.state]}`}`));
        if (CHANGES.has(item.name)) diffInto(box, diffRows(item), this.keep);
        else if (item.name === 'Bash') {
            // The agent's own words for it, beside the command and never in its place.
            const about = member(item.input, 'description');
            if (about !== '') box.append(make('div', 'lem-agent-cut', shownText(about)));
            textInto(box, member(item.input, 'command'), this.keep);
        }
        else if (!quiet(item.name)) {
            const given = inputText(item.input);
            if (given !== '') textInto(box, given, this.keep);
        }
        // A change that worked has said it all.
        if (item.text !== '' && !(CHANGES.has(item.name) && item.state === 'done')) textInto(box, item.text, this.keep);
        if (item.cut || item.resultCut) box.append(make('div', 'lem-agent-cut', CUT));
        return box;
    }

    // A question or an approval: whole while it is open, a line once it is not.
    card(unit, item) {
        const inside = unit.el.contains(document.activeElement);
        unit.form = {};
        unit.el.replaceChildren();
        unit.el.dataset.state = item.state;
        const cwd = this.model.session?.cwd ?? '';
        if (item.kind === 'question') {
            for (const q of item.questions) {
                if (q.header !== '') unit.el.append(make('div', 'lem-agent-who', proseText(q.header)));
                unit.el.append(make('div', 'lem-agent-asked', proseText(q.question)));
                if (item.state === 'open') {
                    const list = make('ul');
                    for (const o of q.options) {
                        const li = make('li', '', proseText(o.label));
                        if (o.description !== '') li.append(make('div', 'lem-agent-cut', proseText(o.description)));
                        list.append(li);
                    }
                    unit.el.append(list);
                } else unit.el.append(make('div', 'lem-agent-answer', item.state === 'gone' ? 'Not answered' : proseText((item.answers.get(q.question) ?? []).join(', '))));
            }
        } else {
            const word = { open: '', allowed: 'Allowed: ', denied: 'Denied: ', gone: 'No longer asked: ' }[item.state];
            const command = item.name === 'Bash' ? member(item.input, 'command') : '';
            if (item.state !== 'open') {
                unit.el.append(make('div', 'lem-agent-answer', word + (item.plan !== null ? 'the plan' : command !== '' ? oneLine(command) : toolLabel(item, cwd))));
            } else this.approvalBody(unit.el, item);
        }
        if (item.state === 'open') unit.el.append(button('lem-agent-answer-there', 'Answer in the terminal', () => this.peekTerminal()));
        if (inside && document.hasFocus()) this.scroller.focus({ preventScroll: true });
    }

    // What an open approval asks, all of it: here and where it is answered. Says whether all of it
    // could be drawn.
    approvalBody(el, item) {
        const cwd = this.model.session?.cwd ?? '';
        const command = item.name === 'Bash' ? member(item.input, 'command') : '';
        const about = command !== '' ? member(item.input, 'description') : '';
        const change = CHANGES.has(item.name);
        const asks = item.plan !== null ? 'Go ahead with this plan?' : command !== '' ? 'Run this command?'
            : change ? `${item.name === 'Write' ? 'Write' : 'Edit'} ${oneLine(shortPath(pathOf(item.input), cwd)) || 'a file'}?` : `Use ${oneLine(item.name, 80)}?`;
        el.append(make('div', 'lem-agent-asked', asks));
        if (item.reason !== '') el.append(make('div', 'lem-agent-cut', proseText(item.reason)));
        const whole = (text) => el.append(make('pre', 'lem-agent-pre', shownText(text)));
        // The heading has a name's beginning only.
        if (item.plan === null && command === '' && !change && oneLine(item.name, 80) !== item.name) whole(item.name);
        let drawn = true;
        // All of the call is here, however it is drawn: what the drawing leaves out is in the
        // members after it.
        if (item.plan !== null) {
            const w = this.newWords();
            w.append(item.plan);
            el.append(w.el);
            // The renderer shortens a line past its bound without saying so.
            drawn = !w.cut && !item.plan.split(/\r?\n/).some((l) => l.length > MD.line);
        } else if (command !== '') {
            if (about !== '') el.append(make('div', 'lem-agent-cut', shownText(about)));
            whole(command);
        }
        const rest = inputText(item.input, item.plan !== null ? ['plan'] : command !== '' ? ['command', ...(about !== '' ? ['description'] : [])] : [], true);
        if (rest !== '') whole(rest);
        if (item.cut || !drawn) el.append(make('div', 'lem-agent-cut', CUT));
        return drawn;
    }
}
