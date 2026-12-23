// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// One file of the machine in the panel (agent-panel.js): read, drawn as itself or as what it makes,
// and its lines pointed at. One at a time, and none of it stays once another is wanted or the
// panel is closed.

import { make, shownText } from './agent-diff.js';
import { fullPath } from './paths.js';
import { createFileView, drawnByName, viewParts } from './viewer.js';

const LABEL = 500;

// The file words mean by a path: one of those touched, the last of them first, else what it names
// in root.
export function meantPath(written, touched, root) {
    const full = fullPath(written, root);
    if (/^(?:\/|~|\.\.?\/)/.test(written)) return full;
    const all = touched.map((p) => fullPath(p, root));
    return all.includes(full) ? full : all.findLast((p) => p.endsWith(`/${written}`)) ?? full;
}

// machine: read(path), cancel(id), why(code), link(address), open(href, event), as term.js gives them.
export class PanelFile {
    constructor(body, machine) {
        this.body = body;
        this.machine = machine;
        this.view = createFileView(body, machine);
        this.close();
    }

    close() {
        if (this.reading) this.machine.cancel(this.reading.id);
        this.reading = this.views = this.lines = this.layer = this.cursor = this.picked = null;
        this.path = '';
        this.size = null;
    }

    get ready() { return this.views !== null; }
    // Whether the file at path has a view that is not its source: by its name until it is read.
    drawn(path) { return this.views === null ? drawnByName(path) : this.views.rendered !== null; }

    // Reads it now and draws it on that face; the face it is on, or null where it is no longer wanted.
    async open(path, line, face) {
        this.close();
        this.view.plain('Opening…');
        this.body.firstElementChild.classList.add('lem-agent-panel-wait');
        const read = this.machine.read(path) ?? { id: null, done: Promise.reject({ code: 'disconnected' }) };
        this.reading = read;
        try {
            const v = await read.done;
            const file = { path: v.path, size: v.size, bytes: v.body === null ? null : new Uint8Array(await v.body.arrayBuffer()) };
            const parts = await viewParts(file);
            if (this.reading !== read) return null;
            this.views = this.view.views(file, line, parts);
            this.path = v.path;
            this.size = v.size;
        } catch (e) {
            if (this.reading !== read) return null;
            this.view.plain(this.machine.why(e.code));
        }
        this.reading = null;
        return this.ready ? this.turn(face) : 'source';
    }

    turn(face) {
        this.body.scrollTop = this.body.scrollLeft = 0;
        this.lines = this.layer = this.cursor = this.picked = null;
        if (face === 'preview' && this.views.rendered !== null) {
            this.views.rendered();
            return face;
        }
        this.lines = this.views.source() ?? null;
        return 'source';
    }

    // --- Its lines: two blocks of text, and over them the lines picked and the one with the keys ---

    // Lets the lines be picked; name: of the list a screen reader hears of.
    pickable(name) {
        if (this.lines === null || this.layer !== null) return;
        this.layer = make('div', 'lem-agent-panel-lines');
        this.layer.setAttribute('role', 'listbox');
        this.layer.setAttribute('aria-multiselectable', 'true');
        this.layer.setAttribute('aria-label', name);
        this.lines.el.append(this.layer);
        this.point(this.lines.first);
    }

    unpick() {
        this.layer?.remove();
        this.layer = this.cursor = this.picked = null;
    }

    get at() { return Number(this.cursor.dataset.line); }

    // The line with the keys. Made anew at each step, or a screen reader would not say it.
    point(line, focus = false) {
        const at = Math.max(this.lines.first, Math.min(this.lines.last, line));
        const c = make('div', 'lem-agent-panel-cursor');
        c.setAttribute('role', 'option');
        c.setAttribute('aria-label', `${at}: ${shownText(this.lines.text(at).slice(0, LABEL))}`);
        c.dataset.line = String(at);
        c.tabIndex = 0;
        this.lines.over(c, at);
        const was = this.cursor;
        this.cursor = c;
        this.layer.append(c);
        this.told();
        if (focus) {
            c.focus({ preventScroll: true });
            const [line, body] = [c.getBoundingClientRect(), this.body.getBoundingClientRect()];
            this.body.scrollTop += Math.min(0, line.top - body.top) + Math.max(0, line.bottom - body.bottom);
        }
        was?.remove();
    }

    // The file was scrolled: Tab goes to a line in sight, wherever the keys were last.
    scrolled() {
        if (this.cursor === null || this.cursor === document.activeElement) return;
        const [line, body] = [this.cursor.getBoundingClientRect(), this.body.getBoundingClientRect()];
        if (line.bottom <= body.top || line.top >= body.bottom) this.point(this.lines.at(body.top) + 1);
    }

    // Shows the lines from to to as picked, or none.
    mark(from, to) {
        if (this.layer === null) return;
        this.picked?.el.remove();
        this.picked = null;
        const [a, b] = [Math.max(from, this.lines.first), Math.min(to, this.lines.last)];
        if (from > 0 && a <= b) {
            this.picked = { el: make('div', 'lem-agent-panel-marked'), from, to };
            this.lines.over(this.picked.el, a, b);
            this.layer.prepend(this.picked.el);
        }
        this.told();
    }

    told() {
        const { at, picked } = this;
        this.cursor.setAttribute('aria-selected', String(picked !== null && at >= picked.from && at <= picked.to));
    }
}
