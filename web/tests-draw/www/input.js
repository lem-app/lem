// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Two terminals told the same modes: xterm.js by the byte stream (the
// reference) and the rows' terminal by frames (term-rows.js over an xterm.js
// that only takes keys). The driver sends both the same events and compares
// what each would send the program.
import { RowsView } from '/web/term-rows.js';
import { frame } from '/web/test/rows-enc.mjs';

/* global Terminal */
const I = (window.__I = { errors: [] });
window.addEventListener('error', (e) => I.errors.push(String(e.message)));

const make = (id) => {
    const t = new Terminal({ cols: 80, rows: 24, fontFamily: 'monospace', fontSize: 14 });
    t.open(document.getElementById(id));
    return t;
};
const ref = make('a');
const term = make('b');
const out = { ref: [], rows: [] };
const bytes = (s) => Array.from(s, (c) => c.charCodeAt(0));
ref.onData((d) => out.ref.push(...bytes(unescape(encodeURIComponent(d)))));
ref.onBinary((d) => out.ref.push(...bytes(d)));
term.onData((d) => out.rows.push(...bytes(unescape(encodeURIComponent(d)))));
term.onBinary((d) => out.rows.push(...bytes(d)));
const rv = new RowsView({
    term, el: document.getElementById('b'),
    send: (tag, b) => {
        if (tag === 0) out.rows.push(...b);
    },
    hooks: {},
});
rv.start(false);
let seq = 0;

// modes: the frame's modes and mouse bytes; seqs: the same for xterm.js.
I.set = (modes, mouse, seqs) => new Promise((res) => {
    const f = frame({ seq: ++seq, cols: 80, rows: 24, modes, mouse, lines: [{ y: 0, runs: [{ text: 'x' }] }] });
    const dat = new Uint8Array(f.length + 2);
    dat.set([10, 1]);
    dat.set(f, 2);
    rv.data(dat);
    ref.write(seqs, () => term.write('', res));
});
I.take = () => {
    const o = { ref: out.ref.slice(), rows: out.rows.slice() };
    out.ref.length = 0;
    out.rows.length = 0;
    return o;
};
// key sends one key's events to both text fields.
I.key = (init) => {
    for (const t of [ref, term]) {
        const ta = t.textarea;
        ta.focus();
        const down = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
        ta.dispatchEvent(down);
        if (!down.defaultPrevented && init.key.length === 1) {
            ta.dispatchEvent(new KeyboardEvent('keypress', { bubbles: true, cancelable: true, ...init, keyCode: init.key.charCodeAt(0), charCode: init.key.charCodeAt(0) }));
        }
        ta.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, ...init }));
    }
};
// mouse sends a mouse event at cell x, y to each terminal's own surface.
I.mouse = (type, x, y, init = {}) => {
    const at = (el, cw, ch) => {
        const r = el.getBoundingClientRect();
        return { clientX: r.left + (x + 0.5) * cw, clientY: r.top + (y + 0.5) * ch };
    };
    const scr = ref.element.querySelector('.xterm-screen');
    const rcw = scr.getBoundingClientRect().width / ref.cols, rch = scr.getBoundingClientRect().height / ref.rows;
    const pe = type.replace('mouse', 'pointer');
    const target = rv.r.root;
    const g = rv.r.root.getBoundingClientRect();
    if (type === 'wheel') {
        scr.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: init.deltaY, deltaMode: 0, ...at(scr, rcw, rch), ...init }));
        target.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: init.deltaY, deltaMode: 0, ...at(target, g.width / 80, g.height / 24), ...init }));
        return;
    }
    scr.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...at(scr, rcw, rch), ...init }));
    target.dispatchEvent(new PointerEvent(pe, { bubbles: true, cancelable: true, pointerType: 'mouse', ...at(target, g.width / 80, g.height / 24), ...init }));
};
I.ready = true;
