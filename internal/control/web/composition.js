// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A phrase being composed (an input method's, or Android's voice typing), and what the page sends in
// the middle of it. xterm.js sends a composition once it ends, and knows only of keys that come
// before that: a character of the key bar went out ahead of the words it was pressed after, a key of
// it made xterm.js send the words and then all of them again, and a paste or the focus going emptied
// the field with the words in it. So the words so far are sent first, and at the end what it says
// beyond them.

import { beyond } from './dictation.js';

// Shift, Ctrl, Alt, Caps Lock, and a key the input method took: xterm.js composes on through these.
const COMPOSES_ON = [16, 17, 18, 20, 229];

// takes: whether this terminal is typed into at all. ready: whether what is typed now reaches it.
// offline: whether that is for want of a connection. type: makes the call that types the words. lost:
// says that words were not typed for want of a connection.
export function mountCompositions({ term, el, takes, ready, offline, type, lost }) {
    const field = term.textarea;
    const helper = term._core?._compositionHelper;
    if (typeof helper?._isComposing !== 'boolean' || typeof helper._isSendingComposition !== 'boolean') return;
    const view = el.querySelector('.composition-view');
    const send = term.input.bind(term);
    let open = false;
    let from = 0;           // where in the field the composition began
    let sent = null;        // the words of it sent already; null: xterm.js has it still
    let went = false;       // it began with a connection to send it on

    const words = () => field.value.slice(from);
    const rest = () => beyond(sent ?? '', words());
    const flush = () => {
        const more = rest();
        sent = words();
        helper._isComposing = false;
        helper._isSendingComposition = false;
        view.classList.remove('active');
        if (more !== '') type(() => send(more));
    };
    const settle = () => {
        if ((open || helper._isSendingComposition) && ready()) flush();
    };
    const tell = () => {
        if (went && offline() && takes() && rest() !== '') lost();
        went = false;
    };
    const emptied = () => {
        open = false;
        from = 0;
    };

    // On the terminal's element, so after the page's gate on the window and before xterm.js, whose
    // listeners are on the field itself.
    const on = (name, fn) => el.addEventListener(name, (e) => {
        if (e.target === field) fn(e);
    }, true);
    on('compositionstart', () => {
        if (helper._isSendingComposition && sent !== null) flush();
        open = true;
        from = field.value.length;
        sent = null;
        went = !offline();
    });
    // Shown with only what is not sent. Never composing with the view hidden: xterm.js gives the field
    // the view's height, and a line height of 0 hangs Chromium.
    const goesOn = () => {
        if (!open || sent === null) return;
        view.textContent = rest();
        view.classList.add('active');
        helper._isComposing = true;
    };
    on('input', goesOn);
    // A turn later, as xterm.js reads it, and before xterm.js does.
    on('compositionend', () => {
        open = false;
        setTimeout(() => {
            if (open) return;
            tell();
            if (helper._isSendingComposition && sent !== null) flush();
        }, 0);
    });
    on('keydown', (e) => {
        if (!COMPOSES_ON.includes(e.keyCode)) settle();
        else if (e.isComposing) goesOn();
    });
    on('blur', () => {
        settle();
        tell();
        emptied();
    });
    // The key bar's characters, a paste, a file's path.
    for (const name of ['input', 'paste']) {
        const own = term[name];
        term[name] = (data, user = true) => {
            if (user) settle();
            const had = field.value !== '';
            own.call(term, data, user);
            if (had && field.value === '') emptied();
        };
    }
}
