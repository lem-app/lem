// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A coding agent's session drawn as a conversation, in the terminal's own frame: the same live
// session as the terminal beneath, never started again or lost by looking.
// Everything drawn is hostile text: what an agent wrote after reading anyone's files, and what
// its tools printed. It becomes text nodes only; no markup, no class and no address comes of it,
// and nothing of it leaves the frame, is stored or logged. What hides or reorders text shows as
// U+FFFD, so a command reads as it would run.
// The user's own words not sent yet, and the id of the last item seen, are kept in the tab
// (sessionStorage) for each conversation, so that a reload loses neither.

import { asTaken, createBox, drawPicture, fileInto, isSent, shownMessage } from './agent-box.js';
import { CHANGES, CUT, HIDDEN, arrange, button, changeCounts, countsInto, diffRows, fileOf, isObject, make, member, pathOf, shortPath, shownText } from './agent-diff.js';
import { createDecide } from './agent-decide.js';
import { meantPath } from './agent-file.js';
import { agentNames } from './agent-names.js';
import { AgentPanel, panelKey } from './agent-panel.js';
import { AgentStream, ID, TurnMark, working } from './agent-stream.js';
import { isSessionKey } from './lem-wire.js';
import { MD, markdown } from './markdown.js';
import { homeShort } from './folder.js';
import { fullPath } from './paths.js';

// first, more: units drawn at once; few, as a phone draws them between two frames of a scroll.
// near, far: heights of the view, drawn ahead of what is in sight and taken away again past it.
// line: characters. room: heights of the view, held above while there is more to draw. still:
// how long after a scroll nothing moves the view; and frames, as a page held up is told late of the next.
// lines: of a diff or an output, before "Show all". under: what the ask bar and a phone's key
// bar take at the end of the grid, and some. copied: how long Copy says that it did.
export const VIEW = Object.freeze({ more: 20, words: 20000, near: 2, far: 5, line: 80, room: 40, still: 300, frames: 18, lines: 40, label: 200, both: 720, askWait: 300, under: 120, endWait: 1000, copied: 1500 });
export const LAYOUTS = Object.freeze(['agent', 'terminal', 'both']);
const DROP = 'Drop files to attach';
const LAYOUT_KEY = 'lem.term.agent.v1';
// The session the conversation stays on, for a reload of this tab.
const STAYS_KEY = 'lem.term.agent.session.v1';
const KEPT_KEY = 'lem.term.agent.kept.v1';
// draft: characters, as many as a message can have. talks: conversations.
export const KEPT = Object.freeze({ draft: 256 << 10, talks: 8 });

// Words, not what is run or written: the joiners that Persian, Hindi and many emoji are spelled
// with stay.
export const proseText = (s) => s.replace(/\r\n/g, '\n').replace(HIDDEN, (c) => (c === '\u200c' || c === '\u200d' ? c : '\ufffd'));

// One line of it, for a label.
export function oneLine(s, max = VIEW.label) {
    const line = shownText(s.slice(0, 4 * max)).replace(/\s+/g, ' ').trim();
    return line.length > max ? `${line.slice(0, max)}…` : line;
}

const READS = new Set(['Read', 'NotebookRead', 'LS']);
const FILES = new Set([...CHANGES, 'Read', 'NotebookRead']);
const SEARCHES = new Set(['Grep', 'Glob', 'WebSearch', 'ToolSearch']);
const AGENTS = new Set(['Task', 'Agent']);
const STATE_WORDS = { done: '', writing: '', running: '', failed: 'Failed', refused: 'Refused', stopped: 'Stopped' };
const VERDICTS = new Set(['done', 'failed', 'refused', 'stopped']);

// The paths in an agent's words that read as a file's: what else the terminal takes for one, as
// /clear or a folder, would be a link to nothing.
export const pathsIn = (text, paths) => paths(text).filter((p) => p.line > 0 || /\.[\p{L}\p{N}_-]+$/u.test(p.path));

// What a tool call does: the words for it done, under way, and tried in vain, then what it is
// done to and what that is, `path`, `code` or nothing in particular.
function deed({ name, input }, cwd = '') {
    const path = () => oneLine(shortPath(pathOf(input), cwd));
    const to = (did, doing, tried, what, or, of = '') => ({ did, doing, tried, what: what || or, of: what === '' ? '' : of });
    if (name === 'Bash') return to('Ran', 'Running', '', oneLine(member(input, 'command')), 'a command', 'code');
    if (name === 'Write') return to('Wrote', 'Writing', 'Write', path(), 'a file', 'path');
    if (CHANGES.has(name)) return to('Edited', 'Editing', 'Edit', path(), 'a file', 'path');
    if (READS.has(name)) return to('Read', 'Reading', 'Read', path(), 'a file', 'path');
    if (name === 'WebFetch') return to('Read', 'Reading', 'Read', oneLine(member(input, 'url')), 'a page');
    if (SEARCHES.has(name)) return to('Searched for', 'Searching for', 'Search for', oneLine(member(input, 'pattern', 'query')), 'something', 'code');
    if (AGENTS.has(name)) return to('Subagent:', 'Subagent:', 'Subagent:', oneLine(member(input, 'description', 'prompt')), 'working');
    const what = oneLine(isObject(input) ? Object.values(input).find((v) => typeof v === 'string' && v !== '') ?? '' : '');
    const by = `${oneLine(name, 80)}${what === '' ? '' : ':'}`;
    return to(by, by, by, what, '');
}

const verbOf = (d, state) => (state === 'done' ? d.did : state === 'writing' || state === 'running' ? d.doing : d.tried);

// What a tool call did, in a line.
export function toolLabel(item, cwd = '') {
    const { did, what } = deed(item, cwd);
    return `${did} ${what}`.trim();
}

// What the agent asked, in a line, where it is asked elsewhere.
export function askedLabel(item) {
    if (item.kind === 'question') return item.questions.length === 1 ? 'Asked a question' : `Asked ${item.questions.length} questions`;
    if (item.plan !== null) return 'Asked to approve a plan';
    if (item.name === 'Bash' && member(item.input, 'command') !== '') return 'Asked to run a command';
    if (CHANGES.has(item.name)) return `Asked to ${item.name === 'Write' ? 'write' : 'edit'} a file`;
    return `Asked to use ${oneLine(item.name, 80)}`;
}

// How many files these paths are, '' for a path that was lost: it may be any of the others.
function fileCount(paths) {
    const n = Math.max(1, paths.size - (paths.has('') ? 1 : 0));
    return `${n} ${n === 1 ? 'file' : 'files'}`;
}

// Several calls in a row, in a line. A file is counted once, however often it was changed or read.
export function runLabel(items, cwd = '') {
    if (items.length === 1) return toolLabel(items[0], cwd);
    const count = { edited: new Set(), read: new Set(), pages: 0, ran: 0, searched: 0, used: 0 };
    for (const item of items) {
        if (CHANGES.has(item.name)) count.edited.add(fileOf(item));
        else if (READS.has(item.name)) count.read.add(fileOf(item));
        else if (item.name === 'WebFetch') count.pages++;
        else if (item.name === 'Bash') count.ran++;
        else if (SEARCHES.has(item.name)) count.searched++;
        else count.used++;
    }
    const n = (k, one) => (k === 0 ? [] : [`${k} ${one}${k === 1 ? '' : 's'}`]);
    const files = (paths) => (paths.has('') ? [`at least ${fileCount(paths)}`] : n(paths.size, 'file'));
    const did = (verb, ...what) => (what.length === 0 ? [] : [`${verb} ${what.join(' and ')}`]);
    const all = [
        ...did('edited', ...files(count.edited)),
        ...did('ran', ...n(count.ran, 'command')),
        ...did('read', ...files(count.read), ...n(count.pages, 'page')),
        ...(count.searched === 0 ? [] : [`searched ${count.searched === 1 ? 'once' : `${count.searched} times`}`]),
        ...did('used', ...n(count.used, 'other tool')),
    ].join(', ');
    return all[0].toUpperCase() + all.slice(1);
}

// How long something has gone on, as a clock.
export function clock(ms) {
    const s = Math.floor(ms / 1000);
    const two = (n) => String(n).padStart(2, '0');
    const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
    return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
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

// What a tab keeps of one conversation; nothing, of an entry that cannot be read.
export function readKept(key) {
    let kept = null;
    try {
        kept = JSON.parse(sessionStorage.getItem(key));
    } catch (e) {
    }
    const { at, draft, seen } = kept ?? {};
    return { at: Number.isFinite(at) ? at : 0, draft: typeof draft === 'string' ? draft : '', seen: typeof seen === 'string' ? seen : '' };
}

export function writeKept(key, { draft, seen }) {
    // Never an older draft in the place of one that does not fit.
    sessionStorage.removeItem(key);
    if (draft === '' && seen === '') return;
    makeRoom();
    sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), draft: draft.length > KEPT.draft ? '' : draft, seen }));
}

