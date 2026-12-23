// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The panel beside the conversation: what the agent changed, as a list of files with their changes
// in it; all files of the session's folder (agent-files.js); and one file alone, its changes or as it
// is on the machine (agent-file.js). It opens, closes and moves for the user only, and what arrives
// while it is read moves nothing in sight.
// Everything drawn is hostile text (agent-view.js) and becomes text nodes only. A line pressed
// writes the file's name and its number in the message, so a name goes there only when it reads as
// what it is (nameRef). Names are kept with the panel alone; the browser stores its width, and its
// history a number.

import { CUT, arrange, button, diffLines, diffRows, linesInto, make, shortPath, shownText } from './agent-diff.js';
import { PanelFile } from './agent-file.js';
import { FileTree } from './agent-files.js';
import { homeShort } from './folder.js';
import { fullPath, nameFrom, quotePath, quoted } from './paths.js';
import { drawnByName } from './viewer.js';

// split: the pane's width from which the panel stands beside the conversation, and does not cover
// it. side: the least either has then. rows: how many of a file are drawn at a time, and most at
// all. steps: how many Back goes through.
export const PANEL = Object.freeze({ split: 720, side: 360, step: 24, rows: 1000, most: 20000, name: 1024, steps: 50 });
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

// A file as a message names it, null for a name that is not plain text. A name is one word, so that
// none of it reads as the user's own. A / at the head of a message is a command, and a : in a name
// would be taken for the line's.
export function nameRef(path, cwd) {
    if (path === '' || path.length > PANEL.name || NOT_PLAIN.test(path)) return null;
    const name = nameFrom(path, cwd);
    return /^\/|:/.test(name) ? quoted(name) : quotePath(name);
}

