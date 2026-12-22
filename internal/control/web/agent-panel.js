// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The panel beside the conversation: what the agent changed, as a list of files with their changes
// in it, and one file's changes alone. It opens, closes and moves for the user only, and what
// arrives while it is read moves nothing in sight.
// Everything drawn is hostile text (agent-view.js) and becomes text nodes only. A line pressed
// writes the file's name and its number in the message, so a name goes there only when it reads as
// what it is (lineRef). Names are kept with the panel alone; the browser stores its width.

import { CUT, arrange, button, countsInto, diffLines, diffRows, make, shortPath, shownText } from './agent-diff.js';
import { fullPath, nameFrom, quotePath, quoted } from './paths.js';

// split: the pane's width from which the panel stands beside the conversation, and does not cover
// it. side: the least either has then. rows: how many of a file are drawn at a time, and most at
// all.
export const PANEL = Object.freeze({ split: 720, side: 360, step: 24, rows: 1000, most: 20000, name: 1024 });
const WIDTH_KEY = 'lem.term.agent.panel.v1';

export function storedWidth(raw) {
    return typeof raw === 'string' && /^\d{3,5}$/.test(raw) && Number(raw) >= PANEL.side ? Number(raw) : null;
}

// How wide the panel is in a pane of `room`, 0 where it covers the conversation. kept: the width
// chosen, null for the middle.
export function panelWidth(room, kept) {
    if (room < PANEL.split) return 0;
    return Math.max(PANEL.side, Math.min(room - PANEL.side, kept ?? Math.round(room / 2)));
}

// The key that opens and closes the panel.
export function panelKey(e) {
    return e.isTrusted === true && !e.isComposing && (e.key === 'e' || e.key === 'E') && e.shiftKey && !e.altKey && e.ctrlKey !== e.metaKey;
}

// What a name in a message may not have in it: what cannot be seen or told from a space, what
// breaks or turns the line, what would write a tag, which the agent reads as said by its own
// program, and an @ after a space, which has the agent read another file and which no quote stops.
const NOT_PLAIN = /[\p{C}\p{DI}\p{Zl}\p{Zp}\u2800<>]|(?! )\p{Zs}| @/u;

// Lines of a file as a message names them, null for a name that is not plain text. A name is one
// word, so that none of it reads as the user's own. A / at the head of a message is a command, and a
// : in a name would be taken for the line's.
export function lineRef(path, cwd, from, to = from) {
    if (path === '' || path.length > PANEL.name || NOT_PLAIN.test(path)) return null;
    const name = nameFrom(path, cwd);
    return `${/^\/|:/.test(name) ? quoted(name) : quotePath(name)}:${from}${to === from ? '' : `-${to}`}`;
}

// The changes by file, in the order each was first made: Map of key to { key, path, edits, cut,
// added, removed }. edits: { id, item, path, cut, added, removed } each, path as fileOf gives it.
export function byFile(edits) {
    const files = new Map();
    for (const e of edits) {
        const key = typeof e.path === 'string' ? e.path : `\0${e.id}`;
        const f = files.get(key) ?? { key, path: typeof e.path === 'string' ? e.path : '', edits: [], cut: false, added: 0, removed: 0 };
        f.edits.push(e);
        f.cut ||= e.cut;
        f.added += e.added;
        f.removed += e.removed;
        files.set(key, f);
    }
    return files;
}

// The changes whose lines are where they say: of each file the last one, by id. A later one moves or
// replaces them, and one whose file is not known may be of any. What was changed by other means, a
// command or the user's editor, is not told here.
export function lastEdits(edits, cwd) {
    const last = new Map();
    for (const { id, path } of edits) {
        if (typeof path !== 'string' || path === '') last.clear();
        else last.set(fullPath(path, cwd), id);
    }
    return new Set(last.values());
}

// Where the panel is: at the changes of one turn (its id) or of the whole session (null), in the
// list (file: null) or at one file. open: the files unfolded in the list. rows: how many of a
// file's are drawn. list, top: how far each of the two is scrolled.
const newPlace = (turn) => ({ turn, file: null, open: null, rows: new Map(), list: 0, top: 0 });

