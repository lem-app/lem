// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Dictation on an iPhone or iPad. iOS writes the words into the terminal's hidden field with no key
// behind them, and goes on rewriting them as it hears more: it selects what it wrote and inserts
// over it, or, in some versions, does the same as a composition. xterm.js sends each insertion as
// new typing and never learns that it replaced something, so the shell got every version of the
// words one after another. What was sent cannot be taken back: a DEL is an erased character to a
// shell and something else to many programs. So such text is held here, shown at the cursor, and
// typed once: when the person does the next thing, or, never having been rewritten, after a moment.
//
// iOS only: Android's keyboard, and a desktop, dictate through compositions, which xterm.js reads.

export const DICTATION = Object.freeze({
    // A word swiped or picked comes the same way as the first words dictated: it is sent when nothing
    // has followed for this long. Longer than the first words wait for their first rewrite.
    quiet: 1000,
    // Between the words taken out and the ones put in their place, in two edits of one rewrite.
    rewrite: 300,
    // How long after the last words iOS may still come back to them, past an Enter.
    late: 30_000,
    // A phrase cut off by the end of its session is over when nothing has come for this long.
    over: 3000,
});

export function isIos({ platform, maxTouchPoints }) {
    // An iPad says it is a Mac; no Mac has a touch screen.
    return /iPhone|iPad|iPod/.test(String(platform)) || (/Mac/.test(String(platform)) && maxTouchPoints > 1);
}

const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;
const words = (text) => (segmenter !== null
    ? [...segmenter.segment(text)].map((s) => ({ end: s.index + s.segment.length, word: s.isWordLike === true }))
    : [...text.matchAll(/\S+/g)].map((m) => ({ end: m.index + m[0].length, word: true })));

// What next says beyond old, which has been typed already. The words may have been corrected since,
// which can no longer reach the program: they are counted, not compared, so a correction that
// changes how many there are ("twenty five" to "25") can drop or repeat a word after it.
export function beyond(old, next) {
    if (next.startsWith(old)) return next.slice(old.length);
    let n = words(old).filter((w) => w.word).length;
    if (n === 0) return next;
    for (const w of words(next)) {
        if (w.word && --n === 0) return next.slice(w.end);
    }
    return '';
}

function common(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
}

// The field's text and how much of it the terminal has. The field is what iOS edits and looks its own
// words up in, so it is read, not kept in step from the events' data, which some insertions lack.
export class Held {
    constructor() {
        this.clear();
    }

    clear() {
        this.kept = '';         // held when the field lost its text, with no way to send it
        this.text = null;       // held now, the end of the field; null: nothing is
        this.rewritten = false;
        this.fresh();
    }

    fresh() {
        this.done = 0;          // the field's text before this is typed already
        this.line = 0;          // and before this an Enter followed it
        this.was = null;
        this.last = '';
        this.cut = null;
    }

    get holding() {
        return this.text !== null || this.kept !== '';
    }

    get all() {
        return this.kept + (this.text ?? '');
    }

    before(value, start, end = start) {
        this.was = { value, start, end };
    }

    // A composition over words just taken out is their next version.
    composes(value, now) {
        if (this.text === null && (this.cut === null || now - this.cut.at > DICTATION.rewrite)) return false;
        this.text ??= value.slice(this.done);
        return true;
    }