// Lines of it.
export function lineRef(path, cwd, from, to = from) {
    const name = nameRef(path, cwd);
    return name === null ? null : `${name}:${from}${to === from ? '' : `-${to}`}`;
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

// The changes whose lines are where they say: of each file the last one, as whole path to id, and
// under '' one whose file is not known: it may be of any. A later one moves or replaces the lines of
// one before. What was changed by other means, a command or the user's editor, is not told here.
export function lastEdits(edits, cwd) {
    const last = new Map();
    for (const { id, path } of edits) {
        if (typeof path !== 'string' || path === '') {
            last.clear();
            last.set('', id);
        } else last.set(fullPath(path, cwd), id);
    }
    return last;
}

// Where the panel is: at the changes of one turn (its id) or of the whole session (null), in a list
// (one: null) or at one file. all: whether that list, or the one the file came from, is All files,
// null until one is shown. open: the files unfolded in the list. rows: how many of a
// file's are drawn. list: how far it is scrolled.
const newPlace = (turn) => ({ turn, one: null, all: null, open: null, rows: new Map(), list: 0 });
// One file: file as byFile keys it, or its path. face: 'changes', 'source' or 'preview'. line: the
// one it was opened at, 0 for none. tops: how far each face is scrolled, once it has been.
const newOne = (file, face, line = 0) => ({ file, face, line, tops: {} });
const FACES = { changes: 'Changes', source: 'Source', preview: 'Preview' };

// What a phone's Back and its swipe go through, where the panel covers the conversation. The
// browser's history is given a number for each step and nothing else; what it stands for is here.
// A step is any value, null the panel closed; show(step) shows one.
export class Trail {
    constructor(history, show) {
        this.history = history;
        this.show = show;
        this.steps = new Map();
        this.now = null;
        this.at = Trail.number(history.state);
        // The last step given to the history: past it there is none of the panel's.
        this.top = 0;
        // How long the history was with this page's last step in it, 0 for not known.
        this.length = 0;
        this.leaving = false;
    }

    static number(state) { return Number.isSafeInteger(state) && state > 0 ? state : 0; }

    go(step) {
        if (step === this.now) return;
        if (this.leaving) {
            this.stay(step);
            return;
        }
        try {
            this.history.pushState(this.at + 1, '');
        } catch (e) {
            // Safari takes only so many in half a minute.
            this.stay(step);
            return;
        }
        this.top = ++this.at;
        this.length = this.history.length;
        for (const n of this.steps.keys()) if (n > this.at || n <= this.at - PANEL.steps) this.steps.delete(n);
        this.stay(step);
    }

    // In the place of the step before it.
    stay(step) {
        this.now = step;
        this.steps.set(this.at, step);
    }

    // Closed by its own controls: none of it is gone back to. The history is the whole window's: its
    // steps are taken out of it only where no other has come after them. One that came after a Back in
    // the panel took the place of its later steps, and the length does not tell. A browser holds 50.
    clear() {
        this.now = null;
        this.steps.clear();
        if (this.at === 0 || this.at !== this.top || this.leaving || this.history.length !== this.length || this.length >= 50) return;
        const { at } = this;
        this.leaving = true;
        this.at = 0;
        this.history.go(-at);
    }

    popped(state) {
        const back = Trail.number(state) < this.at;
        this.at = Trail.number(state);
        this.leaving = false;
        const step = this.steps.get(this.at) ?? null;
        // One left in the history: the press was for what is before it.
        if (step === this.now) {
            if (back) this.history.back();
            return;
        }
        this.now = step;
        this.show(step);
    }
}
// As agent.css has the panel a sheet over the conversation.
const SHEET = '(pointer: coarse) and (max-width: 599px)';

const onOneLine = (s) => shownText(s).replace(/[\t\n]/g, '\ufffd');

// The folder and the name, cut at the start where there is no room: the name is what tells it.
function nameInto(el, path, cwd) {
    const shown = path === '' ? 'A file' : onOneLine(shortPath(path, cwd));
    if (el.title === shown) return;
    const at = shown.lastIndexOf('/') + 1;
    const all = make('bdi');
    all.append(make('span', 'lem-agent-panel-folder', shown.slice(0, at)), make('b', '', shown.slice(at)));
    el.replaceChildren(all);
    el.title = shown;
}

const coarse = () => matchMedia('(pointer: coarse)').matches;
// A field's focus raises a phone's keyboard, which only a press on it may.
const coarseField = (e) => coarse() && e.matches('textarea, input');

const WORDS = { '+': 'Added', '-': 'Removed' };

// host: what the view does for the panel.
//   edits(turn), cut(turn)   the changes that worked, and whether older ones are no longer held
//   box                      the message box
//   machine                  its files, as agent-file.js reads them, and readable, whether they are
//                            this page's to read, download(path, size, progress), copyPath(path)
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
        // What was changed last as the file shown was read (lastEdits).
        this.asOf = new Map();
        this.frame = 0;
        this.from = null;
        this.trail = new Trail(history, (step) => (step === null ? this.shut() : this.show(step.place, step.one, step.all)));
        this.sections = new Map();
        // The download on its way: { path, said }.
        this.saving = null;
        this.blocks = new WeakMap();
        // The lines last pressed: { id, a, b, ref }, rows of one change or lines of a file, a first.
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
        this.name = button('lem-agent-panel-menu-name', undefined, () => (this.menu.hidden ? this.openMenu() : this.closeMenu(true)));
        this.label = make('span', 'lem-agent-panel-label');
        this.name.append(this.label);
        this.name.setAttribute('aria-haspopup', 'menu');
        this.name.setAttribute('aria-expanded', 'false');
        this.menu = make('div', 'lem-agent-panel-menu');
        this.menu.setAttribute('role', 'menu');
        this.menu.hidden = true;
        const named = make('div', 'lem-agent-panel-named');
        named.append(this.title, this.menu);
        this.percent = make('span', 'lem-agent-panel-percent');
        this.tabs = make('div', 'lem-agent-panel-faces');
        this.tabs.setAttribute('role', 'group');
        this.tabs.setAttribute('aria-label', 'Show');
        this.lists = make('div', 'lem-agent-panel-lists');
        this.lists.setAttribute('role', 'group');
        this.lists.setAttribute('aria-label', 'Files');
        this.edited = button('lem-agent-panel-list', undefined, () => this.list(false));
        this.all = button('lem-agent-panel-list', 'All files', () => this.list(true));
        this.lists.append(this.edited, this.all);
        head.append(shut, this.prev, named, this.lists, this.percent, this.tabs);
        this.tools = make('div', 'lem-agent-panel-tools');
        this.folder = make('bdi');
        this.dots = button('lem-agent-panel-dots', 'Hidden files', () => {
            this.host.machine.hidden = !this.host.machine.hidden;
            this.hold(() => this.fill());
        });
        this.tools.append(this.folder, this.dots);
        this.named = named;
        this.body = make('div', 'lem-agent-panel-body');
        this.body.tabIndex = 0;
        this.body.setAttribute('role', 'region');
        this.note = make('p', 'lem-agent-panel-note');
        this.element.append(this.divider(), head, this.tools, this.body);
        this.file = new PanelFile(this.body, this.host.machine);
        this.tree = new FileTree(this.host.machine, {
            open: (path) => this.read(path),
            changed: () => [...byFile(this.host.edits(null)).values()].filter((f) => f.path !== '').map((f) => ({ ...f, path: fullPath(f.path, this.cwd) })),
            redraw: () => {
                if (!this.open || this.place.one !== null || !this.place.all) return;
                this.hold(() => this.fill());
                this.tree.settle();
            },
            keys: () => document.hasFocus() && (document.activeElement === document.body || this.has(document.activeElement)),
        });
        // Whoever goes elsewhere meanwhile is not brought to the file marked.
        for (const type of ['wheel', 'pointerdown', 'keydown']) this.body.addEventListener(type, () => { this.tree.wanted = false; }, { passive: true, capture: true });
        addEventListener('popstate', (e) => this.trail.popped(e.state));

        this.body.addEventListener('scroll', () => {
            const { one } = this.place;
            if (!this.open) return;
            if (one === null && this.place.all) this.tree.top = this.body.scrollTop;
            else if (one === null) this.place.list = this.body.scrollTop;
            else if (one.face === 'changes' || this.file.ready) one.tops[one.face] = this.body.scrollTop;
            this.file.scrolled();
        }, { passive: true });
        this.menu.addEventListener('keydown', (e) => this.menuKey(e));
        document.addEventListener('pointerdown', (e) => {
            if (!this.menu.hidden && !named.contains(e.target)) this.closeMenu();
        }, true);
        this.body.addEventListener('keydown', (e) => this.key(e));
        this.body.addEventListener('mousedown', (e) => {
            // It would select the text from the line before to this one.
            if (e.shiftKey && (this.lineAt(e.target) !== null || this.file.layer?.parentNode.contains(e.target))) e.preventDefault();
        });
        this.body.addEventListener('click', (e) => {
            const row = this.lineAt(e.target);
            const line = row ?? (this.file.layer === null ? null : e.target.closest('.lem-viewer-code'));
            const text = getSelection();
            // Text was selected, by a drag or a second press.
            if (line === null || e.detail > 1 || (!e.shiftKey && !text.isCollapsed && text.containsNode(line, true))) return;
            if (row === null) this.file.point(this.file.lines.at(e.clientY));
            this.press(row === null ? this.lineSpot(this.file.at) : this.rowSpot(row), e.shiftKey);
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
        this.go(this.at(turn), null, false);
    }

    // One change, in its file.
    edit(turn, id) {
        const file = [...byFile(this.host.edits(turn)).values()].find((f) => f.edits.some((e) => e.id === id));
        if (file !== undefined) this.go(this.at(turn), newOne(file.key, 'changes'), false, id);
    }

    // The file at a whole path, at that line of it.
    read(path, line = 0) {
        const cwd = this.cwd;
        const edited = [...byFile(this.host.edits(null)).values()].find((f) => f.path !== '' && fullPath(f.path, cwd) === path);
        this.go(this.whole, this.asItIs(edited?.key ?? path, path, line), true);
    }

    asItIs(key, path, line = 0) { return newOne(key, line === 0 && drawnByName(path) ? 'preview' : 'source', line); }

    // Where it was left; asked for while it is open, all that was changed in the session.
    files() {
        const place = this.open ? this.whole : this.place;
        this.go(place, place.one, place.all);
    }

    toggle() {
        if (this.open) this.close();
        else this.files();
    }

    at(turn) { return this.place.turn === turn ? this.place : turn === null ? this.whole : newPlace(turn); }

    // Shown for a press, and so a step that Back takes again.
    go(place, one, all, id = null) {
        this.show(place, one, all, id);
        this.step(matchMedia(SHEET).matches);
    }

    step(on) {
        const { place } = this;
        const step = { place, one: place.one, all: place.all };
        const { now } = this.trail;
        if (now?.place === step.place && now.one === step.one && now.all === step.all) return;
        if (on) this.trail.go(step);
        else this.trail.stay(step);
    }

    show(place, one, all, id = null) {
        if (!this.has(document.activeElement)) this.from = document.activeElement;
        this.closeMenu();
        const left = this.place.one !== null && one === null ? this.path : null;
        this.place = place;
        place.one = one;
        place.all = all;
        this.choose();
        if (left !== null && place.all) {
            this.root();
            this.tree.mark(left);
        }
        if (!this.open) this.host.lay(() => { this.element.hidden = false; });
        this.draw(id);
        if (!this.body.contains(document.activeElement)) this.body.focus({ preventScroll: true });
    }

    back() {
        const { file } = this.place.one;
        this.show(this.place, null, this.place.all);
        this.sections.get(file)?.row.focus();
        this.step(false);
    }

    // The list shown first: All files where nothing is edited, and none but the edited for a guest.
    choose() {
        const { place, host } = this;
        place.all = host.machine.readable && (place.all ?? host.edits(place.turn).length === 0);
    }

    root() {
        const root = fullPath(this.cwd, '');
        if (this.tree.root !== root) this.tree.of(root);
    }

    list(all) {
        this.place.all = all;
        this.draw();
        this.step(false);
    }

    close() {
        this.trail.clear();
        this.shut();
    }

    // Once it is closed the keys are where they were before it had them.
    shut() {
        if (!this.open) return;
        const had = this.has(document.activeElement);
        this.host.lay(() => { this.element.hidden = true; });
        this.closeMenu();
        this.tree.stop();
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
        this.tree.of('');
        this.saving = null;
        this.closeMenu();
        this.trail.clear();
        if (!this.open) return;
        this.draw();
        this.step(false);
    }

    // No session is shown any more: nothing of it stays.
    end() {
        this.element.hidden = true;
        this.of(null);
        this.clear();
        this.title.replaceChildren();
        this.label.replaceChildren();
        this.label.title = '';
    }

    // --- One file: its name's menu and its faces ---

    // The path of the file shown, '' where it was lost on its way.
    get path() {
        const { file } = this.place.one;
        return file.startsWith('\0') ? '' : fullPath(file, this.cwd);
    }

    // The two faces the head offers, none where there is one. An edited document's source is in the
    // menu.
    faces(edited) {
        const { path, file, host } = this;
        if (path === '' || !host.machine.readable) return [];
        if (edited) return [drawnByName(path) && file.drawn(path) ? 'preview' : 'source', 'changes'];
        return file.drawn(path) ? ['preview', 'source'] : [];
    }

    turn(face) {
        const { one } = this.place;
        one.face = face;
        if (face === 'changes' || !this.file.ready) this.draw();
        else this.turned(this.file.turn(face));
        // A phone has the one button, now for the other face.
        if (!this.has(document.activeElement) || document.activeElement.offsetParent === null) this.body.focus({ preventScroll: true });
    }

    // The file is drawn, on that face.
    turned(face) {
        const { one } = this.place;
        one.face = face;
        const top = one.tops[face];
        this.fill();
        if (top !== undefined) this.body.scrollTop = top;
    }

    head(edited, cwd) {
        const { one } = this.place;
        const { path } = this;
        nameInto(this.label, path, cwd);
        arrange(this.title, [this.name]);
        this.title.removeAttribute('title');
        const items = this.items(edited);
        this.name.disabled = items.length === 0;
        const faces = this.faces(edited);
        if (faces.join() !== this.tabs.dataset.faces) {
            this.tabs.dataset.faces = faces.join();
            this.tabs.replaceChildren(...faces.map((f) => {
                const b = button('lem-agent-panel-face', FACES[f], () => this.turn(f));
                b.dataset.face = f;
                return b;
            }));
        }
        for (const b of this.tabs.children) b.setAttribute('aria-pressed', String(b.dataset.face === one.face));
        this.percent.textContent = this.saving?.path === path ? this.saving.said : '';
    }

    items(edited) {
        const { host, path } = this;
        const { one } = this.place;
        const name = nameRef(path, this.cwd);
        const faces = this.faces(edited);
        return [
            ...(faces[0] === 'preview' && faces[1] === 'changes' && one.face !== 'source' ? [['Source', () => this.turn('source')]] : []),
            ...(name !== null && host.box.takes ? [['Add to message', () => {
                host.box.refer(null, name);
                if (!coarse()) host.box.focus();
            }]] : []),
            ...(name !== null ? [['Copy path', () => host.machine.copyPath(path)]] : []),
            ...(path !== '' && host.machine.readable && this.saving === null ? [['Download', () => this.save(path)]] : []),
        ];
    }

    openMenu() {
        const edited = byFile(this.host.edits(this.place.turn)).has(this.place.one.file);
        this.menu.replaceChildren(...this.items(edited).map(([text, act]) => {
            const b = button('', text, () => {
                this.closeMenu(true);
                act();
            });
            b.setAttribute('role', 'menuitem');
            b.tabIndex = -1;
            return b;
        }));
        this.menu.hidden = false;
        this.name.setAttribute('aria-expanded', 'true');
        this.menu.firstElementChild?.focus({ preventScroll: true });
    }

    // keys: back to the name.
    closeMenu(keys = false) {
        if (this.menu.hidden) return;
        this.menu.hidden = true;
        this.menu.replaceChildren();
        this.name.setAttribute('aria-expanded', 'false');
        if (keys) this.name.focus({ preventScroll: true });
    }

    menuKey(e) {
        const all = [...this.menu.children];
        const at = all.indexOf(document.activeElement);
        const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
        if (e.key === 'Escape') {
            e.stopPropagation();
            this.closeMenu(true);
        } else if (e.key === 'Tab') this.closeMenu(true);
        else if (to !== undefined) all.at(to % all.length).focus();
        else return;
        if (e.key !== 'Tab') e.preventDefault();
    }

    async save(path) {
        const saving = this.saving = { path, said: '0%' };
        const tell = (said) => {
            saving.said = said;
            if (this.open && this.place.one !== null && this.path === path) this.percent.textContent = said;
        };
        tell('0%');
        await this.host.machine.download(path, this.file.path === path ? this.file.size : null, (p) => tell(`${Math.floor(p * 100)}%`));
        if (this.saving !== saving) return;
        this.saving = null;
        tell('');
    }

    // --- Drawing ---

    clear() {
        cancelAnimationFrame(this.frame);
        this.frame = 0;
        this.sections.clear();
        this.file.close();
        this.body.replaceChildren();
    }

    // Something of what it shows changed.
    soon() {
        if (!this.open || this.frame !== 0) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            if (this.host.loading()) return;
            if (this.place.all === null) {
                this.choose();
                if (this.place.all) this.draw();
            }
            if (this.place.one === null && this.place.all) this.tree.recount();
            else this.hold(() => this.fill());
        });
    }

    // Anew, at the place it is in; id: at that change.
    draw(id = null) {
        this.clear();
        const { place } = this;
        const { one } = place;
        if (one !== null && one.face !== 'changes') {
            this.fill();
            this.asOf = this.last;
            this.file.open(this.path, one.line, one.face).then((face) => {
                if (face === null) return;
                // One from the home folder has its whole path now.
                if (!this.path.startsWith('/') && this.file.ready) one.file = this.file.path;
                this.turned(face);
            });
            return;
        }
        if (one === null && place.all) {
            this.root();
            this.fill();
            this.body.scrollTop = this.tree.top;
            this.tree.settle();
            this.tree.refresh();
            return;
        }
        const file = one?.file;
        const top = one === null ? place.list : one.tops.changes ?? 0;
        let drawn = this.fill();
        while (id !== null && !drawn.includes(id) && this.more(file)) drawn = this.fill();
        const block = id === null ? undefined : this.sections.get(file)?.changes.get(id);
        const first = block?.el === this.sections.get(file)?.diff.firstElementChild;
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
        const { cwd } = this;
        this.last = lastEdits(host.edits(null), cwd);
        this.newest = new Set(this.last.values());
        const by = place.turn === null ? 'Edited in this session' : 'Edited in this reply';
        const { one } = place;
        const alone = one !== null;
        const machine = alone && one.face !== 'changes';
        if (this.pick !== null && !this.pick.id.startsWith('\0') && !this.newest.has(this.pick.id)) this.pick = null;
        this.element.classList.toggle('lem-agent-panel-one', alone);
        this.element.classList.toggle('lem-agent-panel-read', machine);
        this.tabs.hidden = this.percent.hidden = !alone;
        const all = !alone && place.all;
        this.tools.hidden = !all;
        this.lists.hidden = alone || !host.machine.readable;
        this.named.hidden = !this.lists.hidden;
        this.prev.hidden = !alone;
        this.prev.setAttribute('aria-label', `Back to ${place.all ? 'All files' : by}`);
        if (alone) this.head(files.has(one.file), cwd);
        else {
            const sum = (k) => [...files.values()].reduce((n, f) => n + f[k], 0);
            const title = this.lists.hidden ? this.title : this.edited;
            title.replaceChildren(make('span', '', by));
            title.removeAttribute('title');
            this.edited.setAttribute('aria-pressed', String(!all));
            this.all.setAttribute('aria-pressed', String(all));
            if (!all) linesInto(title, { cut: host.cut(place.turn) || [...files.values()].some((f) => f.cut), added: sum('added'), removed: sum('removed') });
            if (files.size > 0) place.open ??= new Set([files.keys().next().value]);
        }
        this.body.setAttribute('aria-label', alone ? this.label.title : all ? 'All files' : by);
        if (all) {
            this.folder.textContent = this.tree.home === '' ? '' : homeShort(this.tree.root, this.tree.home);
            this.dots.setAttribute('aria-pressed', String(host.machine.hidden));
            this.tree.fill();
            arrange(this.body, [this.tree.el]);
            return [];
        }
        if (machine) {
            if (this.overtaken) this.unpick();
            else if (nameRef(this.path, cwd) !== null) this.file.pickable(`Lines of ${this.label.title}`);
            this.mark();
            return [];
        }
        const shown = alone ? [...files.values()].filter((f) => f.key === one.file) : [...files.values()];
        const drawn = shown.flatMap((f) => this.section(f, alone));
        for (const key of this.sections.keys()) if (!files.has(key)) this.sections.delete(key);
        this.note.textContent = host.cut(place.turn) ? 'Older changes are only in the terminal' : shown.length === 0 ? 'Nothing edited yet' : '';
        arrange(this.body, [...(this.note.textContent === '' ? [] : [this.note]), ...shown.map((f) => this.sections.get(f.key).el)]);
        this.mark();
        return drawn;
    }

    section(file, alone) {
        const { place } = this;
        let s = this.sections.get(file.key);
        if (s === undefined) {
            s = { el: make('section'), line: null, row: null, diff: make('div', 'lem-agent-panel-diff'), changes: new Map(), more: null, said: '' };
            if (!alone) {
                s.row = button('lem-agent-panel-file', undefined, () => {
                    if (!place.open.delete(file.key)) place.open.add(file.key);
                    this.fill();
                });
                s.name = make('span', 'lem-agent-panel-name');
                s.count = make('span', 'lem-agent-meta');
                s.row.append(s.name, s.count);
                s.line = make('div', 'lem-agent-panel-row');
                s.open = button('lem-agent-panel-open', 'Open', () => this.go(place, this.asItIs(file.key, file.path), false));
                s.line.append(s.row, s.open);
            }
            this.sections.set(file.key, s);
        }
        const open = alone || place.open.has(file.key);
        const said = JSON.stringify([this.cwd, open, this.host.machine.readable, file.cut, file.added, file.removed]);
        if (said === s.said && !open) return [];
        if (said !== s.said && s.row !== null) {
            nameInto(s.name, file.path, this.cwd);
            s.count.replaceChildren();
            linesInto(s.count, file);
            s.row.setAttribute('aria-expanded', String(open));
            s.open.hidden = !open || file.path === '' || !this.host.machine.readable;
            s.open.setAttribute('aria-label', `Open ${s.name.title}`);
        }
        s.said = said;
        arrange(s.el, [...(s.line === null ? [] : [s.line]), ...(open ? [s.diff] : [])]);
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
            const said = JSON.stringify([this.cwd, this.newest.has(id), item.patch?.length, item.cut, item.resultCut]);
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
        const b = { id, el, path, cwd, rows: diffRows(item), lines, cut: item.cut || item.resultCut ? make('div', 'lem-agent-panel-note', CUT) : null, picks: this.newest.has(id) && lineRef(path, cwd, 1) !== null };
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

    // Where a press is: on which of a change's rows or a file's lines, and how a message names some of them.
    rowSpot(row) {
        const b = this.blocks.get(row.parentNode);
        return { id: b.id, at: [...b.el.children].indexOf(row), ref: (from, to) => lineRef(b.path, b.cwd, b.lines[from], b.lines[to]) };
    }

    // Whether the file was changed since it was read here.
    get overtaken() { return ['', this.path].some((p) => this.last.has(p) && this.last.get(p) !== this.asOf.get(p)); }

    unpick() {
        this.file.unpick();
        if (this.pick?.id === `\0${this.path}`) this.pick = null;
    }

    lineSpot(at) {
        const { path } = this;
        return { id: `\0${path}`, at, ref: (from, to) => lineRef(path, this.cwd, from, to) };
    }

    // A press names the line in the message, and one more makes it a range while nothing is written
    // after it, or with Shift. A press on what is picked takes it out again.
    press({ id, at, ref }, extend) {
        const { box } = this.host;
        if (!box.takes) return;
        const was = this.pick !== null && box.refers(this.pick.ref) ? this.pick : null;
        const same = was !== null && was.id === id;
        if (same && !extend && at >= Math.min(was.a, was.b) && at <= Math.max(was.a, was.b)) {
            this.pick = null;
            box.refer(was.ref, '');
        } else {
            const grows = same && (extend || (was.a === was.b && box.endsIn(was.ref)));
            const a = grows ? was.a : at;
            this.pick = { id, a, b: at, ref: ref(Math.min(a, at), Math.max(a, at)) };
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
        const here = this.pick !== null && this.place.one !== null && this.pick.id === `\0${this.path}`;
        this.file.mark(here ? Math.min(this.pick.a, this.pick.b) : 0, here ? Math.max(this.pick.a, this.pick.b) : 0);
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
        if (e.ctrlKey || e.altKey || e.metaKey || e.target === this.body || this.tree.el.contains(e.target)) return;
        const line = this.lineAt(e.target);
        const inFile = e.target === this.file.cursor;
        const spot = inFile ? this.lineSpot(this.file.at) : line === null ? null : this.rowSpot(line);
        if (spot !== null && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            if (!e.repeat) this.press(spot, e.shiftKey);
            return;
        }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const first = () => { if (this.pick?.id !== spot.id || !this.host.box.refers(this.pick.ref)) this.press(spot, false); };
        if (inFile) {
            e.preventDefault();
            if (e.shiftKey) first();
            this.file.point(spot.at + (e.key === 'ArrowDown' ? 1 : -1), true);
            if (e.shiftKey) this.press(this.lineSpot(this.file.at), true);
            return;
        }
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
            first();
            this.press(this.rowSpot(next), true);
        }
        this.toLine(next);
    }
}
