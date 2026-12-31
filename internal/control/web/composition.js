// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A phrase being composed (an input method's, or Android's voice typing), and what comes in the
// middle of it. xterm.js sends a composition once it ends. What the page sends before that went out
// ahead of the words, or emptied the field with the words in it. So whatever comes next ends the
// composition: its words are typed as they stand, then the next thing. The field is emptied, which is
// how a browser and its input method learn that it is over; xterm.js does so at an Enter and a paste.

import { outgoing } from './dictation.js';

// Shift, Ctrl, Alt, Caps Lock, and a key the input method took: a composition goes on through these.
const COMPOSES_ON = [16, 17, 18, 20, 229];

// ready: whether what is typed now reaches the terminal. type: types the words. lost: says that words
// were not typed.
export function mountCompositions({ term, el, ready, type, lost }) {
    const field = term.textarea;
    let open = false;
    let unsent = false;     // one ended, and xterm.js sends it a turn later
    let from = 0;           // where in the field the words xterm.js has not sent begin
    let began = 0;          // and the composition

    const words = () => field.value.slice(from);
    const end = () => {
        field.value = '';
        // Chromium says nothing of one that ends so.
        field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, composed: true }));
        unsent = false;
    };
    const settle = () => {
        if (!open && !unsent) return;
        const text = words();
        end();
        if (text === '') return;
        if (ready()) type(outgoing(text, term.modes.bracketedPasteMode));
        else lost();
    };

    // On the terminal's element, so after the page's gate on the window and before xterm.js, whose
    // listeners are on the field itself.
    const on = (name, fn) => el.addEventListener(name, (e) => {
        if (e.target === field) fn(e);
    }, true);
    on('compositionstart', () => {
        open = true;
        began = field.value.length;
        // One can begin in the turn another ends.
        if (!unsent) from = began;
    });
    on('compositionend', () => {
        open = false;
        unsent = true;
        setTimeout(() => {
            if (!ready() && words() !== '') lost();
            unsent = false;
            from = began;
        }, 0);
    });
    on('keydown', (e) => {
        if (!COMPOSES_ON.includes(e.keyCode)) settle();
    });
    on('blur', settle);
    // The key bar's characters, a paste, a file's path.
    for (const name of ['input', 'paste']) {
        const own = term[name];
        term[name] = (data, user = true) => {
            if (user) settle();
            own.call(term, data, user);
        };
    }

    return {
        settle,
        // The session the words were for is over. Whether there were any.
        drop() {
            if (!open && !unsent) return false;
            const any = words() !== '';
            end();
            return any;
        },
    };
}