    // An edit no key made. False: none of dictation's, and nothing is held.
    edit(type, value, now) {
        const { cut } = this;
        // Text with a new line in it is one edit announced and several made.
        const was = this.was ?? (this.text === null ? null : { value: this.last, start: Infinity, end: Infinity });
        this.was = null;
        this.cut = null;
        if (was === null) return false;
        this.last = value;
        // xterm.js empties the field at an Enter.
        this.done = Math.min(this.done, was.value.length);
        this.line = Math.min(this.line, was.value.length);
        const inserts = type === 'insertText' || type === 'insertReplacementText' || type === '';
        if (inserts && was.start === was.end && was.start < this.done && value.length > was.value.length) {
            // The caret was moved back into words already typed, and nothing was replaced: the
            // program's cursor did not move, so these come after everything else.
            this.kept = this.all + value.slice(was.start, was.start + value.length - was.value.length);
            this.text = '';
            this.done = value.length;
            return true;
        }
        let at = Math.min(was.start, common(was.value, value));
        if (this.text === null) {
            this.rewritten = false;
            if (at > this.done) this.done = at;   // what keys typed since is in the field too
        }
        if (at < was.value.length) this.rewritten = true;
        let old = '';
        if (at < this.done) {
            while (at > 0 && !/\s/.test(was.value[at - 1])) at--;
            old = was.value.slice(at, this.done);
        } else if (cut !== null && now - cut.at <= DICTATION.rewrite) {
            at = this.done;
            old = cut.text;
        }
        if (old !== '') {
            const next = value.slice(at);
            // Words typed are gone from the field: for good, or for the next version of them.
            if (next !== old && old.startsWith(next)) this.cut = { text: old.slice(next.length), at: now };
            let more = beyond(old, next);
            // Past an Enter a late full stop is not the next line's.
            if (at < this.line || cut?.line === true) more = more.replace(/^[^\p{L}\p{N}]+/u, '');
            if (this.cut !== null) this.cut.line = at < this.line || cut?.line === true;
            this.done = value.length - more.length;
            this.line = Math.min(this.line, this.done);
        }
        if (this.text === null && !inserts) return false;
        this.text = value.slice(this.done);
        return true;
    }

    // The held text, now the terminal's.
    take(length) {
        const text = this.all;
        this.kept = '';
        if (this.text !== null) this.done = length;
        this.text = null;
        this.rewritten = false;
        return text;
    }

    entered(length) {
        this.line = length;
        this.done = length;
    }

    // The field is about to lose its text.
    left() {
        this.kept = this.all;
        this.text = null;
        this.fresh();
    }
}

