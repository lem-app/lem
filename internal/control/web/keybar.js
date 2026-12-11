// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

/**
 * The key bar: a row of the keys a phone's keyboard lacks, shown just above
 * the on-screen keyboard in the terminal frame (term.js mounts it). One
 * row, scrolled sideways: esc, tab, ctrl, alt, the arrows, / | \ ~ - _,
 * home, end, pgup, pgdn, find (term.js's find bar: the one key that sends
 * nothing); and, fixed at its end, a button that hides the keyboard (the
 * terminal's input loses the focus).
 *
 * What a key sends. Every byte goes through the frame's one input path
 * (xterm's onData, then term.js's send), so whatever gates that path (the
 * stale history view; a view-only terminal) gates the bar too:
 *   - esc, tab, the arrows, home, end, pgup and pgdn are xterm's own keys: a
 *     keydown (and keyup) synthesized at xterm's textarea, with ctrl and alt
 *     as the bar has them, so xterm's own key handling makes the bytes,
 *     the program's application cursor mode (DECCKM) and the modified-key
 *     encodings (ctrl+left ESC[1;5D) included, exactly as for a hardware key;
 *   - / | \ ~ - _ are characters: ctrl and alt applied (withMods), then
 *     xterm's input, as typed text is.
 * The labels and what each key sends are fixed here: nothing a program
 * prints can change them (the only terminal state used is xterm's own
 * cursor mode, inside xterm). The bar reads no clipboard.
 *
 * ctrl and alt are sticky (modTap): a tap arms one for the next key, from
 * the bar or the system keyboard, after which it lets go; a second tap
 * within KEYBAR.doubleTap locks it until it is tapped again; a tap on an
 * armed one after that disarms it. A key the system keyboard types reaches
 * xterm's textarea as a key, a keypress or an input event (iOS and Android
 * send most text as input and composition events): whichever way, xterm
 * hands it to onData, where term.js asks typed() first. One character there
 * takes the armed modifiers (ctrl: its control byte, ctrlByte; alt: ESC
 * before it, what xterm sends for Alt off a Mac); more than one (a word an
 * IME or dictation commits, a paste) goes as it is and lets an armed
 * modifier go. Nothing is sent during an IME composition (xterm sends its
 * text when it ends). A paste never takes a modifier. A key the keyboard
 * sends as a key (Enter, Backspace; a hardware keyboard's arrows) gets the
 * modifiers by the same synthesized keydown as the bar's own (key()).
 *
 * Taps. A key acts when the finger lifts without having moved (a sideways
 * drag scrolls the row instead: touch-action pan-x, and the browser then
 * cancels the pointer). The arrows and pgup/pgdn repeat while held
 * (KEYBAR.repeatDelay, then every KEYBAR.repeatEvery ms), until the finger
 * lifts, leaves or is cancelled. The bar takes no focus and keeps the
 * keyboard up: pointerdown and mousedown are cancelled (no focus change, no
 * selection, no long-press callout, no paste menu); touches on it never
 * reach the terminal's own gestures (they are on the terminal's element,
 * not here).
 *
 * Hide keyboard. On the finger's lift the terminal's input loses the focus,
 * so the system's keyboard goes, and the bar with it (the next update). The
 * rest of that tap is then swallowed (quiet): its touchend cancelled (no
 * click is made of it), and the mouse events and click a browser still
 * makes of it stopped, until the next touch or KEYBAR.hideQuiet. A browser
 * hit-tests that click after the lift, where the bar was: Safari on iOS
 * dispatches it on a later turn of its run loop (WebKit's WebPage::
 * handleSyntheticClick, then completeSyntheticClick), once the bar is gone
 * and the grid is under the finger. The grid's click focuses the terminal
 * (term.js), and a focus during a tap raises the keyboard again.
 *
 * When it shows (keyboardState): the primary pointer is coarse (a touch
 * screen; no browser sniffing), the terminal's input has the focus, and
 * the frame is at least KEYBAR.keyboard px shorter than it was when nothing
 * in it had the focus, at the same width (a keyboard already up when the
 * focus comes, raised for something else, counts: keyboardState). The
 * dashboard ends the frame at
 * the keyboard's top (Android: the layout viewport shrinks; iOS: its
 * visualViewport handling), so a frame that shrank while its input has the
 * focus is the keyboard. It stays up until the frame is back to about its
 * height before (on a phone the dashboard then hides its chrome, and the
 * frame grows back by that much). An iPad with a hardware keyboard shows no
 * on-screen keyboard (at most iPadOS's short shortcut bar), so no bar.
 * Placement: fixed at the bottom of the frame's visual viewport (tracked
 * through visualViewport's resize and scroll), and the terminal's box ends
 * above it, so its rows refit above the bar, never under it.
 */

