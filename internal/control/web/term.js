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
 * A terminal frame: https://r<core>.<suffix>/__bb/term (ADR-0003 §4). It
 * holds this connection's certificate and PeerConnection and the vendored
 * xterm.js, and nothing else: no worker, no host-supplied script, and in
 * storage only the font size a pinch chose (below), a number checked on read.
 * It parses hostile bytes (anything the shell prints), so (ADR-0003 §9.1):
 *
 *   - links (OSC 8) open only http: and https: URLs, on click, with
 *     noopener,noreferrer; javascript:, data: and the rest do nothing;
 *   - OSC 52 (a program's copy: herdr's copy on select, neovim's "+y) is
 *     this file's, not a clipboard addon's, and writes only (programCopy):
 *     with the machine allowed by the user in the dashboard's own chrome
 *     (init's copy, then copy messages: this frame can ask, never grant),
 *     with this frame focused and shown, within PROGRAM_COPY.window of the
 *     user's own key, press, release or touch here, at most 100 KB of
 *     strict base64 UTF-8, cleaned (cleanCopy), at most one write every
 *     PROGRAM_COPY.every ms, and every write says so in the note. A query ('?') is never answered; nothing here reads the
 *     clipboard. Without the grant the write is held while the dashboard
 *     asks (copy_ask); where the browser refuses a write outside a gesture
 *     (Safari), a Copy button offers it;
 *   - windowOptions all false, so CSI 21 t and friends report no title;
 *   - a title the shell sets (OSC 0/2) goes nowhere: the dashboard shows no
 *     frame-supplied title;
 *   - pasted text has ESC removed. xterm 5.5.0 wraps a paste in
 *     ESC[200~ ... ESC[201~ in bracketed-paste mode but does not strip ESC
 *     from the text (checked in the pinned lib/xterm.js), so a pasted
 *     ESC[201~ would end the bracket early; this file strips it.
 *
 * Paste and copy. Every paste is the browser's paste event, which this file
 * takes first (cleanPaste): there is no clipboard-read and no
 * navigator.clipboard here. xterm 5.5.0 turns Ctrl+V into ^V and cancels the
 * keydown, so the browser never pasted; off a Mac this file hands Ctrl+V to
 * the browser instead (as Windows Terminal does; vim's visual block is then
 * Ctrl+Q). Ctrl+Shift+V, Shift+Insert, Cmd+V on a Mac and the context menu
 * were the browser's already. Copy is this file's (copySelection), not the
 * browser's shortcut: Cmd+C on a Mac, and elsewhere Ctrl+Shift+C (never ^C)
 * and, while text is selected, Ctrl+C and Ctrl+Insert. Ctrl+C then clears the
 * selection, so the next Ctrl+C interrupts (Windows Terminal's rule). The copy
 * runs in the key's own handler (a user gesture): document.execCommand('copy')
 * fires the copy event, which this file fills with the selection; where no
 * copy event fires, navigator.clipboard.writeText (the frame's allow is
 * clipboard-write; never clipboard-read). Cmd+C had been left to the
 * browser's own copy command, which then had to find xterm's selection
 * through a copy event on an empty textarea, and Ctrl+Shift+C did nothing.
 * Over a program that tracks the mouse (herdr, vim with mouse=a) a drag is
 * the program's; Shift-drag selects off a Mac and Option-drag on one
 * (macOptionClickForcesSelection: with xterm's default a Mac had no way to
 * select over such a program at all). The context menu's Copy is the
 * browser's, through the same copy event.
 *
 * Touch selection. A long press (LONG_PRESS ms, still) selects the word under
 * the finger, and moving on without lifting extends it; once lifted, a bar
 * with Copy shows over it, with a handle at each end to drag. Copy copies
 * (copySelection, on the tap: a user gesture) and clears; a tap anywhere else
 * on the terminal clears without typing or raising the keyboard. Android's
 * long-press contextmenu is cancelled while a selection is being made. A
 * long press on a blank cell (after the prompt, say) selects nothing: it is
 * the browser's, over xterm's input textarea moved under the finger, so its
 * menu or callout offers Paste, which arrives as the paste event below.
 *
 * Shift+Enter sends ESC CR, as Alt+Enter does (keyBytes). xterm 5.5.0 sends
 * a bare CR for it, so a program could not tell it from Enter. ESC CR is what
 * Claude Code's /terminal-setup binds Shift+Enter to in VS Code (also
 * xterm.js), and tmux passes it to the pane as M-Enter whatever its
 * extended-keys setting: a newline in Claude Code and similar prompts. A
 * CSI u Shift+Enter would not do: tmux drops it unless the pane's program
 * asked for extended keys. Ctrl+Enter stays CR (xterm's), Ctrl+J is LF.
 *
 * Right-click. While the program tracks the mouse (herdr, tmux with mouse
 * on, vim with mouse=a), xterm 5.5.0 reports the right-button press and
 * release to it but leaves the contextmenu event alone, so the browser's menu
 * opened over the program's own. Then this file cancels the contextmenu
 * event (menuToApp), as VS Code's and Windows Terminal's terminals do. With
 * no tracking the menu is the browser's (paste and copy with the mouse), and
 * Shift+right-click always gives it: xterm's override, as Shift also
 * bypasses mouse reporting (off a Mac xterm sends no report with Shift).
 *
 * Size. The grid fills the frame (term.css) and refits whenever the frame's
 * box changes (a ResizeObserver, so a dashboard layout change counts, not
 * only a window resize); xterm reports a changed size, and it goes to the
 * host as a resize. A zero-sized box (a hidden pane) is not a size. Full
 * screen is the dashboard's alone (its own element, not this frame), and
 * reaches this frame only as a new box size.
 *
 * Font size. 14 px with a mouse. On a touch screen (pointer: coarse) the
 * largest half pixel from 7 to 14 at which 80 columns fit, recomputed as the
 * width changes (rotation; a keyboard changes only the height), so a phone
 * shows a whole 80-column program, as Termius does: 7 px is the floor of
 * legible on a 2x-3x phone screen (14 to 21 device pixels a line), and an
 * iPhone's 390 px gives about 7.5. Two fingers pinch the font from 6 to 28 px,
 * live; the grid refits (and the shell is resized) when the pinch ends, and
 * the size is kept in this origin's localStorage (lem.term.font.v1), so this
 * terminal comes back at it. touch-action: none (term.css) keeps the page
 * from zooming or panning under the terminal.
 *
 * Touch scroll. One finger dragged up or down scrolls what is under it, one
 * wheel step per row of travel, with momentum after a flick (Termius'
 * behaviour); a sideways drag does nothing, and a tap still focuses (and
 * raises the keyboard) and a long press selects (above). Each step is:
 *   - while the program tracks the mouse, a synthetic WheelEvent at the
 *     finger, so xterm encodes the wheel report (button 64 or 65) in the
 *     program's protocol at the cell under the finger. tmux, with its mouse
 *     option off, passes a pane program's tracking out and its reports in;
 *   - in the normal screen, the same WheelEvent: xterm's own scrollback;
 *   - otherwise, in the alternate screen with no tracking: that is tmux's,
 *     and a wheel there would be cursor keys (shell history), so the step
 *     goes to the engine as a scroll (tag 5), and tmux scrolls the pane's own
 *     history in copy mode (or sends a full-screen program cursor keys).
 *     One scroll is in flight at a time: the first step goes at once, and
 *     the steps made meanwhile go, summed, when the engine's output (tmux's
 *     redraw) arrives, or SCROLL_WAIT ms after if none does (the top of the
 *     history redraws nothing), and never more than one an animation frame.
 *     So a drag costs one round trip per redraw, not one per row or per
 *     fixed tick. Until the SYN reply a step is dropped. Typed input first returns tmux to
 *     the live screen (a scroll of 0), as xterm's scrollOnUserInput would.
 *     Whether the engine takes tag 5 (touchScroll): yes if its SYN reply
 *     says so ({"scroll":true}, engines after v0.1.4); else as init's
 *     scroll says, the dashboard's reading of the engine's version (v0.1.4
 *     takes tag 5 without saying so); yes when the version cannot tell. On
 *     an engine known to be older (v0.1.3 drops the tag) such a drag sends
 *     nothing and the frame says what it needs (a note over the terminal).
 * A mouse wheel on the desktop is untouched: xterm's, as before.
 *
 * The terminal stream (ADR-0004 §6.3, §4.1.3), on SWSP:
 *   SYN  {type:"terminal", resource:<own trm_ id>, mode:"control", cols, rows}
 *        reply: {"scroll":true} where the engine takes tag 5, else empty
 *   DAT  out: [0 stdin | 4 resize (cols u16 LE, rows u16 LE)
 *              | 5 scroll (lines i16 LE: > 0 back into history, 0 live)][bytes]
 *        in:  [1 stdout | 2 stderr][bytes]
 *   FIN  the attachment ended
 */

import { ResourceFrame } from './lem-frame.js';
import { BUILD, CP_ORIGIN, ORIGIN_PORT, ORIGIN_SUFFIX } from './lem-config.js';
import { FLAG_DAT, FLAG_FIN, FLAG_SYN } from './connection.js';

const TAG_STDIN = 0;
const TAG_STDOUT = 1;
const TAG_STDERR = 2;
const TAG_RESIZE = 4;
const TAG_SCROLL = 5;

/** What the link handler opens: http and https only. */
export function safeLink(uri) {
    try {
        const u = new URL(uri);
        return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
    } catch (e) {
        return null;
    }
}

/** Pasted text without ESC (or the 8-bit CSI), so it cannot end a bracket. */
export function cleanPaste(text) {
    return String(text).replace(/[\x1b\x9b]/g, '');
}

/**
 * A program's copy as text to paste: line ends as LF (CR LF and a lone CR
 * too), and no control a paste could act on or hide behind: C0 but TAB and
 * LF, DEL, C1 (the 8-bit CSI among them), and the bidi embeddings,
 * overrides and isolates (U+202A-202E, U+2066-2069), which can make a line
 * read differently from what it runs.
 */
export function cleanCopy(text) {
    return String(text)
        .replace(/\r\n?/g, '\n')
        .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

/**
 * Program copy (OSC 52; header comment). window: how long after the user's
 * own input (a key, a press, a release, a touch's end) in this frame a
 * program's write is honoured: a herdr drag's release, the report's round
 * trip to the engine (relayed: a few hundred ms) and the program's answer
 * fit well inside it. Anything printed in the terminal meanwhile can write
 * too (a tail -f, a remote host): the window bounds when, not who.
 * maxBytes: the most decoded text taken; every: at most one write this
 * often (the last wins); askEvery: how often the frame asks the dashboard
 * to ask the user; offerFor: how long a Copy offer, or a write held while
 * the dashboard asks, stays.
 */
export const PROGRAM_COPY = Object.freeze({ window: 3000, maxBytes: 100 * 1024, every: 250, askEvery: 1000, offerFor: 15000 });

/**
 * One OSC 52 payload ("Pc;Pd", what follows "52;"), parsed as a write:
 *   { kind: 'text', text }  a write to the clipboard ('c'), or to the
 *                           default selection ('', 's', '0'), as programs
 *                           send them, cleaned (cleanCopy: a paste
 *                           anywhere stays inert)
 *   { kind: 'query' }       Pd is '?': a read, which is never answered
 *   { kind: 'big' }         over PROGRAM_COPY.maxBytes decoded
 *   { kind: 'invalid' }     anything else: other targets only (primary,
 *                           cut buffers), Pd that is not strict base64 or
 *                           not UTF-8, or empty (xterm's "clear")
 */
export function programCopy(data, maxBytes = PROGRAM_COPY.maxBytes) {
    const s = String(data);
    const semi = s.indexOf(';');
    if (semi < 0) return { kind: 'invalid' };
    const targets = s.slice(0, semi);
    const pd = s.slice(semi + 1);
    if (!/^[cpqs0-7]*$/.test(targets) || !(targets === '' || /[cs0]/.test(targets))) return { kind: 'invalid' };
    if (pd === '?') return { kind: 'query' };
    if (pd === '' || pd.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(pd)) return { kind: 'invalid' };
    if ((pd.length / 4) * 3 - (pd.endsWith('==') ? 2 : pd.endsWith('=') ? 1 : 0) > maxBytes) return { kind: 'big' };
    let text;
    try {
        const bin = atob(pd);
        text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    } catch (e) {
        return { kind: 'invalid' };
    }
    text = cleanCopy(text);
    return text === '' ? { kind: 'invalid' } : { kind: 'text', text };
}

/**
 * What a key event is to the clipboard: 'paste' (left to the browser, which
 * fires the paste event), 'copy' (copySelection), or null (xterm's). On a
 * Mac, Cmd+C with a selection copies (Cmd+V is the browser's; Ctrl+C and
 * Ctrl+V stay ^C and ^V). Elsewhere Ctrl+V pastes, Ctrl+Shift+C copies
 * whether or not anything is selected (it is never ^C), and Ctrl+C and
 * Ctrl+Insert copy while text is selected. keyCode, as xterm and the
 * browser's own shortcuts use it, so the layout's V is the V.
 */
export function clipboardKey(e, { mac, selection }) {
    if (e.altKey) return null;
    if (mac) return e.metaKey && !e.ctrlKey && !e.shiftKey && e.keyCode === 67 && selection ? 'copy' : null;
    if (!e.ctrlKey || e.metaKey) return null;
    if (e.shiftKey) return e.keyCode === 67 ? 'copy' : null;
    if (e.keyCode === 86) return 'paste';
    return (e.keyCode === 67 || e.keyCode === 45) && selection ? 'copy' : null;
}

/**
 * Whether a drag at a tmux prompt goes to the engine as tag 5: yes when the
 * engine says so in its SYN reply (advertised; from the release after
 * v0.1.4); else by the engine's version, as the dashboard read it (init's
 * scroll: true from v0.1.4, which takes tag 5 without saying so, false
 * before); and yes when the version cannot tell (undefined), since a wrong
 * yes is a drag that does nothing and a wrong no would tell the owner to
 * reinstall. Only false shows the note instead.
 */
export function touchScroll(advertised, byVersion) {
    return advertised || byVersion !== false;
}

/** A terminal's SYN reply: whether its engine takes tag 5 ({"scroll":true}). */
export function synScroll(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.scroll === true;
    } catch (e) {
        return false;
    }
}

/**
 * The word at col, as [first, last] cells: a run of cells that are not
 * blank. cell(x) is [chars, width] (xterm's: a wide character's second cell
 * is ['', 0], and belongs to it). A blank cell is a word of its own.
 */
export function wordAt(cell, cols, col) {
    const solid = (x) => {
        const [c, w] = cell(x);
        return w === 0 || c.trim() !== '';
    };
    if (!solid(col)) return [col, col];
    let a = col;
    let b = col;
    while (a > 0 && solid(a - 1)) a--;
    while (b < cols - 1 && solid(b + 1)) b++;
    return [a, b];
}

/** Whether cell p ([col, row]) comes before cell q. */
export function before(p, q) {
    return p[1] < q[1] || (p[1] === q[1] && p[0] < q[0]);
}

/**
 * xterm's select(col, row, length) for the cells from a to b inclusive
 * ([col, row] each, in either order), cols columns a row.
 */
export function selectRange(a, b, cols) {
    const [s, e] = before(b, a) ? [b, a] : [a, b];
    return { col: s[0], row: s[1], length: (e[1] - s[1]) * cols + e[0] - s[0] + 1 };
}

/**
 * What a key sends that xterm 5.5.0 would not, or null for xterm's own.
 * Shift+Enter is ESC CR, what Alt+Enter already sends: xterm sends a bare CR
 * for Enter, Shift+Enter and Ctrl+Enter alike (evaluateKeyboardEvent, case
 * 13: altKey ? ESC CR : CR), so no program could tell them apart. Not during
 * an IME composition, whose Enter commits the text.
 */
export function keyBytes(e) {
    if (e.isComposing || e.keyCode !== 13) return null;
    if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) return '\x1b\r';
    return null;
}

/**
 * Whether a right-click's contextmenu event is the program's (cancelled, so
 * the browser shows no menu): only while it tracks the mouse, and never with
 * Shift. mode is xterm's term.modes.mouseTrackingMode.
 */
export function menuToApp(mode, e) {
    return mode !== 'none' && !e.shiftKey;
}

/** Font sizes, in CSS pixels (the header comment says why these). */
export const FONT = Object.freeze({ desktop: 14, autoMin: 7, min: 6, max: 28, cols: 80 });

/** A font size on the half-pixel grid within FONT.min..FONT.max, or null. */
export function clampFont(size) {
    if (typeof size !== 'number' || !Number.isFinite(size)) return null;
    return Math.min(FONT.max, Math.max(FONT.min, Math.round(size * 2) / 2));
}

/** A stored font size (localStorage's string, or null): only one clampFont keeps as it is. */
export function storedFont(raw) {
    if (typeof raw !== 'string' || !/^\d{1,2}(\.5)?$/.test(raw)) return null;
    const n = Number(raw);
    return clampFont(n) === n ? n : null;
}

/**
 * The touch screen's default: the largest half pixel from FONT.autoMin to
 * FONT.desktop at which colsAt(size) (the columns the frame fits, which do
 * not grow with the size) reaches FONT.cols; FONT.autoMin if none does.
 */
export function autoFont(colsAt) {
    let lo = 0;                                      // half-pixel steps above autoMin
    let hi = (FONT.desktop - FONT.autoMin) * 2;
    if (colsAt(FONT.autoMin) < FONT.cols) return FONT.autoMin;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (colsAt(FONT.autoMin + mid / 2) >= FONT.cols) lo = mid;
        else hi = mid - 1;
    }
    return FONT.autoMin + lo / 2;
}

/** The size a pinch gives: the size it started at, scaled by the fingers' spread. */
export function pinchFont(start, d0, d) {
    if (!(d0 > 0) || !(d > 0)) return clampFont(start);
    return clampFont(start * d / d0);
}

/**
 * A one-finger gesture's axis once it has moved slop pixels: 'y' (a scroll),
 * 'x' (nothing), or null (not yet: still a tap or a long press).
 */
export function gestureAxis(dx, dy, slop = 10) {
    if (Math.hypot(dx, dy) < slop) return null;
    return Math.abs(dy) >= Math.abs(dx) ? 'y' : 'x';
}

/**
 * Finger travel to wheel steps, one per row: carry (the travel not yet a
 * whole row) plus dy, both in pixels with down positive. steps > 0 is the
 * finger moving down, which brings older lines into view (a wheel up).
 */
export function dragSteps(carry, dy, row) {
    const total = carry + dy;
    if (!(row > 0)) return { steps: 0, carry: 0 };
    const steps = Math.trunc(total / row);
    return { steps, carry: total - steps * row };
}

/** Momentum after a flick: velocity in px/ms decays by FRICTION per ms. */
export const MOMENTUM = Object.freeze({ friction: 0.995, min: 0.05, start: 0.3, window: 100 });

/** A still finger this long, in ms, starts a selection (iOS's and Android's long press is about 500). */
export const LONG_PRESS = 450;

/** How long, in ms, a scroll the engine has not answered holds the next one. */
export const SCROLL_WAIT = 150;

/** One frame of momentum: the travel over dt ms and the velocity after it. */
export function momentum(v, dt) {
    const k = Math.pow(MOMENTUM.friction, dt);
    // The integral of v·k^t over dt: travel matches the decay exactly.
    const dy = v * (k - 1) / Math.log(MOMENTUM.friction);
    return { dy, v: v * k };
}

/**
 * The release velocity, px/ms, from [time, y] samples: over the last
 * MOMENTUM.window ms, 0 if the finger stopped before lifting.
 */
export function releaseVelocity(samples, now) {
    const recent = samples.filter(([t]) => now - t <= MOMENTUM.window);
    if (recent.length < 2) return 0;
    const [t0, y0] = recent[0];
    const [t1, y1] = recent[recent.length - 1];
    return t1 > t0 ? (y1 - y0) / (t1 - t0) : 0;
}

/**
 * Where a drag step goes: 'wheel' (xterm's: the program's mouse report, or
 * xterm's own scrollback) or 'tmux' (the engine scrolls the pane's history:
 * tmux's alternate screen, nothing tracking the mouse).
 */
export function dragRoute(mouseTrackingMode, bufferType) {
    return mouseTrackingMode === 'none' && bufferType === 'alternate' ? 'tmux' : 'wheel';
}

/** A scroll DAT payload: lines i16 LE, clamped. */
export function scrollPayload(lines) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setInt16(0, Math.max(-32768, Math.min(32767, Math.trunc(lines))), true);
    return b;
}

function main() {
    if (location.pathname !== '/__bb/term') return;
    /* global Terminal, FitAddon */
    // Font size (header comment): a pinch's, kept in this origin, else the
    // default for the pointer (refit).
    const FONT_KEY = 'lem.term.font.v1';
    let chosen = null;
    try {
        chosen = storedFont(localStorage.getItem(FONT_KEY));
    } catch (e) {
        // Storage refused: the default size.
    }
    const coarse = () => matchMedia('(pointer: coarse)').matches;
    const term = new Terminal({
        cursorBlink: true,
        fontFamily: 'Menlo, Monaco, "DejaVu Sans Mono", monospace',
        fontSize: chosen ?? FONT.desktop,
        scrollback: 5000,
        convertEol: false,
        // Option-drag selects over a program that tracks the mouse, as
        // Shift-drag does off a Mac (header comment).
        macOptionClickForcesSelection: true,
        windowOptions: {
            restoreWin: false, minimizeWin: false, setWinPosition: false, setWinSizePixels: false,
            raiseWin: false, lowerWin: false, refreshWin: false, setWinSizeChars: false,
            maximizeWin: false, fullscreenWin: false, getWinState: false, getWinPosition: false,
            getWinSizePixels: false, getScreenSizePixels: false, getCellSizePixels: false,
            getWinSizeChars: false, getScreenSizeChars: false, getIconTitle: false,
            getWinTitle: false, pushTitle: false, popTitle: false, setWinLines: false,
        },
        linkHandler: {
            activate(event, uri) {
                const href = safeLink(uri);
                if (href !== null) window.open(href, '_blank', 'noopener,noreferrer');
            },
        },
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    const el = document.getElementById('terminal');
    term.open(el);
    // On a touch screen with no pinched size, the default follows the
    // width (rotation), not the height (a keyboard opening).
    let autoWidth = -1;
    const refit = () => {
        if (el.clientWidth <= 0 || el.clientHeight <= 0) return;
        if (chosen === null && coarse()) {
            if (el.clientWidth !== autoWidth) {
                autoWidth = el.clientWidth;
                // xterm measures the cell as the option changes, so the fit
                // addon proposes the columns for each size tried.
                term.options.fontSize = autoFont((size) => {
                    term.options.fontSize = size;
                    return fit.proposeDimensions()?.cols ?? 0;
                });
            }
        } else if (chosen === null && term.options.fontSize !== FONT.desktop) {
            autoWidth = -1;
            term.options.fontSize = FONT.desktop;
        }
        fit.fit();
    };
    refit();
    term.write('Connecting…\r\n');

    const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
    term.attachCustomKeyEventHandler((e) => {
        const bytes = keyBytes(e);
        if (bytes !== null) {
            // Sent once, on keydown, as typed input (onData below); the
            // cancelled keydown fires no keypress and puts no newline in
            // xterm's textarea.
            if (e.type === 'keydown') {
                e.preventDefault();
                term.input(bytes);
            }
            return false;
        }
        const k = clipboardKey(e, { mac, selection: term.hasSelection() });
        if (k === 'copy') {
            if (e.type === 'keydown') {
                e.preventDefault();
                copySelection();
                // Ctrl+C: the next one interrupts.
                if (!mac && e.keyCode === 67 && !e.shiftKey) term.clearSelection();
            }
            return false;
        }
        // false: xterm neither handles nor cancels the key, so the browser
        // pastes, through the listener below.
        return k === null;
    });

    // Copy: the selection, on a user gesture only (a key above, the bar's
    // Copy, the context menu's Copy). copying is the text a copy this file
    // started writes, and copied whether the copy event came.
    let copying = null;
    let copied = false;
    document.addEventListener('copy', (e) => {
        const text = copying ?? (term.hasSelection() ? term.getSelection() : null);
        if (text === null || !e.clipboardData) return;
        e.clipboardData.setData('text/plain', text);
        e.preventDefault();
        e.stopImmediatePropagation();   // xterm's own would write it again
        copied = copying !== null;
    }, true);
    const copySelection = () => copyText(term.getSelection());
    // Text to the clipboard, in a user gesture's own handler.
    function copyText(text) {
        if (text === '') return false;
        copying = text;
        copied = false;
        try {
            document.execCommand('copy');
        } catch (e) {
            // Refused: the fallback below.
        }
        copying = null;
        if (!copied) navigator.clipboard?.writeText(text).catch(() => {});
        return true;
    }

    // Paste: taken before xterm sees it, ESC removed, then pasted by xterm,
    // which adds the bracket when the shell asked for bracketed paste.
    el.addEventListener('paste', (e) => {
        const text = e.clipboardData?.getData('text/plain');
        if (typeof text !== 'string') return;
        e.preventDefault();
        e.stopImmediatePropagation();
        term.paste(cleanPaste(text));
    }, true);

    // Right-click: the program's while it tracks the mouse (xterm has sent it
    // the press already); otherwise, and with Shift, the browser's.
    el.addEventListener('contextmenu', (e) => {
        // A long press on a blank cell is the browser's paste (offerPaste).
        if (gesture?.kind === 'paste') return;
        if (menuToApp(term.modes.mouseTrackingMode, e)) e.preventDefault();
    });

    let stream = null;   // { id, swsp }
    const send = (tag, bytes) => {
        if (stream === null) return;
        const buf = new Uint8Array(1 + bytes.length);
        buf[0] = tag;
        buf.set(bytes, 1);
        stream.swsp.queueOnStream(stream, stream.id, [[FLAG_DAT, buf]]);
    };
    term.onData((data) => {
        live();
        send(TAG_STDIN, new TextEncoder().encode(data));
    });
    term.onBinary((data) => {
        live();
        send(TAG_STDIN, Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff));
    });
    term.onResize(({ cols, rows }) => {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint16(0, cols, true);
        new DataView(b.buffer).setUint16(2, rows, true);
        send(TAG_RESIZE, b);
    });

    // A line over the terminal for a few seconds (what a drag needs, that a
    // copy happened).
    const note = document.createElement('div');
    note.className = 'lem-note';
    note.setAttribute('role', 'status');   // read out, politely
    note.hidden = true;
    document.body.append(note);
    let noteTimer = 0;
    const say = (text) => {
        note.textContent = text;
        note.hidden = false;
        clearTimeout(noteTimer);
        noteTimer = setTimeout(() => { note.hidden = true; }, 4000);
    };

    // Program copy (header comment). lastInput: when the user last pressed a
    // key, pressed or released a button, or lifted a finger here (trusted
    // events only). copyAllowed: the dashboard's word for this machine (init,
    // then copy messages); copyPending: a write held while the dashboard asks.
    let lastInput = -Infinity;
    const inputAt = (e) => {
        if (e.isTrusted) lastInput = performance.now();
    };
    for (const type of ['keydown', 'pointerdown', 'pointerup', 'touchend']) {
        window.addEventListener(type, inputAt, { capture: true, passive: true });
    }
    let copyAllowed = false;
    // { text, at, stale }: stale once a later write came while asking, so
    // Allow never writes a text other than the one that asked.
    let copyPending = null;
    let lastAsk = -Infinity;
    const COPIED = 'Copied by a program in this terminal';
    // Every write says so; while the line already says it, a write only
    // keeps it up, so a noisy program cannot make it flicker or be read out
    // again and again.
    const copiedNote = () => {
        if (!note.hidden && note.textContent === COPIED) {
            clearTimeout(noteTimer);
            noteTimer = setTimeout(() => { note.hidden = true; }, 4000);
        } else {
            say(COPIED);
        }
    };
    // Where the browser refuses a write outside a user gesture (Safari;
    // Firefox once its activation has lapsed): the text is offered, and the
    // tap on Copy writes it.
    const offer = document.createElement('div');
    offer.className = 'lem-copy-offer';
    offer.setAttribute('role', 'status');
    offer.hidden = true;
    const offerLine = document.createElement('span');
    offerLine.textContent = 'A program in this terminal copied text.';
    const offerButton = document.createElement('button');
    offerButton.type = 'button';
    offerButton.textContent = 'Copy';
    offer.append(offerLine, offerButton);
    document.body.append(offer);
    let offered = null;
    let offerTimer = 0;
    const hideOffer = () => {
        offered = null;
        offer.hidden = true;
        clearTimeout(offerTimer);
    };
    const offerCopy = (text) => {
        offered = text;
        offer.hidden = false;
        clearTimeout(offerTimer);
        offerTimer = setTimeout(hideOffer, PROGRAM_COPY.offerFor);
    };
    offerButton.addEventListener('mousedown', (e) => e.preventDefault());
    offerButton.addEventListener('click', () => {
        const text = offered;
        hideOffer();
        if (text !== null && copyText(text)) say(COPIED);
        if (!coarse()) term.focus();
    });
    const writeNow = (text) => {
        const done = navigator.clipboard?.writeText(text);
        if (done === undefined) {
            offerCopy(text);
            return;
        }
        done.then(() => {
            hideOffer();
            copiedNote();
        }, () => offerCopy(text));
    };
    // At most one write every PROGRAM_COPY.every ms; the last one waiting wins.
    let lastWrite = -Infinity;
    let writeTimer = 0;
    let writeNext = null;
    const programWrite = (text) => {
        copyPending = null;
        writeNext = text;
        if (writeTimer !== 0) return;
        const wait = lastWrite + PROGRAM_COPY.every - performance.now();
        // Checked again as a held write goes: the machine still allowed,
        // this frame still focused and shown.
        const go = () => {
            writeTimer = 0;
            const t = writeNext;
            writeNext = null;
            lastWrite = performance.now();
            if (t === null || !copyAllowed || !document.hasFocus() || document.visibilityState !== 'visible') return;
            writeNow(t);
        };
        if (wait <= 0) go();
        else writeTimer = setTimeout(go, wait);
    };
    // OSC 52 from the program: written only with the machine allowed, this
    // frame focused and shown, and the user's own input here moments ago;
    // otherwise dropped without a word. A read ('?') is never answered:
    // nothing here reads the clipboard (the frame's allow is clipboard-write
    // alone). Always handled (true), so xterm does nothing more with it.
    term.parser.registerOscHandler(52, (data) => {
        const r = programCopy(data);
        if (r.kind === 'query' || r.kind === 'invalid') return true;
        const now = performance.now();
        if (!document.hasFocus() || document.visibilityState !== 'visible' || now - lastInput > PROGRAM_COPY.window) return true;
        if (r.kind === 'big') {
            say('A program tried to copy more than 100 KB: nothing was copied.');
            return true;
        }
        if (!copyAllowed) {
            // The question is the dashboard's, in its own chrome: this frame
            // can ask for it, never answer it.
            if (copyPending === null || now - copyPending.at > PROGRAM_COPY.offerFor) copyPending = { text: r.text, at: now, stale: false };
            else copyPending.stale = true;
            if (now - lastAsk >= PROGRAM_COPY.askEvery) {
                lastAsk = now;
                frame.post({ v: 1, t: 'copy_ask' });
            }
            return true;
        }
        programWrite(r.text);
        return true;
    });

    // Touch scroll's steps (header comment). To tmux: summed, one scroll in
    // flight (scrollWait, its timer, until the engine's output answers it);
    // scrolledBack is how far back this frame has taken it; frameGate, at
    // most one scroll an animation frame, however fast the engine answers
    // (each is a tmux call there). canScroll: whether the engine takes tag 5
    // (touchScroll: its SYN reply, else init's scroll, the dashboard's
    // reading of its version: byVersion); null until the SYN reply, while a
    // step is dropped without a word.
    let byVersion;
    let canScroll = null;
    let tmuxLines = 0;
    let scrollWait = 0;
    let frameGate = 0;
    let scrolledBack = 0;
    const flushTmux = () => {
        if (scrollWait !== 0 || frameGate !== 0 || tmuxLines === 0) return;
        const n = tmuxLines;
        tmuxLines = 0;
        scrolledBack = Math.max(0, scrolledBack + n);
        send(TAG_SCROLL, scrollPayload(n));
        scrollWait = setTimeout(scrollAnswered, SCROLL_WAIT);
        frameGate = requestAnimationFrame(() => {
            frameGate = 0;
            flushTmux();
        });
    };
    function scrollAnswered() {
        clearTimeout(scrollWait);
        scrollWait = 0;
        flushTmux();
    }
    const step = (steps, x, y) => {
        if (steps === 0) return;
        if (dragRoute(term.modes.mouseTrackingMode, term.buffer.active.type) === 'tmux') {
            if (canScroll === null) return;
            if (!canScroll) {
                if (stream !== null && note.hidden) say('Scrolling back here needs Lem Engine v0.1.4 or newer: run the Lem installer again on this machine, then reopen this terminal.');
                return;
            }
            tmuxLines += steps;
            flushTmux();
            return;
        }
        // xterm's wheel handling, at the finger: a report in the program's
        // encoding at that cell, or xterm's own scrollback. One line each,
        // so one report per row.
        for (let i = 0; i < Math.abs(steps); i++) {
            term.element.dispatchEvent(new WheelEvent('wheel', {
                deltaY: steps > 0 ? -1 : 1, deltaMode: WheelEvent.DOM_DELTA_LINE,
                clientX: x, clientY: y, bubbles: true, cancelable: true,
            }));
        }
    };
    let glide = 0;       // momentum's animation frame
    const stopGlide = () => {
        cancelAnimationFrame(glide);
        glide = 0;
    };
    // Typed input while tmux shows its history: the live screen first.
    // (A wheel report from a step above is input too, but then nothing was
    // sent to tmux, and the glide goes on.)
    function live() {
        if (scrolledBack === 0 && tmuxLines === 0) return;
        clearTimeout(scrollWait);
        scrollWait = 0;
        tmuxLines = 0;
        scrolledBack = 0;
        stopGlide();
        send(TAG_SCROLL, scrollPayload(0));
    }
    let carry = 0;       // travel not yet a whole row
    const rowHeight = () => {
        const screen = term.element?.querySelector('.xterm-screen');
        return screen && term.rows > 0 ? screen.clientHeight / term.rows : 0;
    };
    const travel = (dy, x, y) => {
        const r = dragSteps(carry, dy, rowHeight());
        carry = r.carry;
        step(r.steps, x, y);
    };
    const startGlide = (v, x, y) => {
        let last = performance.now();
        const frame = (now) => {
            const r = momentum(v, Math.max(0, now - last));
            last = now;
            v = r.v;
            travel(r.dy, x, y);
            glide = Math.abs(v) >= MOMENTUM.min ? requestAnimationFrame(frame) : 0;
        };
        glide = requestAnimationFrame(frame);
    };

    // Touch selection (header comment). sel is its ends, [col, row] in the
    // buffer, in order, while one made by touch is shown; null otherwise.
    let sel = null;
    // What the selection read when made (selText): Copy copies nothing if
    // the program has since drawn other text into those cells. barOn: the
    // bar is wanted (it hides while both ends are off the screen).
    let selText = '';
    let barOn = false;
    const screenBox = () => term.element.querySelector('.xterm-screen').getBoundingClientRect();
    const cellAt = (x, y) => {
        const r = screenBox();
        const col = Math.min(term.cols - 1, Math.max(0, Math.floor((x - r.left) * term.cols / r.width)));
        const row = Math.min(term.rows - 1, Math.max(0, Math.floor((y - r.top) * term.rows / r.height)));
        return [col, row + term.buffer.active.viewportY];
    };
    const wordCells = (p) => {
        const line = term.buffer.active.getLine(p[1]);
        if (line === undefined) return [p, p];
        const [a, b] = wordAt((x) => {
            const c = line.getCell(x);
            return c === undefined ? [' ', 1] : [c.getChars(), c.getWidth()];
        }, term.cols, p[0]);
        return [[a, p[1]], [b, p[1]]];
    };
    const bar = document.createElement('div');
    bar.className = 'lem-selbar';
    bar.hidden = true;
    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.textContent = 'Copy';
    bar.append(copyButton);
    const handles = [0, 1].map(() => {
        const h = document.createElement('div');
        h.className = 'lem-handle';
        h.hidden = true;
        return h;
    });
    document.body.append(bar, ...handles);
    const select = (a, b) => {
        sel = before(b, a) ? [b, a] : [a, b];
        const r = selectRange(sel[0], sel[1], term.cols);
        term.select(r.col, r.row, r.length);
        selText = term.getSelection();
    };
    const hideSel = () => {
        sel = null;
        barOn = false;
        bar.hidden = true;
        for (const h of handles) h.hidden = true;
    };
    // The handles under the selection's ends, and the bar (withBar) above it,
    // or below it where there is no room above.
    const showSel = (withBar = true) => {
        if (sel === null || !term.hasSelection()) {
            hideSel();
            return;
        }
        const r = screenBox();
        const cw = r.width / term.cols;
        const ch = r.height / term.rows;
        const top = term.buffer.active.viewportY;
        const [s, e] = sel;
        const place = (h, x, row) => {
            h.hidden = row < top || row >= top + term.rows;
            h.style.left = `${x}px`;
            h.style.top = `${r.top + (row - top + 1) * ch}px`;
        };
        place(handles[0], r.left + s[0] * cw, s[1]);
        place(handles[1], r.left + (e[0] + 1) * cw, e[1]);
        barOn = withBar;
        bar.hidden = !withBar || (handles[0].hidden && handles[1].hidden);
        if (bar.hidden) return;
        const bw = bar.offsetWidth;
        const bh = bar.offsetHeight;
        const above = r.top + (s[1] - top) * ch - bh - 8;
        const below = r.top + (e[1] - top + 1) * ch + 32;   // under the handles
        const mid = r.left + (s[1] === e[1] ? (s[0] + e[0] + 1) / 2 : term.cols / 2) * cw;
        bar.style.left = `${Math.max(4, Math.min(innerWidth - bw - 4, mid - bw / 2))}px`;
        bar.style.top = `${Math.max(4, above >= 4 ? above : Math.min(below, innerHeight - bh - 4))}px`;
    };
    term.onSelectionChange(() => {
        if (sel !== null && !term.hasSelection()) hideSel();
    });
    term.onScroll(() => {
        if (sel !== null) showSel(barOn);
    });
    term.onResize(() => {
        if (sel === null) return;
        term.clearSelection();
        hideSel();
    });
    // The bar takes no focus (the keyboard stays as it was); Copy is a tap.
    bar.addEventListener('mousedown', (e) => e.preventDefault());
    copyButton.addEventListener('click', () => {
        if (term.getSelection() !== selText) say('The text there changed: select it again');
        else if (copySelection()) say('Copied');
        term.clearSelection();
        hideSel();
    });
    // A handle moves its end; the other end stays where it was.
    handles.forEach((h, i) => {
        let fixed = null;
        h.addEventListener('touchstart', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (sel === null) return;
            fixed = sel[1 - i];
            barOn = false;
            bar.hidden = true;
        }, { passive: false });
        h.addEventListener('touchmove', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (sel === null || fixed === null) return;
            // The handle hangs under its cell, so the finger is a row low.
            const t = e.touches[0];
            select(fixed, cellAt(t.clientX, t.clientY - rowHeight()));
            showSel(false);
        }, { passive: false });
        const end = (e) => {
            e.preventDefault();
            fixed = null;
            showSel();
        };
        h.addEventListener('touchend', end);
        h.addEventListener('touchcancel', end);
    });
    // A long press: the word under the finger, extended as it moves on; on
    // a blank cell, the browser's own paste (offerPaste).
    const startSelect = (g) => {
        clearTimeout(g.timer);
        stopGlide();
        const p = cellAt(g.x0, g.y0);
        const c = term.buffer.active.getLine(p[1])?.getCell(p[0]);
        if (c === undefined || (c.getWidth() !== 0 && c.getChars().trim() === '')) {
            offerPaste(g);
            return;
        }
        g.kind = 'select';
        g.word = wordCells(p);
        select(g.word[0], g.word[1]);
        showSel(false);
    };
    // Paste on a phone is the browser's: its menu (Android) or callout (iOS)
    // over an editable element, then a paste event (the listener above). So
    // xterm's input textarea goes under the finger and takes the focus, as
    // xterm itself does for a right-click, and the long press is left to the
    // browser (kind paste: nothing cancelled). Never clipboard-read.
    const offerPaste = (g) => {
        g.kind = 'paste';
        if (sel !== null) {
            term.clearSelection();
            hideSel();
        }
        const ta = term.textarea;
        if (!ta) return;
        const r = term.element.getBoundingClientRect();
        Object.assign(ta.style, {
            left: `${g.x0 - r.left - 10}px`, top: `${g.y0 - r.top - 10}px`,
            width: '20px', height: '20px', zIndex: '1000',
        });
        ta.focus();
    };

    // The gesture: null, or pending (under the slop: a tap, or a long press
    // until LONG_PRESS), select (a long press), drag, ignore (sideways),
    // pinch, or done (a pinch's last finger still down).
    let gesture = null;
    const spread = (ts) => Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);
    const endPinch = () => {
        const size = term.options.fontSize;
        if (size !== gesture.s0) {
            chosen = size;
            try {
                localStorage.setItem(FONT_KEY, String(size));
            } catch (e) {
                // Storage refused: the size lasts this page.
            }
        }
        refit();
    };
    // Times are performance.now(), not the events' timeStamp, whose base
    // has differed between engines.
    // Capture, on the container: ahead of xterm's own touch handling (which
    // scrolls only its scrollback, and nothing while the mouse is tracked).
    // A touch's later events go to the node it started on even once xterm has
    // redrawn that node away (a row's text is replaced on every redraw: a
    // scroll, a selection, the cursor), and from outside the document they
    // reach no ancestor: so that node gets the listeners too, and each event
    // is handled once (seen).
    const seen = new WeakSet();
    const once = (fn) => (e) => {
        if (seen.has(e)) return;
        seen.add(e);
        fn(e);
    };
    el.addEventListener('touchstart', (e) => {
        const n = e.target;
        if (n !== el && n instanceof Node) {
            // The same listener twice on one node is one listener.
            n.addEventListener('touchmove', touchMove, { passive: false });
            n.addEventListener('touchend', touchEnd);
            n.addEventListener('touchcancel', touchEnd);
        }
        stopGlide();
        if (e.touches.length >= 2) {
            if (gesture?.kind !== 'pinch') {
                clearTimeout(gesture?.timer);
                gesture = { kind: 'pinch', d0: spread(e.touches), s0: term.options.fontSize };
            }
            e.preventDefault();   // the page's zoom, and mouse events
            return;
        }
        if (gesture !== null) return;
        const t = e.touches[0];
        carry = 0;
        const g = {
            kind: 'pending', x0: t.clientX, y0: t.clientY, y: t.clientY, samples: [[performance.now(), t.clientY]],
            hadSel: sel !== null, timer: 0,
        };
        g.timer = setTimeout(() => {
            if (gesture === g && g.kind === 'pending') startSelect(g);
        }, LONG_PRESS);
        gesture = g;
    }, { capture: true, passive: false });
    const touchMove = once((e) => {
        e.stopPropagation();
        if (gesture === null) return;
        if (gesture.kind === 'pinch') {
            e.preventDefault();
            if (e.touches.length < 2) return;
            const size = pinchFont(gesture.s0, gesture.d0, spread(e.touches));
            if (size !== null && size !== term.options.fontSize) term.options.fontSize = size;
            return;
        }
        const t = e.touches[0];
        if (gesture.kind === 'select') {
            e.preventDefault();
            const p = cellAt(t.clientX, t.clientY);
            const [a, b] = gesture.word;
            select(before(p, a) ? p : a, before(b, p) ? p : b);
            showSel(false);
            return;
        }
        if (gesture.kind === 'pending') {
            const axis = gestureAxis(t.clientX - gesture.x0, t.clientY - gesture.y0);
            if (axis === null) return;
            clearTimeout(gesture.timer);
            gesture.kind = axis === 'y' ? 'drag' : 'ignore';
            // A scroll moves the text under a selection, which would then
            // name other text: it goes.
            if (gesture.kind === 'drag' && sel !== null) {
                term.clearSelection();
                hideSel();
            }
        }
        if (gesture.kind !== 'drag') return;
        e.preventDefault();
        const dy = t.clientY - gesture.y;
        gesture.y = t.clientY;
        gesture.samples.push([performance.now(), t.clientY]);
        if (gesture.samples.length > 32) gesture.samples.shift();
        travel(dy, t.clientX, t.clientY);
    });
    const touchEnd = once((e) => {
        if (gesture === null) return;
        if (gesture.kind === 'pinch') {
            if (e.touches.length >= 2) return;
            endPinch();
            gesture = e.touches.length > 0 ? { kind: 'done' } : null;
            return;
        }
        if (e.touches.length > 0) return;
        clearTimeout(gesture.timer);
        // A selection made, or one dismissed by a tap: no click follows (no
        // keyboard, nothing to xterm).
        if (gesture.kind === 'select' || (gesture.kind === 'pending' && gesture.hadSel && e.type === 'touchend')) {
            if (e.cancelable) e.preventDefault();
            if (gesture.kind === 'select') {
                showSel();
            } else {
                term.clearSelection();
                hideSel();
            }
            gesture = null;
            return;
        }
        if (gesture.kind === 'drag' && e.type === 'touchend') {
            const t = e.changedTouches[0];
            const v = releaseVelocity(gesture.samples, performance.now());
            if (Math.abs(v) >= MOMENTUM.start) startGlide(v, t.clientX, t.clientY);
        }
        gesture = null;
    });
    el.addEventListener('touchmove', touchMove, { capture: true, passive: false });
    el.addEventListener('touchend', touchEnd, { capture: true });
    el.addEventListener('touchcancel', touchEnd, { capture: true });
    // A long press's own contextmenu (Android's): on text, the selection,
    // not the browser's menu, nor xterm's right-click handling; on a blank
    // cell, the browser's menu (its Paste).
    el.addEventListener('contextmenu', (e) => {
        if (gesture === null || (gesture.kind !== 'pending' && gesture.kind !== 'select')) return;
        if (gesture.kind === 'pending') startSelect(gesture);
        if (gesture.kind !== 'select') return;
        e.preventDefault();
        e.stopPropagation();
    }, { capture: true });
    // Safari's own pinch events: the page's zoom, cancelled.
    for (const type of ['gesturestart', 'gesturechange']) el.addEventListener(type, (e) => e.preventDefault());

    let pending = 0;
    new ResizeObserver(() => {
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(refit);
    }).observe(el);
    document.fonts?.ready.then(() => {
        autoWidth = -1;   // the cell may have changed: measure again
        refit();
    });
    el.addEventListener('click', () => term.focus());
    // The dashboard hands the keys back with iframe.focus() as a pane goes
    // full screen or comes back: they go to the grid, not to the body.
    window.addEventListener('focus', () => term.focus());

    const frame = new ResourceFrame({
        kind: 'terminal',
        win: window,
        rtc: { RTCPeerConnection },
        config: { cpOrigin: CP_ORIGIN, suffix: ORIGIN_SUFFIX, port: ORIGIN_PORT, build: BUILD },
        hooks: {
            // From the dashboard, whose word it is: a wrong one only chooses
            // between sending scrolls the engine may drop and showing a note.
            onInit(init) {
                byVersion = typeof init.scroll === 'boolean' ? init.scroll : undefined;
                copyAllowed = init.copy === true;
            },
            // The dashboard's decision for this machine. After Allow (a click
            // in the dashboard, which then hands this frame the focus) the
            // write that asked goes on, if it is recent and no other write
            // came after it; Not now and Ask drop it.
            onCopy(m) {
                copyAllowed = m.allow === true;
                const p = copyPending;
                copyPending = null;
                if (copyAllowed && p !== null && !p.stale && document.hasFocus() && performance.now() - p.at <= PROGRAM_COPY.offerFor) {
                    programWrite(p.text);
                }
            },
            onSession(session) {
                const swsp = session.swsp;
                const id = swsp.newStreamId();
                stream = { id, swsp };
                canScroll = null;
                clearTimeout(scrollWait);
                scrollWait = 0;
                cancelAnimationFrame(frameGate);
                frameGate = 0;
                tmuxLines = 0;
                scrolledBack = 0;
                swsp.openCredit(id);
                swsp.send(id, FLAG_SYN, JSON.stringify({
                    type: 'terminal', resource: frame.resourceId, mode: 'control', cols: term.cols, rows: term.rows,
                }));
                term.reset();
                term.focus();
            },
            onStreamFrame(f) {
                if (stream === null || f.streamId !== stream.id) return;
                stream.swsp.onArrived(f, true);
                if (f.flags & FLAG_SYN) {
                    canScroll = touchScroll(synScroll(f.payload), byVersion);
                    return;
                }
                const view = new Uint8Array(f.payload);
                if (view.byteLength > 1 && (view[0] === TAG_STDOUT || view[0] === TAG_STDERR)) {
                    term.write(view.subarray(1));
                    if (scrollWait !== 0) scrollAnswered();
                }
                if (f.flags & FLAG_FIN) {
                    stream.swsp.dropCredit(f.streamId);
                    stream = null;
                    term.write('\r\n[session ended]\r\n');
                }
            },
            onStreamReset(id) {
                if (stream !== null && id === stream.id) {
                    stream = null;
                    term.write('\r\n[session ended]\r\n');
                }
            },
            onSessionEnd() {
                if (stream !== null) term.write('\r\n[disconnected]\r\n');
                stream = null;
            },
        },
    });
    frame.start();
}

if (typeof window !== 'undefined') main();
