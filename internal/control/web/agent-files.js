// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// All files: the session's folder as a tree in the panel (agent-panel.js). A folder opens in its
// place, listed when it is opened and again when the tree is shown again; nothing is watched, so what
// is read does not move by itself. Names are hostile text; term.js has let none through that is not
// one plain step.

import { arrange, linesInto, make, shownText } from './agent-diff.js';
import { childOf, folderNote, otherKind, parentOf, seenEntries, sortedEntries } from './folder.js';

// entries: how many names are held; past it the folder opened longest ago folds.
export const TREE = Object.freeze({ entries: 10000 });

const under = (path, dir) => path !== dir && path.startsWith(dir === '/' ? '/' : `${dir}/`);

// What changed under each path: a file's own, and for each folder up to root the sum of what is in
// it. files: { path, added, removed, cut } each, path whole.
export function countsUnder(files, root) {
    const all = new Map();
    const add = (path, f) => {
        const c = all.get(path) ?? { added: 0, removed: 0, cut: false };
        all.set(path, { added: c.added + f.added, removed: c.removed + f.removed, cut: c.cut || f.cut });
    };
    for (const f of files) for (let p = f.path; p !== null && under(p, root); p = parentOf(p)) add(p, f);
    return all;
}

// machine: list(path), stopList(id), whyList(code), hidden, as term.js gives them.
// host: open(path), a file pressed; changed(), the files changed, for countsUnder; redraw(), calls
// fill() with what is read kept in its place, while the tree is shown; keys(), whether the keys may
// be put on a row.
export class FileTree {
    constructor(machine, host) {
        this.machine = machine;
        this.host = host;
        this.el = make('div', 'lem-agent-panel-tree');
        this.el.setAttribute('role', 'tree');
        this.el.setAttribute('aria-label', 'All files');
        this.el.addEventListener('click', (e) => {
            const row = e.target.closest('[role="treeitem"]');
            if (row !== null) this.press(row.dataset.path);
        });
        this.el.addEventListener('keydown', (e) => this.key(e));
        this.el.addEventListener('focusin', (e) => this.goTo(e.target.dataset.path));
        this.asked = null;
        this.of('');
    }

    // Another folder, and nothing of the one before.
    of(root) {
        this.stop();
        this.root = root;
        this.home = '';
        this.open = new Set();
        this.docs = new Map();
        this.rows = new Map();
        this.counts = new Map();
        this.top = 0;
        // The file opened last, and whether it is still to be brought into sight.
        this.marked = null;
        this.wanted = false;
        // The row that Tab goes to.
        this.spot = null;
        this.el.replaceChildren();
    }

    // --- Listing ---

    stop() {
        if (this.asked !== null) this.machine.stopList(this.asked.id);
        this.asked = null;
        this.queue = [];
    }

    // Lists the folder and those open in it, each anew.
    refresh() {
        this.stop();
        if (this.root !== '') this.ask(this.root);
        else this.docs.set('', { why: this.machine.whyList('invalid_argument') });
    }

    ask(dir) {
        if (!this.queue.includes(dir)) this.queue.push(dir);
        this.next();
    }

    // One at a time.
    async next() {
        if (this.asked !== null || this.queue.length === 0) return;
        const dir = this.queue.shift();
        const asked = this.machine.list(dir) ?? { id: null, done: Promise.reject({ code: 'disconnected' }) };
        this.asked = asked;
        let doc;
        try {
            const { home, entries, more, unnamed } = await asked.done;
            doc = { home, entries: sortedEntries(entries), more, unnamed };
        } catch (e) {
            doc = { why: this.machine.whyList(e.code) };
        }
        if (this.asked !== asked) return;
        this.asked = null;
        this.docs.set(dir, doc);
        this.home = doc.home ?? this.home;
        for (const e of doc.entries ?? []) if (e.kind === 'dir' && this.open.has(childOf(dir, e.name))) this.ask(childOf(dir, e.name));
        this.bound(dir);
        this.host.redraw();
        this.next();
    }

    bound(last) {
        const held = () => [...this.docs.values()].reduce((n, d) => n + (d.entries?.length ?? 0), 0);
        for (const dir of [...this.open]) {
            if (held() <= TREE.entries) return;
            if (dir !== last && !under(last, dir)) this.fold(dir);
        }
    }

    fold(dir) {
        this.open.delete(dir);
        for (const d of this.docs.keys()) if (d === dir || under(d, dir)) this.docs.delete(d);
        this.queue = this.queue.filter((d) => d !== dir && !under(d, dir));
    }

    // --- Drawing ---

    * walk(dir, level) {
        const doc = this.docs.get(dir);
        if (doc === undefined) return;
        const seen = seenEntries(doc.entries ?? [], this.machine.hidden);
        for (const entry of seen) {
            const path = childOf(dir, entry.name);
            yield { path, entry, level };
            if (entry.kind === 'dir' && this.open.has(path)) yield* this.walk(path, level + 1);
        }
        const note = doc.why ?? folderNote(doc, seen.length);
        if (note !== '') yield { path: `${dir}/`, note, level };
    }

