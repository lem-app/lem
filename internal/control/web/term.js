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
 * xterm.js, and nothing else: no worker, no storage, no host-supplied script.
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
 * The terminal stream (ADR-0004 §6.3, §4.1.3), on SWSP:
 *   SYN  {type:"terminal", resource:<own trm_ id>, mode:"control", cols, rows}
 *   DAT  out: [0 stdin | 4 resize (cols u16 LE, rows u16 LE)][bytes]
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

function main() {
    if (location.pathname !== '/__bb/term') return;
    /* global Terminal, FitAddon */
    const term = new Terminal({
        cursorBlink: true,
        fontFamily: 'Menlo, Monaco, "DejaVu Sans Mono", monospace',
        fontSize: 14,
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
    const refit = () => {
        if (el.clientWidth > 0 && el.clientHeight > 0) fit.fit();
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
    term.onData((data) => send(TAG_STDIN, new TextEncoder().encode(data)));
    term.onBinary((data) => send(TAG_STDIN, Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff)));
    term.onResize(({ cols, rows }) => {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint16(0, cols, true);
        new DataView(b.buffer).setUint16(2, rows, true);
        send(TAG_RESIZE, b);
    });
    let pending = 0;
    new ResizeObserver(() => {
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(refit);
    }).observe(el);
    document.fonts?.ready.then(refit);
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