// For one more conversation: a draft is let go of last, and of two alike the older first.
function makeRoom() {
    const all = Object.keys(sessionStorage).filter((k) => k.startsWith(`${KEPT_KEY} `)).map((k) => ({ k, ...readKept(k) }));
    all.sort((x, y) => (y.draft !== '') - (x.draft !== '') || y.at - x.at);
    for (const { k } of all.filter((e, i) => e.at === 0 || i >= KEPT.talks - 1)) sessionStorage.removeItem(k);
}

// A path or a command is an element of its own in the line.
function deedInto(el, verb, { what, of }) {
    el.replaceChildren(...(verb === '' ? [] : [`${verb} `]), make('span', of === '' ? '' : `lem-agent-${of}`, what));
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

// This page's sends still looked for: a few at most, the oldest let go first.
const SENDING_MAX = 8;

// id: of the user's message that began it, '' for what came before any.
const newTurn = (id = '') => ({ id, edits: new Map(), cut: false, end: null });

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

const onPage = (el) => el.isConnected && el.getClientRects().length > 0;

// The first of els, each below the one before, that ends below y; one that is not shown is passed over.
function firstBelow(els, y) {
    let found;
    let lo = 0;
    let hi = els.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        let at = mid;
        while (at < hi && !onPage(els[at])) at++;
        if (at === hi) hi = mid;
        else if (els[at].getBoundingClientRect().bottom > y) {
            found = els[at];
            hi = mid;
        } else lo = at + 1;
    }
    return found;
}

// host: what the terminal's page does for the view.
//   resource()            the terminal's id
//   link(address), open(href, event)   markdown()'s, with the terminal page's own rules
//   copy(text)            puts it on the clipboard, in a press; resolves to whether it did
//   focusTerminal()       gives the terminal the keys, after a press
//   grid(node)            whether it is of the terminal's grid
//   bare(px)              whether the grid shows nothing in its last px
//   leaveTerminal()       closes what lies over the grid
//   laid()                the layout changed
//   tell(state, layout, key)   what the bar over the frame is to show, each of the schema's fixed words,
//                         and the engine's key of the session it is of, or null
//   mark(status)          the session's state for the terminal's tab, one of a program status's words

export class AgentView {
    constructor({ host }) {
        this.host = host;
        this.stream = new AgentStream({ resource: host.resource, changed: (w) => this.changed(w), gone: () => this.gone() });
        this.main = new Lane();
        this.lanes = new Map();
        this.at = new Map();       // an item's id to its unit
        this.dirty = new Set();
        this.frame = 0;
        this.footFrame = 0;
        // The units on the page: [a, b) of main.units.
        this.a = 0;
        this.b = 0;
        this.stick = true;
        this.owed = 0;
        this.reading = { width: 0, lines: [] };
        // Where another width left the view at the end, which the reader had not gone to.
        this.leftAt = null;
        // The height of what was taken away below, which the list keeps.
        this.pad = 0;
        // Room for what is not drawn above: see above().
        this.room = 0;
        this.stillFrame = 0;
        this.touched = false;
        this.seen = 0;
        this.drawn = false;
        this.away = false;
        // Something came since the conversation was last back in sight.
        this.heard = false;
        // The first unit that was not seen as the user came back, under the "New" line.
        this.fresh = null;
        // The conversation shown, and what the tab keeps of it, under which key.
        this.talk = null;
        this.keptAs = null;
        this.talkKey = null;
        // What waits for the user to be back in a session they went from, by key, in this page's memory
        // only: its files, the messages it may have taken, and words written before its id was known.
        this.shelves = new Map();
        this.lentBy = null;
        this.every = false;
        this.staysOn = undefined;
        this.kept = { draft: '', seen: '' };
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
        this.told = 'none none ';
        this.turnMark = new TurnMark();
        this.marked = 'none';
        // This page's message was taken while the session was idle, and it has not said busy
        // since: the turn is on its way. turns counts the states other than idle it said.
        this.expecting = false;
        this.turns = 0;
        // What was changed since the user's last message, and for every call that changes a file the
        // turn it was made in.
        this.thisTurn = newTurn();
        this.turnOf = new Map();
        // Each step under way: the state it is in, and since when, null where nothing says.
        this.began = new Map();
        // The session waits for a yes that no item here shows.
        this.unshown = false;
        this.doing = null;
        this.stepSaid = '';
        this.ticking = 0;
        this.placing = 0;
        // The words this page sent, until the session's copy comes back, and the ids of those
        // copies: they are not new to the user, and go with the files they were sent with.
        this.sending = [];
        this.mine = new Set();
        // The files this page sent with a message of mine, by the message's id: shown as files, a
        // picture as itself. A page that did not send them knows only what the words say.
        this.attached = new Map();
        this.restTimer = 0;
        this.layout = null;
        this.onScreen = true;
        this.choice = null;
        try {
            const kept = localStorage.getItem(LAYOUT_KEY);
            if (LAYOUTS.includes(kept)) this.choice = kept;
        } catch (e) {
        }
        this.first = null;
        this.build();
    }

    get model() { return this.stream.model; }