/** Timings and sizes, in ms and CSS px. */
export const KEYBAR = Object.freeze({
    // A second tap on ctrl or alt within this locks it.
    doubleTap: 400,
    // A held arrow (or pgup, pgdn): its first repeat after repeatDelay,
    // then one every repeatEvery (20 a second).
    repeatDelay: 400,
    repeatEvery: 50,
    // A finger that moves this far is scrolling the bar, not pressing.
    slop: 10,
    // The least a frame shrinks for an on-screen keyboard: more than
    // iPadOS's shortcut bar (about 55-70), less than any phone's or
    // tablet's keyboard (about 160 in a phone's landscape). The dashboard
    // has the same (lib/viewport.ts, KEYBOARD_MIN).
    keyboard: 150,
    // Once up, the keyboard is down only when the frame is back within
    // this of its height before it (rounding): on a phone the dashboard
    // hides its chrome while the keyboard is up, so the frame grows back
    // by the chrome's height, less than the keyboard's.
    settle: 8,
    // The fewest pixels of terminal the bar leaves; less, and it does not show.
    minTerminal: 48,
    // After Hide keyboard, the longest its tap's own touchend and mouse
    // events and click are swallowed (a new touch ends it sooner).
    hideQuiet: 1000,
});

/**
 * The keys, in order. kind: 'key' (xterm's own key: key, code, keyCode),
 * 'char' (a character), 'mod' (ctrl, alt), 'action' (find: onFind, no
 * bytes). repeat: repeats while held.
 * narrow: a narrower key (the arrows). group: starts a group (a little
 * more space before it).
 */
export const KEYS = Object.freeze([
    { id: 'esc', label: 'esc', aria: 'Escape', kind: 'key', key: 'Escape', code: 'Escape', keyCode: 27 },
    { id: 'tab', label: 'tab', aria: 'Tab', kind: 'key', key: 'Tab', code: 'Tab', keyCode: 9 },
    { id: 'ctrl', label: 'ctrl', aria: 'Control', kind: 'mod' },
    { id: 'alt', label: 'alt', aria: 'Alt', kind: 'mod' },
    { id: 'left', label: '←', aria: 'Left', kind: 'key', key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, repeat: true, narrow: true, group: true },
    { id: 'down', label: '↓', aria: 'Down', kind: 'key', key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, repeat: true, narrow: true },
    { id: 'up', label: '↑', aria: 'Up', kind: 'key', key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, repeat: true, narrow: true },
    { id: 'right', label: '→', aria: 'Right', kind: 'key', key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, repeat: true, narrow: true },
    { id: 'slash', label: '/', aria: 'Slash', kind: 'char', ch: '/', group: true },
    { id: 'bar', label: '|', aria: 'Vertical bar', kind: 'char', ch: '|' },
    { id: 'backslash', label: '\\', aria: 'Backslash', kind: 'char', ch: '\\' },
    { id: 'tilde', label: '~', aria: 'Tilde', kind: 'char', ch: '~' },
    { id: 'hyphen', label: '-', aria: 'Hyphen', kind: 'char', ch: '-' },
    { id: 'underscore', label: '_', aria: 'Underscore', kind: 'char', ch: '_' },
    { id: 'home', label: 'home', aria: 'Home', kind: 'key', key: 'Home', code: 'Home', keyCode: 36, group: true },
    { id: 'end', label: 'end', aria: 'End', kind: 'key', key: 'End', code: 'End', keyCode: 35 },
    { id: 'pgup', label: 'pgup', aria: 'Page up', kind: 'key', key: 'PageUp', code: 'PageUp', keyCode: 33, repeat: true },
    { id: 'pgdn', label: 'pgdn', aria: 'Page down', kind: 'key', key: 'PageDown', code: 'PageDown', keyCode: 34, repeat: true },
    { id: 'find', label: 'find', aria: 'Find', kind: 'action', group: true },
]);

