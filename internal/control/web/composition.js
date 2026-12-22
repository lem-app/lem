// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A phrase being composed (an input method's, or Android's voice typing), and what is sent in the
// middle of it. xterm.js sends a composition when it ends. The page can send something before that,
// which the keyboard knows nothing of: a key of the bar went out ahead of the words it was pressed
// after, or went after them and the whole phrase then went once more. When the field lost the focus
// xterm.js emptied it, and the words were gone.

import { beyond } from './dictation.js';

// takes: whether this terminal is typed into at all. ready: whether what is typed now reaches it.
// offline: whether that is for want of a connection. lost: says that words were not typed for that.
export function mountCompositions({ term, el, takes, ready, offline, lost }) {
    const field = term.textarea;
    const helper = term._core?._compositionHelper;
    if (!helper?._compositionPosition) return;
    let from = -1;          // where in the field the composition began; -1: there is none
    let went = false;       // it began with a connection to send it on
    let ended = false;      // it ended, and its text is sent a turn later
    let cut = null;         // the words of it sent already; the rest is read here, not by xterm.js

    const send = term.input.bind(term);
    const text = () => field.value.slice(from);
    const reset = () => {
        from = -1;
        ended = false;
        cut = null;
    };
    const tell = () => {
        if (went && offline() && takes() && text() !== '') lost();
    };
    // The end of a composition cut in two: what it says beyond the words sent.
    const finish = () => {
        const rest = beyond(cut, text());
        tell();
        reset();
        if (rest !== '') send(rest);
    };
    // The words so far, before what comes next.
    const settle = () => {
        if (from < 0) return;
        if (cut !== null && ended) {
            finish();
            return;
        }
        if (!ready()) return;
        if (cut !== null) {
            const more = beyond(cut, text());
            cut = text();
            if (more !== '') send(more);
            return;
        }
        const words = text();
        // Learned a turn late, and the words can be longer than when it last looked.
        helper._compositionPosition.end = field.value.length;
        // As a key pressed now would make it.
        helper.keydown({ keyCode: 0 });
        if (ended) reset();
        else cut = words;
    };

    // On the terminal's element, so after the page's gate on the window and before xterm.js, whose
    // listeners are on the field itself.
    const on = (name, fn) => el.addEventListener(name, (e) => {
        if (e.target === field) fn(e);
    }, true);
    on('compositionstart', () => {
        // xterm.js reads one that begins before the last was sent.
        if (cut !== null && ended) finish();
        reset();
        from = field.value.length;
        went = !offline();
    });
    for (const name of ['compositionupdate', 'input']) {
        on(name, (e) => {
            if (cut !== null) e.stopPropagation();
        });
    }
    on('compositionend', (e) => {
        if (from < 0) return;
        ended = true;
        if (cut !== null) e.stopPropagation();
        const mine = from;
        setTimeout(() => {
            if (!ended || from !== mine) return;
            if (cut !== null) finish();
            else {
                tell();
                reset();
            }
        }, 0);
    });
    on('keydown', (e) => {
        if (from < 0) return;
        if (e.keyCode === 229 || e.isComposing) {
            // xterm.js would send how the field changed.
            if (cut !== null) e.stopPropagation();
        } else if (!e.isTrusted || cut !== null) settle();
    });
    on('blur', () => {
        if (from < 0) return;
        settle();
        if (cut === null) tell();
        reset();
    });
    // The key bar's characters, a paste, a file's path.
    for (const name of ['input', 'paste']) {
        const own = term[name];
        term[name] = (data, user = true) => {
            if (user) settle();
            own.call(term, data, user);
            // The field emptied ends a composition, and the browser may not say so.
            if (field.value === '') reset();
        };
    }
}