    build() {
        this.pane = make('div', 'lem-agent');
        this.pane.hidden = true;
        this.scroller = make('div', 'lem-agent-scroll');
        this.scroller.tabIndex = 0;
        this.scroller.setAttribute('role', 'region');
        this.scroller.setAttribute('aria-label', 'Conversation');
        this.list = make('div', 'lem-agent-list');
        this.edge = make('div', 'lem-agent-edge');
        this.unitsEl = make('div', 'lem-agent-units');
        this.freshEl = make('div', 'lem-agent-new', 'New');
        this.freshEl.setAttribute('role', 'separator');
        this.freshEl.setAttribute('aria-label', 'New');
        // The agent at work with no words being written: what it does and for how long, or that it
        // works. In a room kept under the last unit, so that it comes and goes with nothing moving.
        // Said once a turn, beside it.
        const now = make('div', 'lem-agent-now');
        this.live = make('div', 'lem-agent-live');
        this.liveLabel = make('span', 'lem-agent-label');
        this.liveClock = make('span', 'lem-agent-clock');
        this.live.append(this.liveLabel, this.liveClock);
        this.live.hidden = true;
        this.dots = make('div', 'lem-agent-working');
        this.dots.setAttribute('aria-hidden', 'true');
        this.dots.append(make('span'), make('span'), make('span'));
        this.dots.hidden = true;
        this.workingSaid = make('span', 'lem-agent-unseen');
        this.workingSaid.setAttribute('role', 'status');
        now.append(this.live, this.dots);
        this.list.append(this.edge, this.unitsEl, now);
        this.scroller.append(this.list);
        const foot = make('div', 'lem-agent-foot');
        this.down = button('lem-agent-down', '', () => this.goDown());
        this.down.hidden = true;
        foot.append(this.down);
        this.ask = make('div', 'lem-agent-ask');
        this.ask.hidden = true;
        this.askText = make('span');
        this.askText.setAttribute('role', 'status');
        this.askOpen = button('', 'Open terminal', () => this.peekTerminal());
        this.ask.append(this.askText, this.askOpen);
        this.boxEl = make('div', 'lem-agent-box');
        // What the agent asks lies on the box, where the eyes and the thumb are.
        this.decide = createDecide({
            act: (action) => this.stream.act(action),
            body: (el, item) => this.approvalBody(el, item),
            words: (el, text) => { el.textContent = proseText(text); },
            own: {
                element: this.boxEl,
                words: () => this.box.words,
                empty: () => this.box.empty,
                take: () => {
                    this.lentBy = this.keptAs;
                    return this.box.take();
                },
                put: (held) => this.giveBack(held),
                focus: () => this.box.focus(),
            },
        });
        // Whether what the agent asks is asked on the box, and so only told of in the conversation.
        this.decides = false;
        // Over the whole conversation while files are dragged on it, where they may go with a message.
        this.dropping = make('div', 'lem-agent-drop', DROP);
        this.dropping.hidden = true;
        this.foot = foot;
        this.panel = new AgentPanel({
            edits: (turn) => this.editsOf(turn),
            cut: (turn) => (turn === null ? this.model.cut : [...this.turnOf.values()].find((t) => t.id === turn)?.cut ?? this.model.cut),
            lay: (change) => this.layPanel(change),
            away: () => this.focus(),
            loading: () => this.model.loading,
            machine: this.host.machine,
        });
        this.pane.append(this.workingSaid, this.scroller, foot, this.panel.element, this.ask, this.decide.said, this.decide.element, this.boxEl, this.dropping);
        document.body.append(this.pane);
        this.drops();

        this.scroller.addEventListener('scroll', () => this.scrolled(), { passive: true });
        // The scroll it makes is told later, how much later is the browser's.
        for (const type of ['wheel', 'keydown']) this.scroller.addEventListener(type, () => { if (this.stillFrame !== 0) this.whenStill(); }, { passive: true });
        const touch = (e) => {
            this.touched = e.touches.length > 0;
            this.whenStill();
        };
        this.scroller.addEventListener('touchstart', (e) => {
            touch(e);
            // A touch ends where it began, also when that was drawn again and is on the page no more.
            for (const type of ['touchend', 'touchcancel']) e.target.addEventListener(type, touch, { passive: true });
        }, { passive: true });
        this.scroller.addEventListener('keydown', (e) => this.key(e));
        this.pane.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || !this.panel.open) return;
            e.preventDefault();
            this.panel.close();
        });
        document.addEventListener('keydown', (e) => {
            if (!panelKey(e) || !this.keys || !(this.owns(e.target) || e.target === document.body)) return;
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) this.panel.toggle();
        }, true);
        const sized = new ResizeObserver(() => this.layPanel(() => {}));
        sized.observe(this.pane);
        sized.observe(this.scroller);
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
            const pane = document.body.clientHeight;
            const below = v ? Math.max(0, Math.round(pane - v.offsetTop - v.height)) : 0;
            this.pane.style.setProperty('--lem-agent-below', `${below}px`);
            // What is in sight above the keyboard: a question laid on the box stays within it.
            this.pane.style.setProperty('--lem-agent-room', `${Math.round(Math.min(pane, v?.height ?? pane))}px`);
        };
        window.visualViewport?.addEventListener('resize', room);
        window.visualViewport?.addEventListener('scroll', room);
        room();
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
                            this.showsSoon();
                        }
                    }
                    else if (rec !== null && o.code !== 'unknown') this.forgetSent(rec);
                    return o;
                });
            },
            wrote: () => this.decide.wrote(),
            typed: (draft) => {
                this.save({ draft });
                this.panel.typed();
            },
            // Its row let go of (Dismiss, Edit, Send again, which sends anew): it is no longer this page's.
            dropped: (id) => this.forgetSent(this.sending.find((r) => r.id === id && !r.landed)),
            files: this.host.files === undefined ? null : {
                ...this.host.files,
                to: () => ({ session: this.sessionKey }),
            },
        });
        this.panel.host.box = this.box;
        this.boxEl.append(this.box.element);
    }

    get sessionKey() { return this.model.session?.key ?? null; }

    // Files dropped anywhere on the conversation go with the next message, on the owner's page
    // only; elsewhere they do nothing, and nothing shows. A drop here is never the terminal's, nor
    // the browser's, which would open the file in place of the page. Text dropped in the box's
    // field is written there, as the browser does; anywhere else it goes nowhere.
    drops() {
        let timer = 0;
        // What this drag was told: the session it was over, and where a file dropped on that goes.
        let told = null;
        const hide = () => {
            clearTimeout(timer);
            this.dropping.hidden = true;
            told = null;
        };
        const tell = (dt) => {
            const session = this.sessionKey;
            if (told?.session === session) return;
            const asked = { session, to: null };
            told = asked;
            this.dropping.textContent = DROP;
            // A picture goes to Lem's paste folder, and a browser may not say what is dragged.
            const dragged = Array.from(dt.items ?? []).filter((i) => i.kind === 'file');
            if (dragged.length === 0 || dragged.some((i) => fileInto(i) !== 'here')) return;
            this.host.files.folder(session).then((to) => {
                if (told !== asked || to === null) return;
                asked.to = to;
                this.dropping.textContent = `Drop into ${homeShort(to.folder, to.home)}`;
            }, () => {});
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
            if (on) tell(e.dataTransfer);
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
            const to = told?.session === this.sessionKey ? told.to : null;
            hide();
            if (!files(e.dataTransfer)) {
                if (!inField(e.target)) e.preventDefault();
                return;
            }
            e.preventDefault();
            if (this.box.attachable) this.box.drop(e.dataTransfer, to ?? undefined);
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

    owns(node) { return node instanceof Node && this.pane.contains(node); }
    // Whether the terminal is out of sight behind the conversation.
    get front() { return this.layout === 'agent' || (this.layout === 'both' && this.panel.open); }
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
        if (this.panel.has(document.activeElement)) return;
        // A field's focus raises a phone's keyboard, which only a press on it may.
        if (!matchMedia('(pointer: coarse)').matches && !this.boxEl.contains(document.activeElement)) this.box.focus();
        // It takes none where the session takes no messages.
        if (!this.pane.contains(document.activeElement)) this.rest();
    }
    // The keys to what is read: the conversation, or the panel that covers it.
    rest() { (this.scroller.inert ? this.panel.body : this.scroller).focus({ preventScroll: true }); }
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
    wheel(dy, at) { (this.panel.has(at) ? this.panel.body : this.scroller).scrollTop += dy; }

    // Whose conversation this is: 'focused', or 'every' for one that stays on its session.
    panes(mode) {
        this.every = mode === 'every';
        if (this.layout !== null) {
            this.lay();
            return;
        }
        if (!this.every || this.stream.key !== null || !this.opensAlone()) return;
        try {
            const key = sessionStorage.getItem(this.staysKey());
            if (isSessionKey(key)) this.stream.show(key);
        } catch (e) {
        }
    }

    // The user opened this session.
    open(key) {
        const shown = key === this.stream.key;
        if (shown && this.layout !== null && this.layout !== 'terminal') return;
        if (!shown) {
            this.leave();
            this.talkKey = key;
            this.stream.show(key);
        }
        this.turned = true;
        this.taken = false;
        this.set('agent');
        this.lay();
        this.host.laid();
    }

    staysKey() { return `${STAYS_KEY} ${this.host.resource()}`; }

    keepStay() {
        const key = this.stream.staying ? this.stream.key : null;
        if (this.layout === null || key === this.staysOn) return;
        this.staysOn = key;
        try {
            if (key === null) sessionStorage.removeItem(this.staysKey());
            else sessionStorage.setItem(this.staysKey(), key);
        } catch (e) {
        }
    }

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
    // that bar counts as one here, so the keys the dashboard gives after it are the terminal's.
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
        if (this.layout === 'both') this.panel.close();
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
        const next = layoutNow({ present: this.present, choice: this.choice ?? 'terminal', width: innerWidth, asking: this.peek || (this.asks && !this.dismissed && this.stream.only === null) });
        const was = this.layout;
        this.layout = next;
        // Uncovered by itself the terminal shows this session's own pane, until its focus moves.
        if (next !== null) this.stream.stay(this.every && (next === 'agent' || (next === 'asking' && !this.peek)));
        if (next !== was && (next === 'agent' || next === 'both')) this.taken = false;
        this.ask.hidden = next === 'asking' ? this.taken : !this.asks;
        this.askOpen.hidden = next === 'both' && !this.panel.open;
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
        this.fitPanel();
        // Keys the frame has already stay in it; a frame without them never takes them here.
        // Not in the box: no press asked for that, and an Enter meant for the terminal would send
        // the draft.
        if (had) this.rest();
        this.host.laid();
        this.showing();
    }

    // The panel opened, closed or has another width, and the conversation the rest of the pane: what
    // is read in it stays where it is.
    layPanel(change) {
        const lay = () => {
            change();
            this.fitPanel();
        };
        const was = this.panel.open;
        this.rewrapped();
        if (!this.visible || !this.drawn || this.stick) lay();
        else this.hold(this.firstInSight(), lay);
        if (this.panel.open !== was) {
            this.lay();
            this.host.laid();
        }
        if (!this.visible || !this.drawn) return;
        this.fill();
        this.settle();
    }

    fitPanel() {
        const { open } = this.panel;
        document.body.classList.toggle('lem-agent-paneled', open);
        const beside = this.panel.fit(this.pane.clientWidth);
        this.pane.classList.toggle('lem-agent-beside', beside > 0);
        this.scroller.inert = this.foot.inert = open && beside === 0;
    }

    // The pane's menu asks for the files. Whether they are shown here: with the terminal in front they
    // are its own page's.
    showFiles() {
        if (this.layout !== 'agent' && this.layout !== 'both') return false;
        this.panel.files();
        return true;
    }

    // What worked of the changes made in a turn, or in all of them.
    editsOf(turn) {
        const found = [];
        for (const [id, t] of this.turnOf) {
            const e = turn === null || t.id === turn ? t.edits.get(id) : null;
            if (e) found.push({ id, item: this.model.items.get(id), ...e });
        }
        return found;
    }

    tell() {
        const shown = this.layout !== null;
        const layout = this.layout ?? 'none';
        const state = !shown ? 'none' : this.ended ? 'ended' : !this.stream.live ? 'reconnecting' : this.model.state?.status ?? 'none';
        const key = shown ? this.stream.key : null;
        this.keepStay();
        if (`${state} ${layout} ${key ?? ''}` !== this.told) {
            this.told = `${state} ${layout} ${key ?? ''}`;
            this.host.tell(['idle', 'busy', 'waiting', 'ended', 'reconnecting'].includes(state) ? state : 'none', layout, key);
        }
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
        this.layPanel(() => this.panel.end());
        // What the user wrote there is theirs, and stays.
        this.box.update({ can: [], state: null, commands: [], choices: null, session: null, epoch: null });
        this.tellDecide();
        this.lay();
        this.mark();
    }

    // --- What the session says ---

    changed(what) {
        // Lost with nothing heard since: it may have been gone before the user was back.
        if (what === 'link' && !this.heard) this.away = true;
        else if (!this.model.loading && (what === 'state' || typeof what === 'object')) this.heard = true;
        if (what === 'state') this.waited();
        if (what === 'state' && this.model.state?.status !== 'idle') {
            this.turns++;
            this.expecting = false;
        }
        if (what === 'reset' || what === 'link' || what === 'end') this.expecting = false;
        // The terminal the user asked for shows another session's pane: they stay at the terminal.
        if ((what === 'reset' || what === 'session') && this.peek && this.talkKey !== null && this.stream.key !== this.talkKey) {
            this.peek = false;
            this.choice = 'terminal';
        }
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
        if (what === 'state' && this.model.state?.status === 'idle') this.settled();
        // Idle, what was taken has been written: a copy not seen by now was not seen live.
        if (what === 'state' && this.model.state?.status === 'idle') this.sending = this.sending.filter((r) => !r.landed);
        if (what === 'ready') {
            this.retold = false;
            this.ready();
        }
        if (what === 'end') this.finish();
        if (!this.model.loading && !this.expecting && (this.ended || this.model.state?.status === 'idle')) this.endTurn();
        if (typeof what === 'string') this.say();
        this.asked();
        if (!this.model.loading) this.soon();
        if (typeof what === 'string' && what !== 'link' && !this.model.loading) this.tellBox();
        this.tellDecide();
        this.mark();
        this.started();
    }

    // What New session holds for the session still to come in this terminal, { text, sends(), taken() }, or
    // null. One resumed is first chosen in the terminal, so it is there with its first item.
    begin(first) {
        this.first = first;
        this.started();
    }

    started() {
        if (this.first === null || !this.present || this.ended || this.model.loading) return;
        const { text, sends, taken } = this.first;
        const { can } = this.model;
        if (text === '' ? this.main.units.length === 0 : !can.includes('queue') && !can.includes('send')) return;
        this.first = null;
        this.set('agent');
        this.lay();
        if (text !== '' && sends()) this.box.say(text);
        else if (text !== '') this.box.put(text);
        taken();
    }

    // The state alone, for the mark on the terminal's tab: nothing the session said goes with it.
    mark() {
        this.showsSoon();
        const said = this.turnMark.next({ model: this.model, whole: this.stream.live, ended: this.ended });
        if (said === this.marked) return;
        this.marked = said;
        this.host.mark?.(said);
    }

    // Once a frame, however many calls begin and end in it: each writing of the foot is a layout.
    showsSoon() {
        if (this.footFrame !== 0) return;
        this.footFrame = requestAnimationFrame(() => {
            this.footFrame = 0;
            this.shows();
        });
    }

    // At the foot of the conversation while the agent works and writes no words: its step, or a mark
    // where that has no name. The word for a screen reader is there from the first time it shows in
    // a turn to the turn's end.
    shows() {
        const on = working({ model: this.model, whole: this.stream.live, ended: this.ended, expecting: this.expecting });
        const step = on ? this.model.step : null;
        this.dots.hidden = !on || step !== null;
        this.showStep(step);
        const turn = !this.ended && this.stream.live && (this.model.state?.status === 'busy' || this.expecting);
        const word = on || (turn && this.workingSaid.textContent !== '') ? 'Working' : '';
        if (this.workingSaid.textContent !== word) this.workingSaid.textContent = word;
    }

    showStep(step) {
        this.doing = step;
        this.live.hidden = step === null;
        if (step === null) {
            clearInterval(this.ticking);
            this.ticking = 0;
            return;
        }
        const d = step.kind === 'tool' ? deed(step, this.model.session?.cwd ?? '') : { doing: '', what: 'Thinking', of: '' };
        const said = `${d.doing} ${d.what}`;
        if (this.stepSaid !== said) {
            this.stepSaid = said;
            deedInto(this.liveLabel, d.doing, d);
        }
        this.tick();
        if (this.ticking === 0) this.ticking = setInterval(() => this.tick(), 1000);
    }

    tick() {
        const since = this.began.get(this.doing.id)?.since ?? null;
        const ms = since === null ? 0 : Date.now() - since;
        const text = ms < 1000 ? '' : clock(ms);
        if (this.liveClock.textContent !== text) this.liveClock.textContent = text;
    }

    // The calls that a line at the foot told of are told of there no more, and a message left
    // half written is as whole as it will be.
    settled() {
        const half = (u) => u.kind === 'message' && !u.el.classList.contains('lem-agent-whole');
        for (const lane of [this.main, ...this.lanes.values()]) for (const u of lane.units) if (u.el !== null && (u.kind === 'run' || half(u))) this.touch(u);
    }

    // Since when a step goes on. Seen as it begins, by this page's own clock; one that was under way
    // already, by the machine's, where it says. Its wait for a yes is not its own time: a call that
    // was given one before this page looked has no clock, as nothing says when.
    timed(item) {
        const { running, writing, loading } = this.model;
        if (item.kind === 'approval') {
            this.unshown = false;
            const call = this.began.get(item.tool);
            if (call !== undefined) call.since = loading || item.state === 'open' ? null : Date.now();
            return;
        }
        if (!running.has(item.id) && !writing.has(item.id)) this.began.delete(item.id);
        else if (this.began.get(item.id)?.state !== item.state || !this.began.has(item.id)) {
            this.began.set(item.id, { state: item.state, since: !loading ? Date.now() : item.at > 0 ? item.at : null });
        }
    }

    // A yes asked for in the terminal alone: of one call it is known to be that one's, of several
    // it is not known whose.
    waited() {
        const { state, open, running, loading } = this.model;
        if (state.waiting_for === 'permission') {
            this.unshown = open.size === 0;
            return;
        }
        if (!this.unshown || loading) return;
        this.unshown = false;
        const since = running.size === 1 ? Date.now() : null;
        for (const id of running) if (this.began.has(id)) this.began.get(id).since = since;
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
        this.panel.mark();
    }

    // What is asked is on the box or, where this page cannot answer, in the conversation: never both.
    tellDecide() {
        const can = this.ended ? [] : this.model.can;
        const { epoch } = this.stream;
        const decides = can.includes('decide') && typeof epoch === 'string';
        if (decides !== this.decides) {
            this.decides = decides;
            for (const id of this.model.open) this.touch(this.at.get(id));
            this.soon();
        }
        const panel = this.decide.element;
        const inside = panel.contains(document.activeElement);
        const was = panel.hidden;
        this.decide.update({ model: this.model, can, epoch });
        if (panel.hidden !== was) {
            this.box.update({ asked: !panel.hidden });
            // The box folded for the card: its wait is from here, or the first press would find it moved.
            this.decide.moved();
        }
        // The card that had the keys is gone. Not to the box: a second Enter would send its draft.
        if (inside && !panel.contains(document.activeElement) && document.hasFocus()) this.rest();
    }

    leave() {
        const { talkKey, keptAs } = this;
        const { draft, files, unsure } = this.box.leave();
        this.save({ draft });
        if (talkKey !== null) {
            const was = this.shelf(talkKey);
            this.shelves.set(talkKey, {
                draft: [was.draft, keptAs === null ? draft : ''].filter((t) => t !== '').join('\n\n'),
                files: [...was.files, ...files],
                unsure: [...was.unsure, ...unsure],
            });
        }
        this.talk = this.talkKey = this.keptAs = null;
        this.kept = { draft: '', seen: '' };
        this.turnMark = new TurnMark();
    }

    shelf(key) { return this.shelves.get(key) ?? { draft: '', files: [], unsure: [] }; }

    // The words that went with an answer which was not taken, to the conversation they were written in.
    giveBack(held) {
        if (this.lentBy === this.keptAs || this.lentBy === null) {
            this.box.put(held);
            return;
        }
        const { draft, seen } = readKept(this.lentBy);
        try {
            writeKept(this.lentBy, { draft: draft === '' ? held : `${held}\n\n${draft}`, seen });
        } catch (e) {
        }
    }

    // Another conversation. Of the same agent, the words in the box stay under the user's hands, and
    // are that one's from now on; its own draft is offered to an empty box. Another agent's session
    // has its own box.
    turnTo(session) {
        const { key } = this.stream;
        if (this.talkKey !== null && key !== null && key !== this.talkKey && session.id !== this.talk) this.leave();
        this.talkKey = key;
        const shelf = this.shelf(key);
        this.shelves.delete(key);
        this.box.enter(shelf);
        if (session.id === this.talk) return;
        const { draft } = this.kept;
        this.save({ draft: '' });
        this.talk = session.id;
        this.keptAs = ID.test(session.id) ? `${KEPT_KEY} ${this.host.resource()} ${session.id}` : null;
        this.kept = this.keptAs === null ? { draft: '', seen: '' } : readKept(this.keptAs);
        if (draft !== '') this.save({ draft });
        else if (this.kept.draft !== '') this.box.put(this.kept.draft);
        if (shelf.draft !== '') this.box.put(shelf.draft);
    }

    save(next) {
        const was = this.kept;
        const { draft, seen } = { ...was, ...next };
        if (draft === was.draft && seen === was.seen) return;
        this.kept = { draft, seen };
        if (this.keptAs === null) return;
        try {
            writeKept(this.keptAs, this.kept);
        } catch (e) {
        }
    }

    firstChoice() { return this.choice ?? (innerWidth < 600 && matchMedia('(pointer: coarse)').matches ? 'agent' : null); }

    opensAlone() { return layoutNow({ present: true, choice: this.firstChoice(), width: innerWidth, asking: false }) === 'agent'; }

    ready() {
        const session = this.model.session;
        clearTimeout(this.endTimer);
        if (session !== null) {
            this.turnTo(session);
            // A phone opens in the conversation, when one is there as the page opens. Never
            // later: a session started in the terminal leaves the user where they type.
            if (!this.opened) this.choice = this.firstChoice();
            this.ended = false;
            this.present = true;
            // What is asked and the draft take their room first: the conversation opens in the rest.
            this.tellBox();
            this.tellDecide();
        } else this.finish();
        this.opened = true;
        if (session !== null) this.panel.of(session);
        this.panel.soon();
        this.lay();
        this.say();
        if (!this.drawn || this.away) this.showing();
    }

    // The session is over, or the terminal with it: what it said stays, to be read.
    finish() {
        if (!this.present) return;
        this.ended = true;
        for (const id of this.model.expire()) this.touch(this.at.get(id));
        this.settled();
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
        const { session } = this.model;
        if (session !== null) {
            const { short } = agentNames(session.agent);
            const asking = `${short} is asking`;
            if (this.askText.textContent !== asking) this.askText.textContent = asking;
        }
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
        this.thisTurn = { ...newTurn(), cut: this.model.cut };
        this.turnOf.clear();
        this.began.clear();
        this.unshown = false;
        this.main = new Lane();
        this.lanes.clear();
        this.at.clear();
        this.dirty.clear();
        this.seen = 0;
        this.drawn = false;
        this.fresh = null;
        this.stick = true;
        this.a = this.b = 0;
        this.padTo(0);
        this.roomTo(0);
    }

    roomTo(px) {
        if (px === this.room) return;
        this.room = px;
        this.unitsEl.style.paddingTop = px > 0 ? `${px}px` : '';
    }

    // Changes what is drawn above under fn, the list as high as it was. Safari steers a wheel or a
    // key by the distance from the top: in a list that grew above, the rest of the way ends in what
    // was put in, not in what was being read.
    above(fn) {
        const height = () => this.unitsEl.getBoundingClientRect().height;
        const was = height();
        fn();
        this.roomTo(Math.max(0, this.room - (height() - was)));
    }

    refillRoom() { this.roomTo(this.a === 0 ? 0 : VIEW.room * this.scroller.clientHeight); }

    // Only while nothing moves the view, a finger that rests on it included: room that is added
    // carries off a scroll as rows do.
    whenStill() {
        cancelAnimationFrame(this.stillFrame);
        this.stillFrame = 0;
        if (this.touched) return;
        const until = performance.now() + VIEW.still;
        let left = VIEW.frames;
        const next = () => {
            if (left-- > 0 || performance.now() < until) {
                this.stillFrame = requestAnimationFrame(next);
                return;
            }
            this.stillFrame = 0;
            if (this.drawn && this.visible && this.b > this.a) this.refillRoom();
        };
        next();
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
            const tool = this.at.get(id);
            if (tool?.kind === 'tool') lane.holder = tool;
            else {
                // The tool that started it is not held, or has no line of its own: its part is
                // folded by itself.
                lane.loose = true;
                lane.holder = { kind: 'loose', ids: [], lane: this.main, of: id, el: null };
                this.main.units.push(lane.holder);
            }
        }
        return lane;
    }

    put(item, fresh) {
        this.timed(item);
        let unit = this.at.get(item.id);
        if (unit === undefined) {
            if (!fresh) return;
            if (item.kind === 'message' && item.role === 'user' && item.agent === null) {
                this.endTurn();
                this.thisTurn = newTurn(item.id);
                this.settled();
                if (this.mine.has(item.id)) this.unmark();
            } else this.goOn();
            const lane = this.laneOf(item.agent);
            lane.steps++;
            // A subagent has a line of its own, with all it did and said under it.
            const kind = item.kind === 'tool' ? (AGENTS.has(item.name) ? 'tool' : 'run')
                : item.kind === 'message' && item.role === 'thinking' ? 'run' : item.kind === 'message' && item.role === 'summary' ? 'summary' : item.kind;
            const run = kind === 'run' ? this.runAt(lane) : undefined;
            if (run !== undefined) unit = run;
            else {
                unit = { kind, ids: [], lane, el: null };
                lane.units.push(unit);
            }
            unit.ids.push(item.id);
            this.at.set(item.id, unit);
            if (item.kind === 'tool' && CHANGES.has(item.name)) this.turnOf.set(item.id, this.thisTurn);
        }
        if (item.kind === 'tool' && CHANGES.has(item.name)) this.edited(item);
        this.touch(unit);
    }

    // The run that a lane ends with: a message with nothing in it does not part two calls.
    runAt(lane) {
        let i = lane.units.length - 1;
        while (i >= 0 && lane.units[i].kind === 'message' && !this.model.writing.has(lane.units[i].ids[0]) && this.empty(lane.units[i])) i--;
        return lane.units[i]?.kind === 'run' ? lane.units[i] : undefined;
    }

    edited(item) {
        const turn = this.turnOf.get(item.id) ?? this.thisTurn;
        if (VERDICTS.has(item.state) && item.state !== 'done') turn.edits.delete(item.id);
        else turn.edits.set(item.id, item.state === 'done' ? { path: fileOf(item), cut: item.cut || item.resultCut, ...changeCounts(item) } : null);
        if (turn.end !== null) this.touch(turn.end);
        if (!this.model.loading) this.panel.soon();
    }

    // A turn that changed files ends with how much: after its last unit, at the next message of
    // the user's or once the session is idle.
    endTurn() {
        const { units } = this.main;
        const last = units[units.length - 1];
        if (this.thisTurn.edits.size === 0 || last?.kind === 'end') return;
        this.thisTurn.end = { kind: 'end', ids: [], lane: this.main, el: null, turn: this.thisTurn };
        units.push(this.thisTurn.end);
    }

    // The turn goes on past what looked like its end.
    goOn() {
        const { units } = this.main;
        const last = units[units.length - 1];
        if (last?.kind !== 'end') return;
        const take = () => {
            units.pop();
            last.turn.end = null;
            const had = last.el?.contains(document.activeElement) && document.hasFocus();
            last.el?.remove();
            if (had) this.rest();
            this.dirty.delete(last);
            this.b = Math.min(this.b, units.length);
            this.a = Math.min(this.a, this.b);
            this.seen = Math.min(this.seen, units.length);
        };
        this.takeAway(take);
    }

    touch(unit) {
        // Up to the conversation itself: a fold says how many steps it holds.
        for (let u = unit; u !== null && u !== undefined && !this.dirty.has(u); u = u.lane.holder) this.dirty.add(u);
    }

    dropped(ids) {
        const lanes = new Set();
        const orphans = [];
        const was = { a: this.a, b: this.b, seen: this.seen };
        this.panel.soon();
        for (const id of ids) {
            const unit = this.at.get(id);
            this.at.delete(id);
            this.mine.delete(id);
            this.attached.delete(id);
            this.began.delete(id);
            const turn = this.turnOf.get(id);
            if (turn?.edits.delete(id)) {
                turn.cut = true;
                if (turn.end !== null) this.touch(turn.end);
            }
            this.turnOf.delete(id);
            if (this.lanes.get(id)?.loose === false) orphans.push(id);
            unit.ids.splice(unit.ids.indexOf(id), 1);
            unit.open?.delete(id);
            if (unit.kind === 'run') unit.form?.rows.delete(id);
            if (unit.ids.length === 0) lanes.add(unit.lane);
            else this.touch(unit);
        }
        // The conversation last: a subagent with nothing left goes from it too.
        lanes.delete(this.main);
        for (const lane of [...lanes, this.main]) {
            let kept = 0;
            lane.units = lane.units.filter((u, i) => {
                if (u.kind === 'end' ? kept > 0 : u.kind === 'loose' ? (this.lanes.get(u.of)?.units.length ?? 0) > 0 : u.ids.length > 0) {
                    kept++;
                    return true;
                }
                u.el?.remove();
                this.dirty.delete(u);
                if (lane === this.main) {
                    if (u === this.fresh) {
                        this.fresh = null;
                        this.freshEl.remove();
                    }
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
        if (!this.visible) this.away = true;
        if (!this.visible || this.model.loading) return;
        const { away } = this;
        if (away) this.heard = false;
        // With the connection lost, what was missed is still to come.
        this.away = away && !this.stream.live && !this.ended;
        if (!this.drawn || (away && this.stick && this.firstNew() >= 0)) this.comeBack();
        else this.soon();
    }

    // Opens at the first thing not seen yet, under a line that says so; short of that, at the end.
    comeBack() {
        const units = this.main.units;
        const at = this.firstNew();
        if (at >= 0 && this.visible) this.fresh = units[at];
        if (!this.drawn) this.seen = at < 0 ? units.length : at;
        this.openAt(at < 0 ? units.length : at);
    }

    // The first unit that says more than it did when it was last in sight, -1 for none. By what the
    // tab kept: with nothing kept, or that no longer there, nothing is known to be new. What this
    // page sent is not new to the user.
    firstNew() {
        const { seen } = this.kept;
        const { units } = this.main;
        const had = this.at.get(seen);
        const from = units.indexOf(had);
        if (from < 0) return -1;
        const more = new Set(had.ids.slice(had.ids.indexOf(seen) + 1));
        // On a page that was only out of sight, what was not touched says what it did.
        return units.findIndex((u, i) => i >= from && this.says(u) && !this.mine.has(u.ids[0]) && (u !== had || (u.kind === 'run' && this.tells(u).some(({ id }) => more.has(id))))
            && (!this.drawn || u.el === null || this.dirty.has(u)));
    }

    // The last item that was in sight with all before it whole: one still written or run is not
    // seen until its end is.
    lastSeen() {
        const { units } = this.main;
        const open = new Set([...this.model.writing, ...this.model.running]);
        let i = this.seen - 1;
        for (const id of open) {
            const at = units.indexOf(this.at.get(id));
            if (at >= 0) i = Math.min(i, at);
        }
        for (; i >= 0; i--) {
            const { ids } = units[i];
            const n = ids.findIndex((id) => open.has(id));
            const last = ids[(n < 0 ? ids.length : n) - 1];
            if (last !== undefined) return last;
        }
        return '';
    }

    // The "New" line goes, and what is under it stays where it is, as it does by itself in a list
    // that hangs from its end; with the line below the view, what is in sight does.
    unmark() {
        this.fresh = null;
        const take = () => this.freshEl.remove();
        if (this.freshEl.getBoundingClientRect().top > this.scroller.getBoundingClientRect().bottom) this.takeAway(take);
        else take();
    }

    // Not by stick: of a scroll the page is told a frame later, and this comes in between.
    takeAway(fn) {
        if (!this.visible || this.atEnd()) fn();
        else this.hold(this.firstInSight(), fn);
    }

    wentToEnd() { return this.atEnd() && this.scroller.scrollTop !== this.leftAt; }

    atEnd() { return this.b === this.main.units.length && Math.abs(this.scroller.scrollTop) <= 8; }

    // Draws the units round `at` alone and puts that one at the top; past the last, the end.
    openAt(at) {
        if (!this.visible) return;
        this.box.fit();
        const units = this.main.units;
        this.drawn = true;
        this.leftAt = null;
        this.dirty.clear();
        for (const u of units.slice(this.a, this.b)) u.el = null;
        this.a = at < units.length ? at : this.step(units.length, -1);
        this.b = at < units.length ? this.step(at, 1) : units.length;
        this.padTo(0);
        this.roomTo(0);
        this.unitsEl.replaceChildren(...this.drawAll(this.a, this.b));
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
        if (this.b > this.a) this.refillRoom();
        this.settle();
    }

    // How far to draw from i in one go, before what came of it is measured: one at least, and only
    // so many words, which take their time. A short line takes the height of a full one, and what is
    // drawn above in one go must fit the room there.
    step(i, by) {
        const units = this.main.units;
        let words = 0;
        for (let n = 0; n < VIEW.more && words < VIEW.words && (by > 0 ? i < units.length : i > 0); n++, i += by) {
            const unit = units[by > 0 ? i : i - 1];
            if (unit.kind !== 'message') continue;
            const { text } = this.model.items.get(unit.ids[0]);
            words += Math.max(text.length, VIEW.line * text.split('\n').length);
        }
        return i;
    }

    toTop(unit) {
        const el = unit === this.fresh ? this.freshEl : unit.el;
        this.scroller.scrollTop += el.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top - 12;
    }

    // Changes the page under fn with the first unit in sight, or `on`, kept where it is.
    // The list hangs from its end (column-reverse): what grows above the view moves nothing.
    // on: elements, the first of those still there after fn is the one kept.
    hold(on, fn) {
        const tops = on.map((e) => e.getBoundingClientRect().top);
        fn();
        const at = on.findIndex(onPage);
        if (at >= 0) this.moveBy(on[at].getBoundingClientRect().top - tops[at]);
    }

    moveBy(px) {
        // Safari scrolls by whole pixels: what it left out is made up the next time, or a long
        // answer read while it is written would creep.
        const by = px + this.owed;
        // To set it, even to what it is, would end the way of a wheel or a key there.
        if (Math.abs(by) < 1) {
            this.owed = by;
            return;
        }
        const was = this.scroller.scrollTop;
        this.scroller.scrollTop = was + by;
        const left = by - (this.scroller.scrollTop - was);
        this.owed = Math.abs(left) < 1 ? left : 0;
    }

    // Left at the end by another width, the reader still reads what they did before.
    noteReading() {
        if (this.stick) return;
        if (this.scroller.scrollTop === this.leftAt) {
            this.reading.width = this.scroller.clientWidth;
            return;
        }
        this.leftAt = null;
        const { top } = this.scroller.getBoundingClientRect();
        this.reading = {
            width: this.scroller.clientWidth,
            lines: this.firstInSight().map((el) => {
                const r = el.getBoundingClientRect();
                return { el, top: r.top - top, height: r.height };
            }),
        };
    }

    // The browser tells of another width once all is wrapped to it, and what was in sight is then
    // known only from before. A line that began above the view has as much of it above as it had.
    rewrapped() {
        const { width, lines } = this.reading;
        if (!this.visible || !this.drawn || this.stick || width === this.scroller.clientWidth) return;
        const line = lines.find(({ el }) => onPage(el));
        if (line === undefined) return;
        const now = line.el.getBoundingClientRect();
        const top = line.top < 0 ? line.top * (now.height / line.height) : line.top;
        this.moveBy(now.top - this.scroller.getBoundingClientRect().top - top);
        this.leftAt = this.atEnd() ? this.scroller.scrollTop : null;
    }

    keep = (on, fn) => {
        // What is under a press stays under it, at the end too.
        const line = on.closest('.lem-agent-unit') ?? on;
        this.hold([line], fn);
        this.stick = this.wentToEnd();
        this.settle();
    };

    // The first line or block in sight, and what it is in up to its unit: any of them may be made
    // again, and then the next one stands for it.
    firstInSight() {
        const top = this.scroller.getBoundingClientRect().top;
        const units = this.main.units.slice(this.a, this.b).map((u) => u.el);
        const found = [];
        for (let e = firstBelow(units, top) ?? units.at(-1); e; e = firstBelow(e.children, top)) {
            found.unshift(e);
            if (e.getBoundingClientRect().top >= top) break;
        }
        return found;
    }

    flush() {
        if (!this.visible || this.model.loading) return;
        if (!this.drawn) {
            this.comeBack();
            return;
        }
        this.rewrapped();
        const units = this.main.units;
        // More than one go draws: those out of sight would be drawn and measured only to be taken away.
        if (this.stick && units.length - this.b > VIEW.more) {
            const had = this.unitsEl.contains(document.activeElement);
            this.openAt(units.length);
            if (had && document.hasFocus()) this.scroller.focus({ preventScroll: true });
            return;
        }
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
                this.unitsEl.append(...this.drawAll(this.b, units.length));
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
            if (units[i] === this.fresh) this.freshEl.remove();
            units[i].el.remove();
            units[i].el = null;
        };
        while (this.a > 0 && s.top - rect(this.a).top < near) {
            const from = this.step(this.a, -1);
            this.above(() => this.unitsEl.prepend(...this.drawAll(from, this.a)));
            this.a = from;
        }
        // The start: no room is seen above it, and what is left of a scroll ends there.
        if (this.a === 0 && this.room > 0 && rect(0).top > s.top) {
            this.roomTo(0);
            this.scroller.scrollTop = -this.scroller.scrollHeight;
        }
        while (this.b < units.length && rect(this.b - 1).bottom - s.bottom < near) {
            const to = this.step(this.b, 1);
            this.hold(this.firstInSight(), () => {
                this.unitsEl.append(...this.drawAll(this.b, to));
                const height = rect(to - 1).bottom - rect(this.b - 1).bottom;
                this.b = to;
                this.padTo(to === units.length ? 0 : Math.max(0, this.pad - height));
            });
        }
        // Its height stays: to scroll by it would stop the fling of a finger on a phone.
        let from = this.a;
        while (from < this.b - 1 && s.top - rect(from).bottom > far) from++;
        if (from > this.a) this.above(() => { while (this.a < from) away(this.a++); });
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
        this.whenStill();
        // At the end still, of what is drawn: the next frame has the rest.
        if (this.stick && this.b < this.main.units.length && Math.abs(this.scroller.scrollTop) <= 8) return;
        this.rewrapped();
        this.fill();
        this.stick = this.wentToEnd();
        this.settle();
    }

    // What has been in sight counts as seen; the button says how much has not.
    settle() {
        this.noteReading();
        const units = this.main.units;
        if (this.stick) this.seen = units.length;
        else {
            const end = this.scroller.getBoundingClientRect().bottom;
            while (this.seen < this.b && (this.seen < this.a || units[this.seen].el.getBoundingClientRect().top < end - 8)) this.seen++;
        }
        const seen = this.lastSeen();
        if (seen !== '') this.save({ seen });
        const fresh = units.slice(this.seen).filter((u) => this.says(u)).length;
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

    drawAll(from, to) { return this.main.units.slice(from, to).flatMap((u) => (u === this.fresh ? [this.freshEl, this.draw(u)] : [this.draw(u)])); }

    draw(unit) {
        unit.el = make('div', `lem-agent-unit lem-agent-${unit.kind}`);
        unit.form = null;
        this.update(unit);
        return unit.el;
    }

    // Nothing said, as yet or at all: an agent thinks without saying what, and what it does now is
    // told at the foot.
    empty(unit) {
        if (unit.kind === 'run') return this.tells(unit).length === 0;
        if (unit.kind !== 'message') return false;
        const item = this.model.items.get(unit.ids[0]);
        return item.role !== 'user' && item.text.trim() === '';
    }

    // Whether it is something to come back to.
    says(unit) { return unit.kind !== 'end' && !this.empty(unit); }

    // What a run tells of. A subagent's steps have no line at the foot.
    tells(unit) {
        const { running, writing } = this.model;
        const now = (i) => unit.lane === this.main && (running.has(i.id) || writing.has(i.id));
        return this.items(unit).filter((i) => !now(i) && (i.kind === 'tool' || i.text.trim() !== ''));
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
        else if (unit.kind === 'run') this.run(unit);
        else if (unit.kind === 'end') this.end(unit);
        else this.fold(unit, items);
    }

    newWords(code = null) {
        const paths = this.host.machine.readable ? { find: (s) => pathsIn(s, this.host.machine.paths), open: (p) => this.openPath(p) } : null;
        return markdown({ link: this.host.link, open: this.host.open, code, paths, nodes: WORD_NODES });
    }

    copyButton(text) {
        let timer = 0;
        const b = button('lem-agent-copy', undefined, async (e) => {
            if (!e.isTrusted || !(await this.host.copy(text()))) return;
            b.setAttribute('aria-label', 'Copied');
            clearTimeout(timer);
            timer = setTimeout(() => b.setAttribute('aria-label', 'Copy'), VIEW.copied);
        });
        b.setAttribute('aria-label', 'Copy');
        return b;
    }

    // The file words name, first of all one that the session has touched.
    openPath({ path, line }) {
        const touched = [...this.model.items.values()].filter((i) => i.kind === 'tool' && i.state === 'done' && FILES.has(i.name)).map((i) => pathOf(i.input));
        this.panel.read(meantPath(path, touched.filter((p) => p !== ''), this.model.session?.cwd ?? ''), line);
    }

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
            unit.el.append(body, this.copyButton(() => unit.form.text));
            unit.form = { body };
        }
        unit.el.classList.toggle('lem-agent-empty', this.empty(unit));
        // The user's own words are as typed, never read as Markdown; the files that end them are
        // shown as files, above them, as they were in the box.
        const { words, files } = user ? shownMessage(item.text, this.attached.get(item.id) ?? null) : { words: item.text, files: [] };
        if (user) this.files(unit, files);
        this.grow(unit, unit.form.body, words, () => (user ? plainWords() : this.newWords((box, source) => box.append(this.copyButton(source)))));
        unit.el.classList.toggle('lem-agent-whole', words.trim() !== '' && !this.model.writing.has(item.id));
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

    // A line that opens, and what it opens.
    opener(press) {
        const line = button('lem-agent-line', undefined, () => this.keep(line, press));
        const label = make('span', 'lem-agent-label');
        const meta = make('span', 'lem-agent-meta');
        line.append(label, meta);
        return { line, press: line, label, meta, body: make('div', 'lem-agent-body') };
    }

    // The line of a call on a file: a press on that opens the panel there, anywhere else on it the line.
    fileOpener(press) {
        const f = this.opener(press);
        const line = make('div', 'lem-agent-line');
        line.addEventListener('click', (e) => { if (e.target.closest('button') === null) f.press.click(); });
        f.press.className = 'lem-agent-word';
        f.press.replaceChildren();
        f.label.append(f.press);
        line.append(f.label, f.meta);
        return { ...f, line };
    }

    fileInto(form, verb, d, item) {
        form.press.textContent = verb;
        form.press.setAttribute('aria-label', `${verb} ${d.what}`);
        const open = CHANGES.has(item.name) ? () => this.panel.edit(this.turnOf.get(item.id)?.id ?? null, item.id)
            : this.host.machine.readable && pathOf(item.input) !== '' ? () => this.panel.read(fullPath(pathOf(item.input), this.model.session?.cwd ?? '')) : null;
        const file = item.state === 'done' && open !== null ? button('lem-agent-path', d.what, open) : make('span', 'lem-agent-path', d.what);
        if (form.file?.contains(document.activeElement)) form.press.focus({ preventScroll: true });
        form.file = file;
        form.label.replaceChildren(form.press, ' ', file);
    }

    // The calls between two of the agent's messages: in one line what worked, each of them in it
    // for a press, and under it what did not, each on a line of its own.
    run(unit) {
        const had = unit.el.contains(document.activeElement);
        unit.form ??= { head: null, rows: new Map() };
        unit.open ??= new Set();
        const items = this.tells(unit);
        const good = (i) => i.kind !== 'tool' || i.state === 'done';
        const worked = items.filter(good);
        const row = (i) => this.row(unit, i);
        const shown = [];
        if (worked.length > 1) {
            unit.opened ??= unit.open.has(worked[0].id);
            const f = unit.form.head ??= this.opener(() => {
                unit.opened = !unit.opened;
                this.run(unit);
            });
            const calls = worked.filter((i) => i.kind === 'tool');
            f.label.textContent = calls.length === 0 ? 'Thinking' : runLabel(calls, this.model.session?.cwd ?? '');
            f.line.setAttribute('aria-expanded', String(unit.opened));
            f.body.hidden = !unit.opened;
            arrange(f.body, unit.opened ? worked.map(row) : []);
            shown.push(f.line, f.body);
        } else shown.push(...worked.map(row));
        arrange(unit.el, [...shown, ...items.filter((i) => !good(i)).map(row)]);
        unit.el.classList.toggle('lem-agent-empty', items.length === 0);
        if (had && !unit.el.contains(document.activeElement) && document.hasFocus()) this.scroller.focus({ preventScroll: true });
    }

    // One call of a run, or one thought: its line, and what it was given and gave for a press.
    row(unit, item) {
        let row = unit.form.rows.get(item.id);
        if (row === undefined) {
            const el = make('div', 'lem-agent-step');
            const press = () => {
                if (!unit.open.delete(item.id)) unit.open.add(item.id);
                this.rowBody(row, this.model.items.get(item.id), unit.open.has(item.id));
            };
            const form = FILES.has(item.name) ? this.fileOpener(press) : this.opener(press);
            el.append(form.line);
            row = { el, form, said: '' };
            unit.form.rows.set(item.id, row);
        }
        // Without a result, and nothing says that it still runs.
        const lost = item.kind === 'tool' && !VERDICTS.has(item.state) && !this.model.running.has(item.id);
        const said = JSON.stringify([item.state, lost, item.text.length, item.patch?.length, item.input === null]);
        if (row.said === said && row.item === item) return row.el;
        row.said = said;
        row.item = item;
        const { label, meta } = row.form;
        meta.replaceChildren();
        if (item.kind === 'tool') {
            const d = deed(item, this.model.session?.cwd ?? '');
            const verb = lost ? d.tried : verbOf(d, item.state);
            if (FILES.has(item.name)) this.fileInto(row.form, verb, d, item);
            else deedInto(label, verb, d);
            row.el.dataset.state = lost ? 'stopped' : item.state;
            const word = lost ? 'No result' : STATE_WORDS[item.state];
            if (word !== '') meta.append(word);
            else if (CHANGES.has(item.name)) countsInto(meta, changeCounts(item));
        } else label.textContent = 'Thinking';
        this.rowBody(row, item, unit.open.has(item.id));
        return row.el;
    }

    rowBody(row, item, opened) {
        const f = row.form;
        f.press.setAttribute('aria-expanded', String(opened));
        f.line.classList.toggle('lem-agent-opened', opened);
        if (!opened) {
            // Not hidden: in Firefox each row that has a hidden one goes in slower the more there are.
            f.body.remove();
            return;
        }
        if (f.body.parentNode === null) f.line.after(f.body);
        if (item.kind === 'tool') this.callInto(f, f.body, item);
        else this.grow(row, f.body, item.text, () => this.newWords());
    }

    // How much a turn changed. What commands changed is not known.
    end(unit) {
        const edits = [...unit.turn.edits.values()].filter((e) => e !== null);
        unit.el.classList.toggle('lem-agent-empty', edits.length === 0);
        const sum = (k) => edits.reduce((n, e) => n + e[k], 0);
        const least = unit.turn.cut || edits.some((e) => e.cut) ? 'At least ' : '';
        if (unit.form === null) {
            const said = make('div', 'lem-agent-end-said');
            unit.form = { said };
            unit.el.append(said, button('lem-agent-review', 'Review', () => this.panel.review(unit.turn.id)));
        }
        const { said } = unit.form;
        said.replaceChildren(make('span', '', `${least}${fileCount(new Set(edits.map((e) => e.path)))} changed`));
        countsInto(said, { added: sum('added'), removed: sum('removed') });
    }

    // A subagent's line, with its steps under it, or that of a summary. What is in it is made when
    // it is opened, and again when it changes.
    fold(unit, items) {
        if (unit.form === null) {
            unit.form = this.opener(() => {
                unit.opened = !unit.opened;
                this.foldBody(unit);
            });
            unit.el.append(unit.form.line, unit.form.body);
        }
        const f = unit.form;
        const item = items[0];
        unit.opened ??= false;
        const steps = this.stepsOf(unit)?.steps ?? 0;
        f.label.textContent = unit.kind === 'loose' ? 'Subagent' : unit.kind === 'summary' ? 'Conversation compacted'
            : toolLabel(item, this.model.session?.cwd ?? '');
        f.meta.replaceChildren();
        if (steps > 0) f.meta.append(make('span', '', `${steps} ${steps === 1 ? 'step' : 'steps'}`));
        if (unit.kind === 'tool') {
            unit.el.dataset.state = item.state;
            if (STATE_WORDS[item.state] !== '') f.meta.append(make('span', '', STATE_WORDS[item.state]));
        }
        this.foldBody(unit);
    }

    stepsOf(unit) { return unit.kind === 'loose' ? this.lanes.get(unit.of) : unit.kind === 'tool' ? this.lanes.get(unit.ids[0]) : undefined; }

    foldBody(unit) {
        const f = unit.form;
        f.line.setAttribute('aria-expanded', String(unit.opened));
        f.body.hidden = !unit.opened;
        if (!unit.opened) return;
        const item = this.items(unit)[0];
        if (unit.kind === 'summary') {
            this.grow(unit, f.body, item.text, () => this.newWords());
            return;
        }
        const lane = this.stepsOf(unit);
        // Its own steps are drawn once and added to; the call above them only when it changed.
        if (unit.kind === 'tool') this.callInto(f, f.calls ??= f.body.appendChild(make('div')), item);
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

    // One call: what it was given and what came of it. Made again only when it changed.
    callInto(form, el, item) {
        const said = JSON.stringify([item.state, item.text.length, item.patch?.length, item.input === null]);
        if (form.said === said) return;
        form.said = said;
        el.replaceChildren(this.call(item));
    }

    call(item) {
        const box = make('div', 'lem-agent-call');
        const rows = CHANGES.has(item.name) ? diffRows(item) : [];
        if (rows.length > 0 || (CHANGES.has(item.name) && item.state === 'done')) diffInto(box, rows, this.keep);
        else if (item.name === 'Bash') {
            // The agent's own words for it, beside the command and never in its place.
            const about = member(item.input, 'description');
            if (about !== '') box.append(make('div', 'lem-agent-cut', shownText(about)));
            textInto(box, member(item.input, 'command'), this.keep);
        } else if (!READS.has(item.name) && !SEARCHES.has(item.name) && item.name !== 'WebFetch') {
            const given = inputText(item.input);
            if (given !== '') textInto(box, given, this.keep);
        }
        // A change that worked has said it all.
        if (item.text !== '' && !(CHANGES.has(item.name) && item.state === 'done')) textInto(box, item.text, this.keep);
        if (item.cut || item.resultCut) box.append(make('div', 'lem-agent-cut', CUT));
        return box;
    }

    // A question or an approval: a line while it is asked on the box and once it is answered. Whole
    // only while it is open and this page cannot answer it: then it is asked here alone.
    card(unit, item) {
        const inside = unit.el.contains(document.activeElement);
        unit.form = {};
        unit.el.replaceChildren();
        const told = item.state === 'open' && this.decides;
        unit.el.dataset.state = told ? 'told' : item.state;
        const cwd = this.model.session?.cwd ?? '';
        if (told) unit.el.append(make('div', 'lem-agent-answer', askedLabel(item)));
        else if (item.kind === 'question') {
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
        if (item.state === 'open' && !told) unit.el.append(button('lem-agent-answer-there', 'Answer in the terminal', () => this.peekTerminal()));
        if (inside && document.hasFocus()) this.scroller.focus({ preventScroll: true });
    }

    // What an open approval asks, all of it: here and where it is answered. Says whether all of it
    // could be drawn.
    approvalBody(el, item) {
        const cwd = this.model.session?.cwd ?? '';
        const command = item.name === 'Bash' ? member(item.input, 'command') : '';
        const about = command !== '' ? member(item.input, 'description') : '';
        const change = CHANGES.has(item.name);
        const asks = item.plan !== null ? 'Approve this plan?' : command !== '' ? 'Run this command?'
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
            whole(command);
            if (about !== '') el.append(make('div', 'lem-agent-cut', shownText(about)));
        }
        const rest = inputText(item.input, item.plan !== null ? ['plan'] : command !== '' ? ['command', ...(about !== '' ? ['description'] : [])] : [], true);
        if (rest !== '') whole(rest);
        if (item.cut || !drawn) el.append(make('div', 'lem-agent-cut', CUT));
        return drawn;
    }
}