/** The bar's keys: KEYS, without find where there is none (mountKeyBar). */
export function barKeys({ find }) {
    return find ? KEYS : KEYS.filter((k) => k.kind !== 'action');
}

/**
 * The keys the system keyboard sends as keys that an armed modifier
 * applies to (key()): Backspace, Tab, Enter, Escape, and a hardware
 * keyboard's page, end, home and arrow keys. By keyCode, as xterm reads them.
 */
const MODDED_KEYS = new Set([8, 9, 13, 27, 33, 34, 35, 36, 37, 38, 39, 40]);

/** A modifier: { state: 'off' | 'armed' | 'locked', at: when it was last tapped }. */
export const MOD_OFF = Object.freeze({ state: 'off', at: -Infinity });

/**
 * A tap on ctrl or alt at now: off arms it; armed locks it if the tap
 * before was within doubleTap, else turns it off; locked turns it off.
 */
export function modTap(m, now, doubleTap = KEYBAR.doubleTap) {
    if (m.state === 'off') return { state: 'armed', at: now };
    if (m.state === 'armed' && now - m.at <= doubleTap) return { state: 'locked', at: now };
    return { state: 'off', at: now };
}

/** After a key that took the modifier: armed lets go, locked stays. */
export function modUsed(m) {
    return m.state === 'armed' ? { state: 'off', at: m.at } : m;
}

/**
 * The control character Ctrl with ch types, or null when it has none: the
 * terminal convention, '@' to '~' to their low five bits (letters in either
 * case, @ [ \ ] ^ _ and ` { | } ~), space and 2 NUL, 3 to 7 ESC to US, 8 and
 * ? DEL, / US. It agrees with xterm's own Ctrl for every key xterm maps
 * (letters, space, 3 to 8, [ \ ], _ and @) and adds what a keyboard without
 * those keys cannot reach otherwise (Ctrl+/ for ^_, Ctrl+? for DEL).
 */
export function ctrlByte(ch) {
    if (typeof ch !== 'string' || ch.length !== 1) return null;
    const c = ch.charCodeAt(0);
    if (c >= 0x40 && c <= 0x7e) return String.fromCharCode(c & 0x1f);
    if (ch === ' ' || ch === '2') return '\x00';
    if (c >= 0x33 && c <= 0x37) return String.fromCharCode(c - 0x33 + 0x1b);
    if (ch === '8' || ch === '?') return '\x7f';
    if (ch === '/') return '\x1f';
    return null;
}

/**
 * One character with the modifiers: Ctrl its control character (ctrlByte;
 * the character itself where it has none), then Alt an ESC before it.
 */
export function withMods(ch, { ctrl = false, alt = false } = {}) {
    const s = ctrl ? (ctrlByte(ch) ?? ch) : ch;
    return alt ? `\x1b${s}` : s;
}

/**
 * What typed text (xterm's onData, from the system keyboard) becomes with
 * the modifiers: { data, used }. used: an armed modifier lets go. Nothing
 * when no modifier is on. Data that starts with ESC is not typed text but a
 * key's sequence or xterm's own reply to the program (a cursor report, a
 * mouse report): untouched, and it uses no modifier. One character (one
 * code point) takes the modifiers; more than one (a word an IME or
 * dictation commits) goes as it is, and uses them up.
 */