const onOneLine = (s) => shownText(s).replace(/[\t\n]/g, '\ufffd');

// The folder and the name, cut at the start where there is no room: the name is what tells it.
function nameInto(el, path, cwd) {
    const shown = path === '' ? 'A file' : onOneLine(shortPath(path, cwd));
    const at = shown.lastIndexOf('/') + 1;
    const all = make('bdi');
    all.append(make('span', 'lem-agent-panel-folder', shown.slice(0, at)), make('b', '', shown.slice(at)));
    el.replaceChildren(all);
    el.title = shown;
}

// How many lines, and that there are more where a part was cut off on its way.
function linesInto(el, { cut, added, removed }) {
    if (cut && added + removed > 0) el.append(make('span', 'lem-agent-panel-least', 'at least'));
    countsInto(el, { added, removed });
}

const coarse = () => matchMedia('(pointer: coarse)').matches;
// A field's focus raises a phone's keyboard, which only a press on it may.
const coarseField = (e) => coarse() && e.matches('textarea, input');

const WORDS = { '+': 'Added', '-': 'Removed' };

// host: what the view does for the panel.
//   edits(turn), cut(turn)   the changes that worked, and whether older ones are no longer held
//   box                      the message box
//   lay(change)              changes the panel's room, with the conversation kept where it is read
//   away()                   gives the keys to the conversation
//   loading()                what is known is not whole yet
export class AgentPanel {
    constructor(host) {
        this.host = host;
        this.whole = newPlace(null);
        this.place = this.whole;
        this.session = null;
        this.cwd = '';
        this.frame = 0;
        this.from = null;
        this.sections = new Map();
        this.blocks = new WeakMap();
        // The lines last pressed: { block, a, b, ref }, rows of one change, a pressed first.
        this.pick = null;
        this.kept = null;
        try {
            this.kept = storedWidth(localStorage.getItem(WIDTH_KEY));
        } catch (e) {
        }
        this.build();
    }

    get open() { return !this.element.hidden; }
    has(node) { return this.element.contains(node); }

    build() {
        this.element = make('aside', 'lem-agent-panel');
        this.element.setAttribute('aria-label', 'Files');
        this.element.hidden = true;
        const head = make('div', 'lem-agent-panel-head');
        const shut = button('lem-agent-panel-shut', undefined, () => this.close());
        shut.setAttribute('aria-label', 'Close files');
        this.prev = button('lem-agent-panel-back', undefined, () => this.back());
        this.title = make('h2');
        head.append(shut, this.prev, this.title);
        this.body = make('div', 'lem-agent-panel-body');
        this.body.tabIndex = 0;
        this.body.setAttribute('role', 'region');
        this.note = make('p', 'lem-agent-panel-note');
        this.element.append(this.divider(), head, this.body);

        this.body.addEventListener('scroll', () => {
            if (this.open) this.place[this.place.file === null ? 'list' : 'top'] = this.body.scrollTop;
        }, { passive: true });
        this.body.addEventListener('keydown', (e) => this.key(e));
        this.body.addEventListener('mousedown', (e) => {
            // It would select the text from the line before to this one.
            if (e.shiftKey && this.lineAt(e.target) !== null) e.preventDefault();
        });
        this.body.addEventListener('click', (e) => {
            const line = this.lineAt(e.target);
            const text = getSelection();
            // Text was selected, by a drag or a second press.
            if (line === null || e.detail > 1 || (!e.shiftKey && !text.isCollapsed && text.containsNode(line, true))) return;
            this.press(line, e.shiftKey);
            if (!coarse() && this.host.box.takes) this.host.box.focus();
        });
    }

    // --- Its width ---

