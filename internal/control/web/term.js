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
 *   - no clipboard addon, so OSC 52 writes nothing;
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
 * were the browser's already. Ctrl+C is ^C, except off a Mac while text is
 * selected: then it copies the selection and clears it, so the next Ctrl+C
 * interrupts (Windows Terminal's rule). Cmd+C copies on a Mac.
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
 * raises the keyboard) and a long press is the browser's. Each step is:
 *   - while the program tracks the mouse, a synthetic WheelEvent at the
 *     finger, so xterm encodes the wheel report (button 64 or 65) in the
 *     program's protocol at the cell under the finger. tmux, with its mouse
 *     option off, passes a pane program's tracking out and its reports in;
 *   - in the normal screen, the same WheelEvent: xterm's own scrollback;
 *   - otherwise, in the alternate screen with no tracking: that is tmux's,
 *     and a wheel there would be cursor keys (shell history), so the step
 *     goes to the engine as a scroll (tag 5), and tmux scrolls the pane's own
 *     history in copy mode (or sends a full-screen program cursor keys).
 *     Steps are sent at most every 50 ms; typed input first returns tmux to
 *     the live screen (a scroll of 0), as xterm's scrollOnUserInput would.
 * A mouse wheel on the desktop is untouched: xterm's, as before.
 *
 * The terminal stream (ADR-0004 §6.3, §4.1.3), on SWSP:
 *   SYN  {type:"terminal", resource:<own trm_ id>, mode:"control", cols, rows}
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
 * What a key event is to the clipboard, off a Mac: 'paste' (Ctrl+V) and
 * 'copy' (Ctrl+C with a selection) are left to the browser, which fires the
 * paste or copy event; anything else (null) is xterm's. keyCode, as xterm and
 * the browser's own shortcuts use it, so the layout's V is the V.
 */
export function clipboardKey(e, { mac, selection }) {
    if (mac || !e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return null;
    if (e.keyCode === 86) return 'paste';
    if (e.keyCode === 67 && selection) return 'copy';
    return null;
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
        if (k === 'copy' && e.type === 'keydown') setTimeout(() => term.clearSelection(), 0);
        // false: xterm neither handles nor cancels the key, so the browser
        // pastes or copies, through the listeners below and xterm's own.
        return k === null;
    });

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

    // Touch scroll's steps (header comment). To tmux: summed, sent at most
    // every 50 ms; scrolledBack is how far back this frame has taken it.
    let tmuxLines = 0;
    let tmuxTimer = 0;
    let scrolledBack = 0;
    const flushTmux = () => {
        tmuxTimer = 0;
        if (tmuxLines === 0) return;
        const n = tmuxLines;
        tmuxLines = 0;
        scrolledBack = Math.max(0, scrolledBack + n);
        send(TAG_SCROLL, scrollPayload(n));
    };
    const step = (steps, x, y) => {
        if (steps === 0) return;
        if (dragRoute(term.modes.mouseTrackingMode, term.buffer.active.type) === 'tmux') {
            tmuxLines += steps;
            if (tmuxTimer === 0) tmuxTimer = setTimeout(flushTmux, 50);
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
        clearTimeout(tmuxTimer);
        tmuxTimer = 0;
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

    // The gesture: null, or pending (under the slop: a tap or a long press,
    // the browser's), drag, ignore (sideways), pinch, or done (a pinch's
    // last finger still down).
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
    el.addEventListener('touchstart', (e) => {
        stopGlide();
        if (e.touches.length >= 2) {
            if (gesture?.kind !== 'pinch') gesture = { kind: 'pinch', d0: spread(e.touches), s0: term.options.fontSize };
            e.preventDefault();   // the page's zoom, and mouse events
            return;
        }
        if (gesture !== null) return;
        const t = e.touches[0];
        carry = 0;
        gesture = { kind: 'pending', x0: t.clientX, y0: t.clientY, y: t.clientY, samples: [[performance.now(), t.clientY]] };
    }, { capture: true, passive: false });
    el.addEventListener('touchmove', (e) => {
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
        if (gesture.kind === 'pending') {
            const axis = gestureAxis(t.clientX - gesture.x0, t.clientY - gesture.y0);
            if (axis === null) return;
            gesture.kind = axis === 'y' ? 'drag' : 'ignore';
        }
        if (gesture.kind !== 'drag') return;
        e.preventDefault();
        const dy = t.clientY - gesture.y;
        gesture.y = t.clientY;
        gesture.samples.push([performance.now(), t.clientY]);
        if (gesture.samples.length > 32) gesture.samples.shift();
        travel(dy, t.clientX, t.clientY);
    }, { capture: true, passive: false });
    const touchEnd = (e) => {
        if (gesture === null) return;
        if (gesture.kind === 'pinch') {
            if (e.touches.length >= 2) return;
            endPinch();
            gesture = e.touches.length > 0 ? { kind: 'done' } : null;
            return;
        }
        if (e.touches.length > 0) return;
        if (gesture.kind === 'drag' && e.type === 'touchend') {
            const t = e.changedTouches[0];
            const v = releaseVelocity(gesture.samples, performance.now());
            if (Math.abs(v) >= MOMENTUM.start) startGlide(v, t.clientX, t.clientY);
        }
        gesture = null;
    };
    el.addEventListener('touchend', touchEnd, { capture: true });
    el.addEventListener('touchcancel', touchEnd, { capture: true });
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
            onSession(session) {
                const swsp = session.swsp;
                const id = swsp.newStreamId();
                stream = { id, swsp };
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
                if (f.flags & FLAG_SYN) return;
                const view = new Uint8Array(f.payload);
                if (view.byteLength > 1 && (view[0] === TAG_STDOUT || view[0] === TAG_STDERR)) term.write(view.subarray(1));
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