export function typedWithMods(data, mods) {
    if ((!mods.ctrl && !mods.alt) || data === '' || data.charCodeAt(0) === 0x1b) return { data, used: false };
    const one = [...data].length === 1;
    return { data: one ? withMods(data, mods) : data, used: true };
}

/**
 * Whether the on-screen keyboard is up, from the frame's size and focus.
 * s: { width, ref, low, up } (ref: the frame's height with no keyboard at
 * this width, null when unknown; low: the least height seen since it was
 * unknown). editing: the frame's input has the focus. Without the focus no
 * keyboard is up for this frame, so ref is the height now, unless the frame
 * is a whole keyboard (min) shorter than ref: a keyboard that came up for
 * something else (another pane's frame, a field of the dashboard's) and
 * stays up as the focus moves here (a pane chosen, a tap on this one), so
 * ref is kept. A frame with no size (hidden: a pane not shown) changes
 * nothing, so a pane shown again with that keyboard up still has its ref
 * from before. With the focus, the keyboard is up
 * once the frame is min px shorter than ref, and stays up while the frame
 * is more than KEYBAR.settle shorter (the dashboard's chrome stepping aside
 * on a phone gives the frame back part of what the keyboard took: its
 * lib/viewport.ts, chromeAway). A rotation with the keyboard
 * up keeps it up, its ref unknown until the frame grows by min again (the
 * keyboard went down: Android's back key leaves the focus where it was).
 */
export function keyboardState(s, { width, height, editing }, min = KEYBAR.keyboard) {
    if (s !== null && (width <= 0 || height <= 0)) return s;
    if (!editing) {
        const kept = s !== null && width === s.width && s.ref !== null && s.ref - height >= min;
        return { width, ref: kept ? s.ref : height, low: height, up: false };
    }
    if (s === null || width !== s.width) {
        return s !== null && s.up ? { width, ref: null, low: height, up: true } : { width, ref: height, low: height, up: false };
    }
    if (s.ref === null) {
        const low = Math.min(s.low, height);
        return height - low >= min ? { width, ref: height, low: height, up: false } : { width, ref: null, low, up: true };
    }
    const short = s.ref - height;
    return { width, ref: s.ref, low: Math.min(s.low, height), up: s.up ? short > KEYBAR.settle : short >= min };
}

/**
 * A held key's repeat: start() fires fire() after delay, then every every
 * ms, until stop(). timers: setTimeout and friends (a test's fakes).
 */
export function repeater(fire, { delay = KEYBAR.repeatDelay, every = KEYBAR.repeatEvery, timers = globalThis } = {}) {
    let first = null;
    let next = null;
    let fired = 0;
    const stop = () => {
        if (first !== null) timers.clearTimeout(first);
        if (next !== null) timers.clearInterval(next);
        first = null;
        next = null;
    };
    const tick = () => {
        fired++;
        fire();
    };
    return {
        start() {
            stop();
            fired = 0;
            first = timers.setTimeout(() => {
                first = null;
                next = timers.setInterval(tick, every);
                tick();
            }, delay);
        },
        stop,
        get running() {
            return first !== null || next !== null;
        },
        get fired() {
            return fired;
        },
    };
}

/** The hide-keyboard icon, drawn here (no asset): a keyboard over a chevron. */
function hideIcon(doc) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    for (const [k, v] of Object.entries({
        width: '22', height: '22', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6',
        'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false',
    })) svg.setAttribute(k, v);
    const rect = doc.createElementNS(NS, 'rect');
    for (const [k, v] of Object.entries({ x: '2.5', y: '3.5', width: '19', height: '11', rx: '2' })) rect.setAttribute(k, v);
    const path = doc.createElementNS(NS, 'path');
    path.setAttribute('d', 'M6 7h.01M9 7h.01M12 7h.01M15 7h.01M18 7h.01M6 10.5h.01M18 10.5h.01M9 10.5h6M9 18l3 3 3-3');
    svg.append(rect, path);
    return svg;
}

