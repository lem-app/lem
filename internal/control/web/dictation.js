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
// Android's keyboard, and a desktop, dictate through compositions, which xterm.js reads. Only what is
// sent in the middle of one is ordered here: xterm.js sent a key of the bar before the words it was
// pressed after, and lost the words when the field lost the focus.

export const DICTATION = Object.freeze({
    // A word swiped or picked comes the same way as the first words dictated: it is sent when nothing
    // has followed for this long. Longer than the first words wait for their first rewrite.
    quiet: 1000,
    // Between the words taken out and the ones put in their place, in two edits of one rewrite.
    rewrite: 300,
    // How long after the last words iOS may still come back to them, past an Enter.
    late: 30_000,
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
// which can no longer reach the program: they are counted, not compared.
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

    before(value, start) {
        this.was = { value, start };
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
        const was = this.was ?? (this.text === null ? null : { value: this.last, start: Infinity });
        this.was = null;
        this.cut = null;
        if (was === null) return false;
        this.last = value;
        // xterm.js empties the field at an Enter.
        this.done = Math.min(this.done, was.value.length);
        this.line = Math.min(this.line, was.value.length);
        const inserts = type === 'insertText' || type === '';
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
export function outgoing(text, bracketed) {
    // eslint-disable-next-line no-control-regex
    const clean = text.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
    if (!clean.includes('\n')) return { text: clean, paste: false };
    return bracketed ? { text: clean, paste: true } : { text: clean.replace(/ *\n+ */g, ' '), paste: false };
}

// ios: whether text without a key is held. takes: whether this terminal is typed into at all. ready:
// whether what is typed now reaches it. offline: whether that is for want of a connection. armed: a
// key of the bar waits for the next character. type: types the text. started: the first words of some
// came. cell: a cell's size.
export function mountDictation({ term, el, ios, takes, ready, offline, armed, type, started, cell }) {
    const field = term.textarea;
    const held = new Held();
    const view = el.querySelector('.composition-view');
    let keyed = false;
    let ours = false;           // a composition read here, not by xterm.js
    let theirs = false;         // one xterm.js reads
    let theirsAt = 0;           // where in the field it began
    let theirsWent = false;     // with a connection to send it on
    let theirsEnds = false;     // one that ended, whose text xterm.js sends a turn later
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
    // What is about to be sent comes after the words of a composition too. xterm.js, asked as a key
    // asks it, sends them now; but it would send them again at the composition's end, which on a
    // phone comes later, so the rest of it is read here.
    const settle = () => {
        if (!theirs && !theirsEnds) return flush();
        if (!ready() || !flush()) return false;
        const helper = term._core?._compositionHelper;
        // Learned a turn late, and the words can be longer than when it last looked.
        if (helper?._compositionPosition) helper._compositionPosition.end = field.value.length;
        helper?.keydown({ keyCode: 0 });
        ours = theirs;
        theirs = false;
        theirsEnds = false;
        held.done = field.value.length;
        if (ours) held.text = '';
        return true;
    };
    // The connection went while they were composed, and xterm.js sends them to nobody.
    const keepTheirs = () => {
        if (!theirsWent || !offline()) return;
        held.kept = held.all + field.value.slice(theirsAt);
        held.text = null;
        held.done = field.value.length;
        show();
    };
    const changed = () => {
        lastAt = performance.now();
        show();
        clearTimeout(timer);
        if (!ours && (!held.rewritten || held.all === '')) timer = setTimeout(flush, DICTATION.quiet);
    };

    // On the terminal's element, so after the page's gate on the window and before xterm.js, whose
    // listeners are on the field itself.
    const on = (name, fn) => el.addEventListener(name, (e) => {
        if (e.target === field) fn(e);
    }, true);
    on('keydown', (e) => {
        if (!ios && !theirs && !theirsEnds && !held.holding) return;
        if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key) || e.metaKey) return;
        if (e.keyCode === 229 || e.keyCode === 0 || e.isComposing) {
            // An IME's key: its text comes as an edit, and xterm.js would send the difference.
            if (held.text !== null) e.stopPropagation();
            else {
                flush();
                keyed = true;
            }
            return;
        }
        keyed = true;
        // A key pressed in a composition is xterm.js's to order; one of the bar's is not known to the
        // keyboard, which goes on composing.
        if (!(e.isTrusted ? flush() : settle()) || !ios) return;
        if (performance.now() - lastAt > DICTATION.late) return;
        // xterm.js empties the field at an Enter or a ^C. iOS, still to write the words' last version,
        // would not find them, and would write all of them once more.
        const { value } = field;
        if (e.keyCode === 13) held.entered(value.length);
        setTimeout(() => {
            if (field.value === '' && document.activeElement === field) field.value = value;
        }, 0);
    });
    on('keyup', () => { keyed = false; });
    on('beforeinput', (e) => {
        if (!ours && (!ios || keyed || theirsEnds || e.isComposing || !takes())) return;
        if (!held.holding && armed() && [...(e.data ?? '')].length === 1) return;
        held.before(field.value, field.selectionStart);
    });
    on('input', (e) => {
        const by = keyed;
        keyed = false;
        if (!ours && (by || !ios)) return;
        const first = held.all === '';
        if (!held.edit(e.inputType, field.value, performance.now())) return;
        e.stopPropagation();
        if (first && held.all !== '') started();
        changed();
    });
    on('compositionstart', (e) => {
        if (ios && !keyed && held.composes(field.value, performance.now())) {
            ours = true;
            e.stopPropagation();
            return;
        }
        flush();
        theirs = true;
        theirsAt = field.value.length;
        theirsWent = ready();
    });
    on('compositionupdate', (e) => {
        if (ours) e.stopPropagation();
    });
    on('compositionend', (e) => {
        if (ours) {
            e.stopPropagation();
            if (ios) {
                ours = false;
                changed();
                return;
            }
            // Its last edit may come after its end.
            setTimeout(() => {
                ours = false;
                flush();
            }, 0);
            return;
        }
        theirs = false;
        theirsEnds = true;
        setTimeout(() => {
            if (theirsEnds) keepTheirs();
            theirsEnds = false;
        }, 0);
    });
    // Before xterm.js empties the field, and with it a composition it was still to send. The words go
    // to this terminal, whatever has the keys next.
    on('blur', () => {
        if (!settle()) {
            if (theirs || theirsEnds) keepTheirs();
            held.left();
            show();
        }
        keyed = false;
        ours = false;
        theirs = false;
        theirsEnds = false;
        held.text = null;
        held.fresh();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') settle();
    });
    // A tap may be a program's to act on, and comes after the words.
    el.addEventListener('mousedown', () => {
        if (held.holding) flush();
    }, true);
    // The key bar's characters, a paste, a file's path.
    for (const name of ['input', 'paste']) {
        const own = term[name];
        term[name] = (data, user = true) => {
            if (user && !typing) settle();
            return own.call(term, data, user);
        };
    }
    term.onRender(place);
    term.onResize(place);

    return {
        place,
        // The terminal it was meant for is over. Whether there was any.
        drop() {
            const any = held.all !== '';
            clearTimeout(timer);
            held.take(field.value.length);
            show();
            return any;
        },
    };
}