    divider() {
        const d = this.split = make('div', 'lem-agent-panel-split');
        d.tabIndex = 0;
        d.setAttribute('role', 'separator');
        d.setAttribute('aria-orientation', 'vertical');
        d.setAttribute('aria-label', 'Width of files');
        const wide = () => this.element.getBoundingClientRect();
        d.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            d.setPointerCapture(e.pointerId);
            const { right } = wide();
            const by = d.getBoundingClientRect().left + d.offsetWidth / 2 - e.clientX;
            let moved = false;
            const move = (m) => {
                moved = true;
                this.widen(right - m.clientX - by);
            };
            const end = () => {
                d.removeEventListener('pointermove', move);
                if (moved) this.keepWidth();
            };
            d.addEventListener('pointermove', move);
            d.addEventListener('lostpointercapture', end, { once: true });
        });
        d.addEventListener('dblclick', () => {
            this.widen(null);
            this.keepWidth();
        });
        d.addEventListener('keydown', (e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            this.widen(wide().width + (e.key === 'ArrowLeft' ? PANEL.step : -PANEL.step));
            this.keepWidth();
        });
        return d;
    }

    widen(px) {
        this.kept = px === null ? null : Math.round(px);
        this.host.lay(() => {});
    }

    // As wide as it came to be, not as far as the pointer went.
    keepWidth() {
        try {
            if (this.kept === null) localStorage.removeItem(WIDTH_KEY);
            else localStorage.setItem(WIDTH_KEY, String(this.kept = this.px));
        } catch (e) {
        }
    }

    // The panel's width in a pane of `room`, 0 where it covers the conversation or is not open.
    fit(room) {
        this.px = this.open ? panelWidth(room, this.kept) : 0;
        this.element.style.width = this.px > 0 ? `${this.px}px` : '';
        this.split.hidden = this.px === 0;
        for (const [k, v] of [['valuemin', PANEL.side], ['valuemax', room - PANEL.side], ['valuenow', this.px]]) this.split.setAttribute(`aria-${k}`, String(v));
        return this.px;
    }

    // --- Opening and closing ---

    // What the turn changed.
    review(turn) {
        this.go(this.at(turn), null);
    }

    // One change, in its file.
    edit(turn, id) {
        const file = [...byFile(this.host.edits(turn)).values()].find((f) => f.edits.some((e) => e.id === id));
        if (file === undefined) return;
        this.go(this.at(turn), file.key, id);
    }

    // Where it was left; asked for while it is open, all that was changed in the session.
    files() {
        const place = this.open ? this.whole : this.place;
        this.go(place, place.file);
    }

    toggle() {
        if (this.open) this.close();
        else this.files();
    }

    at(turn) { return this.place.turn === turn ? this.place : turn === null ? this.whole : newPlace(turn); }

    go(place, file, id = null) {
        if (!this.has(document.activeElement)) this.from = document.activeElement;
        this.place = place;
        place.file = file;
        if (!this.open) this.host.lay(() => { this.element.hidden = false; });
        this.draw(id);
        this.body.focus({ preventScroll: true });
    }

    back() {
        const { file } = this.place;
        this.place.file = null;
        this.draw();
        (this.sections.get(file)?.row ?? this.body).focus();
    }

    // Once it is closed the keys are where they were before it had them.
    close() {
        if (!this.open) return;
        const had = this.has(document.activeElement);
        this.host.lay(() => { this.element.hidden = true; });
        this.clear();
        const { from } = this;
        this.from = null;
        if (!had) return;
        if (from !== document.body && from?.isConnected && !coarseField(from)) from.focus({ preventScroll: true });
        if (document.activeElement !== from || from === document.body) this.host.away();
    }

    // Of another session nothing is remembered.
    of(session) {
        this.cwd = session?.cwd ?? '';
        const id = session?.id ?? null;
        if (id === this.session) return;
        this.session = id;
        this.whole = newPlace(null);
        this.place = this.whole;
        this.pick = null;
        if (this.open) this.draw();
    }

    // No session is shown any more: nothing of it stays.
    end() {
        this.element.hidden = true;
        this.of(null);
        this.clear();
        this.title.replaceChildren();
    }

    // --- Drawing ---

    clear() {
        cancelAnimationFrame(this.frame);
        this.frame = 0;
        this.sections.clear();
        this.body.replaceChildren();
    }

    // Something of what it shows changed.
    soon() {
        if (!this.open || this.frame !== 0) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            if (!this.host.loading()) this.hold(() => this.fill());
        });
    }

    // Anew, at the place it is in; id: at that change.
    draw(id = null) {
        this.clear();
        const { place } = this;
        const top = place.file === null ? place.list : place.top;
        let drawn = this.fill();
        while (id !== null && !drawn.includes(id) && this.more(place.file)) drawn = this.fill();
        const block = id === null ? undefined : this.sections.get(place.file)?.changes.get(id);
        const first = block?.el === this.sections.get(place.file)?.diff.firstElementChild;
        this.body.scrollTop = id === null ? top : first || block === undefined ? 0
            : this.body.scrollTop + block.el.getBoundingClientRect().top - this.body.getBoundingClientRect().top;
    }

    // One more go of a file's rows; whether there may be any.
    more(file) {
        const n = this.place.rows.get(file) ?? PANEL.rows;
        if (n >= PANEL.most) return false;
        this.place.rows.set(file, n + PANEL.rows);
        return true;
    }

    // Changes what is drawn under fn with the first line in sight kept where it is.
    hold(fn) {
        const { top } = this.body.getBoundingClientRect();
        const on = [];
        const next = (e) => [...e.children].find((c) => c.getBoundingClientRect().bottom > top);
        for (let e = next(this.body); e !== undefined; e = next(e)) on.unshift(e);
        const tops = on.map((e) => e.getBoundingClientRect().top);
        const had = this.body.contains(document.activeElement);
        fn();
        // What had the keys is drawn anew, or no longer there.
        if (had && !this.body.contains(document.activeElement)) this.body.focus({ preventScroll: true });
        const i = on.findIndex((e) => e.isConnected);
        if (i >= 0) this.body.scrollTop += on[i].getBoundingClientRect().top - tops[i];
    }

    // Brings what is drawn up to what is known; the ids of the changes drawn.
    fill() {
        const { place, host } = this;
        const files = byFile(host.edits(place.turn));
        this.last = lastEdits(host.edits(null), this.cwd);
        if (this.pick !== null && !this.last.has(this.pick.id)) this.pick = null;
        const by = place.turn === null ? 'Edited in this session' : 'Edited in this reply';
        const alone = place.file !== null;
        this.element.classList.toggle('lem-agent-panel-one', alone);
        this.prev.hidden = !alone;
        this.prev.setAttribute('aria-label', `Back to ${by}`);
        if (alone) nameInto(this.title, files.get(place.file)?.path ?? this.title.title, this.cwd);
        else {
            const sum = (k) => [...files.values()].reduce((n, f) => n + f[k], 0);
            this.title.replaceChildren(make('span', '', by));
            this.title.removeAttribute('title');
            linesInto(this.title, { cut: host.cut(place.turn) || [...files.values()].some((f) => f.cut), added: sum('added'), removed: sum('removed') });
            if (files.size > 0) place.open ??= new Set([files.keys().next().value]);
        }
        const shown = alone ? [...files.values()].filter((f) => f.key === place.file) : [...files.values()];
        const drawn = shown.flatMap((f) => this.section(f, alone));
        for (const key of this.sections.keys()) if (!files.has(key)) this.sections.delete(key);
        this.note.textContent = host.cut(place.turn) ? 'Older changes are only in the terminal' : shown.length === 0 ? 'Nothing edited yet' : '';
        arrange(this.body, [...(this.note.textContent === '' ? [] : [this.note]), ...shown.map((f) => this.sections.get(f.key).el)]);
        this.body.setAttribute('aria-label', alone ? this.title.title : by);
        this.mark();
        return drawn;
    }

    section(file, alone) {
        const { place } = this;
        let s = this.sections.get(file.key);
        if (s === undefined) {
            s = { el: make('section'), row: null, diff: make('div', 'lem-agent-panel-diff'), changes: new Map(), more: null, said: '' };
            if (!alone) {
                s.row = button('lem-agent-panel-file', undefined, () => {
                    if (!place.open.delete(file.key)) place.open.add(file.key);
                    this.fill();
                });
                s.name = make('span', 'lem-agent-panel-name');
                s.count = make('span', 'lem-agent-meta');
                s.row.append(s.name, s.count);
            }
            this.sections.set(file.key, s);
        }
        const open = alone || place.open.has(file.key);
        const said = JSON.stringify([this.cwd, open, file.cut, file.added, file.removed]);
        if (said === s.said && !open) return [];
        if (said !== s.said && s.row !== null) {
            nameInto(s.name, file.path, this.cwd);
            s.count.replaceChildren();
            linesInto(s.count, file);
            s.row.setAttribute('aria-expanded', String(open));
        }
        s.said = said;
        arrange(s.el, [...(s.row === null ? [] : [s.row]), ...(open ? [s.diff] : [])]);
        if (open) return this.changes(s, file);
        // What is folded away is made again when it is opened.
        s.changes.clear();
        s.diff.replaceChildren();
        return [];
    }

    // The changes of one file, each in a block of its own, as far as they are drawn.
    changes(s, file) {
        const limit = this.place.rows.get(file.key) ?? PANEL.rows;
        const els = [];
        const drawn = [];
        let total = 0;
        for (const { id, item } of file.edits) {
            if (total > limit) break;
            const said = JSON.stringify([this.cwd, this.last.has(id), item.patch?.length, item.cut, item.resultCut]);
            let b = s.changes.get(id);
            if (b === undefined || b.said !== said) {
                b = this.block(id, item, file.path);
                b.said = said;
                s.changes.set(id, b);
            }
            const to = Math.min(b.rows.length, limit - total);
            total += b.rows.length;
            if (to === 0 && b.rows.length > 0) break;
            this.rows(b, to);
            els.push(b.el, ...(b.cut !== null && to === b.rows.length ? [b.cut] : []));
            drawn.push(id);
        }
        if (total > limit) {
            s.more ??= button('lem-agent-all', 'Show more', () => {
                this.more(file.key);
                this.fill();
                if (!s.more.isConnected) this.body.focus({ preventScroll: true });
            });
            els.push(limit < PANEL.most ? s.more : s.end ??= make('div', 'lem-agent-panel-note', CUT));
        }
        arrange(s.diff, els);
        const kept = new Set(drawn);
        for (const id of s.changes.keys()) if (!kept.has(id)) s.changes.delete(id);
        return drawn;
    }

    block(id, item, path) {
        const { cwd } = this;
        const el = make('div', 'lem-agent-panel-change');
        const lines = diffLines(item);
        const b = { id, el, path, cwd, rows: diffRows(item), lines, cut: item.cut || item.resultCut ? make('div', 'lem-agent-panel-note', CUT) : null, picks: this.last.has(id) && lineRef(path, cwd, 1) !== null };
        const most = lines.reduce((n, l) => Math.max(n, l ?? 0), 0);
        el.style.setProperty('--digits', String(Math.max(3, String(most).length)));
        if (b.picks) {
            el.setAttribute('role', 'listbox');
            el.setAttribute('aria-multiselectable', 'true');
            el.setAttribute('aria-label', `Changes in ${onOneLine(shortPath(path, cwd))}`);
        }
        this.blocks.set(el, b);
        return b;
    }

    // Draws the rows of a change up to `to`. One can be picked where it is a line of the file as the
    // file's last change left it: a line taken out has the number of another.
    rows(b, to) {
        const from = b.el.childElementCount;
        if (from >= to) return;
        const all = document.createDocumentFragment();
        for (let i = from; i < to; i++) {
            const [m, text] = b.rows[i];
            const line = b.lines[i];
            const row = make('div', { '+': 'lem-agent-add', '-': 'lem-agent-del', '@': 'lem-agent-gap' }[m] ?? '');
            const shown = shownText(text);
            row.append(make('i', '', line === null ? '' : String(line)), make('span', '', m === '@' ? '⋯' : shown));
            if (m === '@') row.setAttribute('aria-hidden', 'true');
            else if (b.picks) {
                row.setAttribute('role', 'option');
                if (m in WORDS) row.setAttribute('aria-label', `${WORDS[m]}${line === null ? '' : ` ${line}`}: ${shown}`);
                if (m === '-' || line === null) row.setAttribute('aria-disabled', 'true');
                else {
                    row.setAttribute('aria-selected', 'false');
                    row.tabIndex = b.stop === undefined ? 0 : -1;
                    b.stop ??= row;
                }
            }
            all.append(row);
        }
        b.el.append(all);
    }

    // --- Picking lines ---

    lineAt(node) { return node instanceof Element ? node.closest('.lem-agent-panel-change > [aria-selected]') : null; }

    toLine(row) {
        const b = this.blocks.get(row.parentNode);
        b.stop.tabIndex = -1;
        b.stop = row;
        row.tabIndex = 0;
        row.focus();
    }

    // A press names the line in the message, and one more makes it a range while nothing is written
    // after it, or with Shift. A press on what is picked takes it out again.
    press(row, extend) {
        const { box } = this.host;
        if (!box.takes) return;
        const b = this.blocks.get(row.parentNode);
        const i = [...b.el.children].indexOf(row);
        const was = this.pick !== null && box.refers(this.pick.ref) ? this.pick : null;
        const same = was !== null && was.id === b.id;
        if (same && !extend && i >= Math.min(was.a, was.b) && i <= Math.max(was.a, was.b)) {
            this.pick = null;
            box.refer(was.ref, '');
        } else {
            const grows = same && (extend || (was.a === was.b && box.endsIn(was.ref)));
            const a = grows ? was.a : i;
            const [from, to] = [Math.min(a, i), Math.max(a, i)];
            this.pick = { id: b.id, a, b: i, ref: lineRef(b.path, b.cwd, b.lines[from], b.lines[to]) };
            box.refer(grows ? was.ref : null, this.pick.ref);
        }
        this.mark();
    }

    // The message changed: a line it names no more is not picked.
    typed() {
        if (this.pick === null || this.host.box.refers(this.pick.ref)) return;
        this.pick = null;
        this.mark();
    }

    mark() {
        for (const e of this.body.querySelectorAll('.lem-agent-panel-picked')) {
            e.classList.remove('lem-agent-panel-picked');
            if (e.hasAttribute('aria-selected')) e.setAttribute('aria-selected', 'false');
        }
        this.element.classList.toggle('lem-agent-panel-picks', this.host.box.takes);
        if (this.pick === null) return;
        const { id, a, b } = this.pick;
        for (const s of this.sections.values()) {
            for (const e of [...(s.changes.get(id)?.el.children ?? [])].slice(Math.min(a, b), Math.max(a, b) + 1)) {
                e.classList.add('lem-agent-panel-picked');
                if (e.hasAttribute('aria-selected')) e.setAttribute('aria-selected', 'true');
            }
        }
    }

    // Up and down go through the files and the lines that can be picked; anywhere else they scroll.
    key(e) {
        if (e.ctrlKey || e.altKey || e.metaKey || e.target === this.body) return;
        const line = this.lineAt(e.target);
        if (line !== null && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            if (!e.repeat) this.press(line, e.shiftKey);
            return;
        }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const stops = [...this.body.querySelectorAll('.lem-agent-panel-file, .lem-agent-all, .lem-agent-panel-change > [aria-selected]')];
        const at = stops.indexOf(e.target);
        if (at < 0) return;
        e.preventDefault();
        const next = stops[at + (e.key === 'ArrowDown' ? 1 : -1)];
        if (next === undefined) return;
        if (this.lineAt(next) === null) {
            if (!e.shiftKey) next.focus();
            return;
        }
        if (e.shiftKey && line !== null) {
            if (next.parentNode !== line.parentNode) return;
            const { id } = this.blocks.get(line.parentNode);
            if (this.pick?.id !== id || !this.host.box.refers(this.pick.ref)) this.press(line, false);
            this.press(next, true);
        }
        this.toLine(next);
    }
}