/**
 * The bar, in the frame's document. term: xterm's Terminal; el: the
 * terminal's element (its box ends above the bar). enabled(): whether the
 * bar may show at all (false in a view-only terminal). onFind(): the find
 * key's tap (term.js opens its find bar, whose field takes the focus);
 * find: whether there is a find key (false: none, the search addon
 * missing). held(): while true the bar's keys do nothing and it shows
 * dimmed (term.js: while its find field has the focus, so a key meant for
 * the field never reaches the shell).
 * Returns:
 *   key(e)      xterm's custom key handler asks first: true when the bar
 *               took the key (an armed modifier applied to it)
 *   typed(data) onData asks first: the data to send (typedWithMods)
 *   update()    the bar shown or hidden again (after enabled() changed)
 */
export function mountKeyBar({ term, el, enabled = () => true, onFind = () => {}, find = true, held = () => false }) {
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    const ta = term.textarea;
    const coarse = win.matchMedia('(pointer: coarse)');

    const bar = doc.createElement('div');
    bar.className = 'lem-keybar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Terminal keys');
    bar.hidden = true;
    const row = doc.createElement('div');
    row.className = 'lem-keys';
    const buttons = new Map();
    for (const k of barKeys({ find })) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.tabIndex = -1;
        b.className = `lem-key lem-key-${k.kind}${k.narrow ? ' lem-arrow' : ''}${k.group ? ' lem-group' : ''}`;
        b.dataset.key = k.id;
        b.textContent = k.label;
        b.setAttribute('aria-label', k.aria);
        if (k.kind === 'mod') {
            b.setAttribute('aria-pressed', 'false');
            b.dataset.state = 'off';
        }
        buttons.set(b, k);
        row.append(b);
    }
    const hide = doc.createElement('button');
    hide.type = 'button';
    hide.tabIndex = -1;
    hide.className = 'lem-key lem-hide';
    hide.setAttribute('aria-label', 'Hide keyboard');
    hide.append(hideIcon(doc));
    bar.append(row, hide);
    doc.body.append(bar);

    // The modifiers, and the state of each one's button.
    const mods = { ctrl: MOD_OFF, alt: MOD_OFF };
    const on = () => ({ ctrl: mods.ctrl.state !== 'off', alt: mods.alt.state !== 'off' });
    const paint = () => {
        for (const [b, k] of buttons) {
            if (k.kind !== 'mod') continue;
            const s = mods[k.id].state;
            b.dataset.state = s;
            b.setAttribute('aria-pressed', s === 'off' ? 'false' : 'true');
            // The name stays; a screen reader hears locked as a description.
            if (s === 'locked') b.setAttribute('aria-description', 'locked');
            else b.removeAttribute('aria-description');
        }
    };
    const used = () => {
        mods.ctrl = modUsed(mods.ctrl);
        mods.alt = modUsed(mods.alt);
        paint();
    };
    const reset = () => {
        mods.ctrl = MOD_OFF;
        mods.alt = MOD_OFF;
        paint();
    };

    // The bar's own input, which typed() passes through untouched.
    let sending = false;
    const sendKey = (k, m, shift = false) => {
        sending = true;
        try {
            for (const type of ['keydown', 'keyup']) {
                const e = new win.KeyboardEvent(type, {
                    key: k.key, code: k.code, keyCode: k.keyCode, which: k.keyCode,
                    ctrlKey: m.ctrl, altKey: m.alt, shiftKey: shift, bubbles: true, cancelable: true,
                });
                // An engine that ignores the legacy members: xterm reads keyCode.
                if (e.keyCode !== k.keyCode) {
                    Object.defineProperty(e, 'keyCode', { get: () => k.keyCode });
                    Object.defineProperty(e, 'which', { get: () => k.keyCode });
                }
                ta.dispatchEvent(e);
            }
        } finally {
            sending = false;
        }
    };
    const sendChar = (ch, m) => {
        sending = true;
        try {
            term.input(withMods(ch, m));
        } finally {
            sending = false;
        }
    };
    const act = (k) => {
        if (held()) return;
        if (k.kind === 'key') sendKey(k, on());
        else if (k.kind === 'char') sendChar(k.ch, on());
    };

    // A paste takes no modifier (and lets an armed one go); xterm's paste
    // runs inside the paste event's dispatch, after this listener.
    let pasting = false;
    win.addEventListener('paste', () => {
        pasting = true;
        used();
        win.setTimeout(() => { pasting = false; }, 0);
    }, true);

    // Presses (header comment). press: the key under a finger, or null.
    let press = null;
    let lastTap = -Infinity;
    const rep = repeater(() => {
        if (press !== null) {
            press.repeated = true;
            act(press.k);
        }
    });
    const endPress = () => {
        if (press === null) return;
        press.b.classList.remove('lem-down');
        rep.stop();
        if (press.repeated) used();
        press = null;
    };
    // The terminal's input keeps (or gets back) the focus: the keyboard stays.
    const keepFocus = () => {
        const a = doc.activeElement;
        if (a instanceof win.HTMLTextAreaElement || a instanceof win.HTMLInputElement) return;
        term.focus();
    };
    // After Hide keyboard is pressed (header comment, Hide keyboard): the
    // rest of that tap is nobody's, until the next touch or for
    // KEYBAR.hideQuiet. Capture, on the window: ahead of the terminal's
    // own listeners.
    let quietUntil = 0;
    const quiet = (e) => {
        if (performance.now() >= quietUntil) return;
        if (e.cancelable) e.preventDefault();
        if (e.type !== 'touchend') e.stopPropagation();
    };
    for (const type of ['touchend', 'mousedown', 'mouseup', 'click']) {
        win.addEventListener(type, quiet, { capture: true, passive: false });
    }
    for (const type of ['pointerdown', 'touchstart']) {
        win.addEventListener(type, () => { quietUntil = 0; }, { capture: true, passive: true });
    }
    const tapped = (b, byPointer = false) => {
        if (b === hide) {
            reset();
            if (byPointer) quietUntil = performance.now() + KEYBAR.hideQuiet;
            if (doc.activeElement instanceof win.HTMLElement) doc.activeElement.blur();
            return;
        }
        const k = buttons.get(b);
        if (k === undefined || held()) return;
        if (k.kind === 'action') {
            // Find: its field takes the focus (the keyboard stays up).
            onFind();
            return;
        }
        if (k.kind === 'mod') {
            mods[k.id] = modTap(mods[k.id], performance.now());
            paint();
        } else {
            act(k);
            used();
        }
        keepFocus();
    };
    const target = (e) => (e.target instanceof win.Element ? e.target.closest('.lem-key') : null);
    bar.addEventListener('pointerdown', (e) => {
        e.preventDefault();   // no focus change, no selection
        const b = target(e);
        endPress();
        if (b === null || (e.pointerType === 'mouse' && e.button !== 0)) return;
        const k = buttons.get(b);
        press = { b, k, id: e.pointerId, x: e.clientX, y: e.clientY, repeated: false };
        b.classList.add('lem-down');
        if (k?.repeat) rep.start();
    });
    bar.addEventListener('pointermove', (e) => {
        if (press === null || e.pointerId !== press.id) return;
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) >= KEYBAR.slop) endPress();
    });
    bar.addEventListener('pointerup', (e) => {
        if (press === null || e.pointerId !== press.id) return;
        const { b, repeated } = press;
        endPress();
        lastTap = performance.now();
        if (!repeated) tapped(b, true);
        else keepFocus();
    });
    for (const type of ['pointercancel', 'pointerleave']) {
        bar.addEventListener(type, (e) => {
            if (press !== null && e.pointerId === press.id) endPress();
        });
    }
    // The pointer's default actions (focus, the long-press menu, a text
    // selection) are cancelled; a click with no press before it (a screen
    // reader's activation, a keyboard) acts as a tap.
    bar.addEventListener('mousedown', (e) => e.preventDefault());
    bar.addEventListener('contextmenu', (e) => e.preventDefault());
    bar.addEventListener('selectstart', (e) => e.preventDefault());
    bar.addEventListener('click', (e) => {
        e.preventDefault();
        const b = target(e);
        if (b !== null && performance.now() - lastTap > 600) tapped(b);
    });
    win.addEventListener('blur', endPress);
    doc.addEventListener('visibilitychange', endPress);

    // Shown or hidden, and placed (header comment).
    const editing = () => {
        if (!doc.hasFocus()) return false;
        const a = doc.activeElement;
        return (a instanceof win.HTMLTextAreaElement || a instanceof win.HTMLInputElement) && !a.readOnly && !a.disabled;
    };
    let kb = keyboardState(null, { width: win.innerWidth, height: win.visualViewport?.height ?? win.innerHeight, editing: false });
    let shown = false;
    const update = () => {
        const vv = win.visualViewport;
        // The visible height, and how far the visual viewport's bottom is
        // above the layout viewport's: in the dashboard's frame these are
        // the frame's height and 0 (the dashboard ends the frame at the
        // keyboard); where a keyboard only shrinks the visual viewport (a
        // page of its own on iOS) the keyboard's top.
        kb = keyboardState(kb, { width: win.innerWidth, height: vv ? vv.height : win.innerHeight, editing: editing() });
        const below = vv ? Math.max(0, Math.round(win.innerHeight - (vv.offsetTop + vv.height))) : 0;
        const want = enabled() && coarse.matches && kb.up;
        const h0 = held();
        bar.classList.toggle('lem-held', h0);
        if (h0) bar.setAttribute('aria-disabled', 'true');
        else bar.removeAttribute('aria-disabled');
        if (want) {
            bar.hidden = false;
            bar.style.bottom = `${below}px`;
        }
        const h = want ? bar.offsetHeight : 0;
        const show = want && win.innerHeight - below - h >= KEYBAR.minTerminal;
        bar.hidden = !show;
        if (show) {
            // The bar's transparent top is the grid's margin there.
            el.style.bottom = `${below + h}px`;
            doc.body.style.setProperty('--lem-keybar-space', `${below + h}px`);
        } else {
            el.style.bottom = '';
            doc.body.style.removeProperty('--lem-keybar-space');
        }
        doc.body.classList.toggle('lem-keybar-on', show);
        if (shown && !show) {
            endPress();
            reset();
            row.scrollLeft = 0;
        }
        shown = show;
    };
    // Focus moves settle before the next look (focusout comes before the
    // new element has the focus).
    let queued = 0;
    const soon = () => {
        if (queued !== 0) return;
        queued = win.setTimeout(() => {
            queued = 0;
            update();
        }, 0);
    };
    win.addEventListener('resize', update);
    win.visualViewport?.addEventListener('resize', update);
    win.visualViewport?.addEventListener('scroll', update);
    doc.addEventListener('focusin', soon);
    doc.addEventListener('focusout', soon);
    win.addEventListener('focus', soon);
    win.addEventListener('blur', soon);
    coarse.addEventListener?.('change', update);

    return {
        key(e) {
            const m = on();
            if (!e.isTrusted || e.type !== 'keydown' || (!m.ctrl && !m.alt) || e.isComposing
                || e.ctrlKey || e.altKey || e.metaKey || !MODDED_KEYS.has(e.keyCode)) return false;
            e.preventDefault();
            sendKey({ key: e.key, code: e.code, keyCode: e.keyCode }, m, e.shiftKey);
            used();
            return true;
        },
        typed(data) {
            if (sending || pasting) return data;
            const r = typedWithMods(data, on());
            if (r.used) used();
            return r.data;
        },
        update,
    };
}