// A newline dictated is not an Enter pressed: only a program that takes pastes as pastes gets one.
// French dictation puts no-break spaces before its marks, which a shell takes for part of a word.
export function outgoing(text, bracketed) {
    // eslint-disable-next-line no-control-regex
    const clean = text.replace(/\r\n?/g, '\n').replace(/[\t\u00a0\u202f]/g, ' ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
    if (!clean.includes('\n')) return { text: clean, paste: false };
    return bracketed ? { text: clean, paste: true } : { text: clean.replace(/ *\n+ */g, ' '), paste: false };
}

// takes: whether this terminal is typed into at all. ready: whether what is typed now reaches it.
// armed: a key of the bar waits for the next character. type: types the text. started: the first words
// of some came. cell: a cell's size.
export function mountDictation({ term, el, takes, ready, armed, type, started, cell }) {
    const field = term.textarea;
    const held = new Held();
    const view = el.querySelector('.composition-view');
    // xterm.css says nowrap, under which WebKit makes a space at the end a no-break one, or drops it.
    field.style.whiteSpace = 'pre';
    let keyed = false;          // the edits now are a key's, and xterm.js reads them
    let ours = false;           // a composition read here, not by xterm.js
    let over = false;           // the session the words were for ended: the rest of them go nowhere
    let overAt = 0;             // the last of that rest
    let typing = false;
    let timer = 0;
    let lastAt = -Infinity;

    const place = () => {
        if (!view.classList.contains('lem-dictated')) return;
        const { width, height } = cell();
        const b = term.buffer.active;
        const grid = term.rows * height;
        view.style.width = `${term.cols * width}px`;
        view.style.textIndent = `${Math.min(b.cursorX, term.cols - 1) * width}px`;
        view.style.lineHeight = `${height}px`;
        view.style.fontFamily = term.options.fontFamily;
        view.style.fontSize = `${term.options.fontSize}px`;
        // The words on many rows end at the last row: the newest are the ones to see.
        view.style.top = `${Math.min(b.cursorY * height, grid - view.offsetHeight)}px`;
    };
    const show = () => {
        const text = held.all;
        if (text === '') {
            if (!view.classList.contains('lem-dictated')) return;
            view.classList.remove('active', 'lem-dictated');
            view.removeAttribute('style');
            view.textContent = '';
            return;
        }
        const span = document.createElement('span');
        span.textContent = text;
        view.replaceChildren(span);
        view.classList.add('active', 'lem-dictated');
        place();
    };

    // False: something is held still.
    const flush = () => {
        if (!held.holding) return true;
        if (held.all !== '' && !ready()) return false;
        clearTimeout(timer);
        const text = held.take(field.value.length);
        // The rest of a composition cut short is read here too.
        if (ours) held.text = '';
        show();
        if (text === '') return true;
        typing = true;
        try {
            type(outgoing(text, term.modes.bracketedPasteMode));
        } finally {
            typing = false;
        }
        return true;
    };
    const changed = () => {
        lastAt = performance.now();
        show();
        clearTimeout(timer);
        if (!ours && (!held.rewritten || held.all === '')) timer = setTimeout(flush, DICTATION.quiet);
    };
    const isOver = () => {
        if (over && performance.now() - overAt > DICTATION.over) over = false;
        return over;
    };
    // Words iOS may still come back to, or that are held: it looks them up in the field, and so does
    // what is held here.
    const wanted = () => held.text !== null || performance.now() - lastAt <= DICTATION.late;
    // xterm.js empties the field at an Enter, a ^C and a paste. Without its words iOS would write all
    // of them once more.
    const refill = (value) => {
        if (field.value === '' && document.activeElement === field) field.value = value;
    };

    // On the terminal's element, so after the page's gate on the window and before xterm.js, whose
    // listeners are on the field itself.
    const on = (name, fn) => el.addEventListener(name, (e) => {
        if (e.target === field) fn(e);
    }, true);
    on('keydown', (e) => {
        if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key) || e.metaKey) return;
        over = false;
        if (e.keyCode === 229 || e.isComposing) {
            // An IME's key: its text comes as an edit, and xterm.js would send the difference.
            if (held.text !== null) e.stopPropagation();
            else {
                flush();
                keyed = true;
            }
            return;
        }
        // One key can make several edits, until it is let go. An Enter makes none here, and the last
        // version of the words can come before it is let go.
        keyed = e.keyCode !== 13;
        const sent = flush();
        if (!wanted()) return;
        const { value } = field;
        if (sent && e.keyCode === 13) held.entered(value.length);
        setTimeout(refill, 0, value);
    });
    on('keyup', () => { keyed = false; });
    on('beforeinput', (e) => {
        if (isOver() || (!ours && (keyed || e.isComposing || !takes()))) return;
        if (!held.holding && armed() && [...(e.data ?? '')].length === 1) return;
        held.before(field.value, field.selectionStart, field.selectionEnd);
    });
    on('input', (e) => {
        if (over) {
            e.stopPropagation();
            held.done = field.value.length;
            overAt = performance.now();
            return;
        }
        if (keyed && !ours) return;
        const first = held.all === '';
        if (!held.edit(e.inputType, field.value, performance.now())) return;
        e.stopPropagation();
        if (first && held.all !== '') started();
        changed();
    });
    on('compositionstart', (e) => {
        ours = isOver() || (!keyed && held.composes(field.value, performance.now()));
        if (ours) e.stopPropagation();
        else flush();
    });
    on('compositionupdate', (e) => {
        if (ours) e.stopPropagation();
    });
    on('compositionend', (e) => {
        if (!ours) return;
        e.stopPropagation();
        ours = false;
        if (!over) changed();
    });
    // Before xterm.js empties the field. The words go to this terminal, whatever has the keys next.
    on('blur', () => {
        if (!flush()) {
            held.left();
            show();
        }
        keyed = false;
        ours = false;
        over = false;
        held.text = null;
        held.fresh();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flush();
    });
    // A press may be a program's to act on, and comes after the words. The rows report a mouse's as
    // the pointer goes down; a finger's may still be a scroll.
    el.addEventListener('pointerdown', (e) => {
        over = false;
        if (e.pointerType !== 'touch') flush();
    }, true);
    el.addEventListener('mousedown', () => { flush(); }, true);
    // The key bar's characters, a paste, a file's path.
    for (const name of ['input', 'paste']) {
        const own = term[name];
        term[name] = (data, user = true) => {
            if (user && !typing) {
                over = false;
                flush();
            }
            const { value } = field;
            own.call(term, data, user);
            if (value === '' || field.value !== '') return;
            // The field emptied ends a composition, and the browser may not say so.
            ours = false;
            if (held.text === '') held.text = null;
            if (wanted()) refill(value);
        };
    }
    term.onRender(place);
    term.onResize(place);

    return {
        place,
        // Words that came and are not typed yet.
        get holding() { return held.holding || ours; },
        // The session the words were for is over. Whether there were any.
        drop() {
            const any = held.all !== '';
            over = any || ours || wanted();
            overAt = performance.now();
            clearTimeout(timer);
            held.take(field.value.length);
            show();
            return any;
        },
    };
}