    fill() {
        const had = this.el.contains(document.activeElement);
        this.counts = countsUnder(this.host.changed(), this.root);
        const was = this.rows;
        this.rows = new Map();
        const els = [];
        for (const r of this.walk(this.root, 1)) {
            const said = JSON.stringify([r.entry?.kind, r.note, r.level]);
            const old = was.get(r.path);
            const row = old?.said === said ? old : { said, el: this.row(r), entry: r.entry, level: r.level };
            this.rows.set(r.path, row);
            if (r.entry?.kind === 'dir') row.el.setAttribute('aria-expanded', String(this.open.has(r.path)));
            if (r.path === this.marked) row.el.setAttribute('aria-current', 'true');
            else row.el.removeAttribute('aria-current');
            this.count(r.path, row);
            els.push(row.el);
        }
        arrange(this.el, els);
        const items = this.items();
        this.goTo(items.includes(this.spot) ? this.spot : items.find((p) => this.spot !== null && under(this.spot, p)) ?? items[0] ?? null, had && !this.el.contains(document.activeElement));
    }

    // Brings the file marked into sight, once it is there.
    settle() {
        if (!this.wanted || !this.rows.has(this.marked)) return;
        this.wanted = false;
        this.goTo(this.marked, this.host.keys());
        this.rows.get(this.marked).el.scrollIntoView({ block: 'nearest' });
    }

    row({ path, entry, note, level }) {
        const el = make('div', note === undefined ? 'lem-agent-panel-node' : 'lem-agent-panel-node lem-agent-panel-aside', note);
        el.style.setProperty('--at', String(level - 1));
        if (note !== undefined) return el;
        el.setAttribute('role', 'treeitem');
        el.setAttribute('aria-level', String(level));
        el.dataset.path = path;
        el.dataset.kind = entry.kind;
        el.tabIndex = -1;
        const name = make('bdi', '', shownText(entry.name));
        const meta = make('span', 'lem-agent-meta');
        el.append(name, meta);
        if (entry.kind !== 'dir' && entry.kind !== 'file') {
            el.setAttribute('aria-disabled', 'true');
            meta.append(otherKind(entry));
        }
        return el;
    }

    // An open folder's are on what is in it.
    count(path, { el, entry }) {
        if (entry?.kind !== 'file' && entry?.kind !== 'dir') return;
        const c = this.open.has(path) ? undefined : this.counts.get(path);
        const said = c === undefined ? '' : JSON.stringify(c);
        if ((el.dataset.counts ?? '') === said) return;
        el.dataset.counts = said;
        el.lastElementChild.replaceChildren();
        if (c !== undefined) linesInto(el.lastElementChild, c);
    }

    // More was changed: what is drawn stays, but for its numbers.
    recount() {
        const was = this.counts;
        this.counts = countsUnder(this.host.changed(), this.root);
        for (const path of new Set([...was.keys(), ...this.counts.keys()])) if (this.rows.has(path)) this.count(path, this.rows.get(path));
    }

    // --- Going about in it ---

    items() { return [...this.rows].filter(([, r]) => r.entry !== undefined).map(([path]) => path); }

    goTo(path, focus = false) {
        const was = this.rows.get(this.spot);
        if (was !== undefined) was.el.tabIndex = -1;
        this.spot = path;
        const row = this.rows.get(path);
        if (row === undefined) return;
        row.el.tabIndex = 0;
        if (!focus) return;
        row.el.focus({ preventScroll: true });
        row.el.scrollIntoView({ block: 'nearest' });
    }

    press(path) {
        this.wanted = false;
        const { entry } = this.rows.get(path);
        this.goTo(path, true);
        if (entry.kind === 'file') this.host.open(path);
        if (entry.kind !== 'dir') return;
        if (this.open.has(path)) this.fold(path);
        else {
            this.open.add(path);
            this.ask(path);
        }
        this.host.redraw();
    }

    // The file at path is the one opened last: marked, and in sight with its folders open once the
    // tree is shown. One outside the tree is not in it.
    mark(path) {
        this.marked = null;
        this.wanted = false;
        if (this.root === '' || !under(path, this.root)) return;
        this.marked = path;
        this.wanted = true;
        const dirs = [];
        for (let d = parentOf(path); under(d, this.root); d = parentOf(d)) dirs.unshift(d);
        for (const d of dirs) this.open.add(d);
    }

    key(e) {
        if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
        const items = this.items();
        const i = items.indexOf(this.spot);
        if (i < 0) return;
        const { entry } = this.rows.get(this.spot);
        const open = this.open.has(this.spot);
        const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
        if (to !== undefined) {
            if (items[to] !== undefined) this.goTo(items[to], true);
        } else if (e.key === 'Enter' || e.key === ' ') {
            if (!e.repeat) this.press(this.spot);
        } else if (e.key === 'ArrowRight') {
            if (entry.kind === 'dir' && !open) this.press(this.spot);
            else if (open && items[i + 1] !== undefined && under(items[i + 1], this.spot)) this.goTo(items[i + 1], true);
        } else if (e.key === 'ArrowLeft') {
            const up = parentOf(this.spot);
            if (entry.kind === 'dir' && open) this.press(this.spot);
            else if (this.rows.has(up)) this.goTo(up, true);
        } else return;
        e.preventDefault();
        e.stopPropagation();
    }
}
