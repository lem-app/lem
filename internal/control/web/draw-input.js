// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the terminal sends a program for the mouse, by the modes a frame
// carries (rows.js: mouse is tracking in the low three bits, the format in
// the next three), made as xterm.js makes it, so a program cannot tell the
// two apart.

const enc = new TextEncoder();
// Tracking: 1 presses only (9), 2 presses and releases (1000), 3 and drags (1002), 4 and every move (1003).
const T_X10 = 1, T_NORMAL = 2, T_DRAG = 3, T_ANY = 4;
// Format: 0 bytes, 1 UTF-8 (1005), 2 urxvt (1015), 3 SGR (1006), 4 SGR in pixels (1016).
const F_UTF8 = 1, F_URXVT = 2, F_SGR = 3, F_SGR_PX = 4;

let lastMove = -1;

// mouseReport is the bytes for a pointer event over cell x, y (from 0), or
// null when the program's mode takes none. kind: down, up, move or wheel;
// for wheel, button is 64 (up) or 65 (down).
export function mouseReport(mouse, kind, button, buttons, x, y, mods = {}) {
    const tracking = mouse & 7, format = (mouse >> 3) & 7;
    if (tracking === 0) return null;
    if (tracking === T_X10 && kind !== 'down') return null;
    let code;
    if (kind === 'wheel') code = button;
    else if (kind === 'move') {
        // A move is reported once a cell, and only with a button held unless every move is asked for.
        const held = buttons & 1 ? 0 : buttons & 4 ? 1 : buttons & 2 ? 2 : 3;
        if (held === 3 && tracking !== T_ANY) return null;
        if (tracking < T_DRAG) return null;
        const at = y * 4096 + x;
        if (at === lastMove) return null;
        lastMove = at;
        code = held + 32;
    } else {
        if (button > 2) return null;
        code = button;
        if (kind === 'up' && format !== F_SGR && format !== F_SGR_PX) code = 3;
    }
    if (kind !== 'move') lastMove = -1;
    if (tracking !== T_X10) {
        if (mods.shiftKey) code |= 4;
        if (mods.altKey || mods.metaKey) code |= 8;
        if (mods.ctrlKey) code |= 16;
    }
    const cx = x + 1, cy = y + 1;
    if (format === F_SGR || format === F_SGR_PX) return enc.encode(`\x1b[<${code};${cx};${cy}${kind === 'up' ? 'm' : 'M'}`);
    // urxvt's form (1015) is xterm.js's bytes: it does not know the mode, and a program asking
    // for it got bytes from today's terminal.
    void F_URXVT;
    if (format === F_UTF8) {
        if (cx > 2015 || cy > 2015) return null;
        return enc.encode(`\x1b[M${String.fromCharCode(code + 32, cx + 32, cy + 32)}`);
    }
    // Bytes: a cell past what a byte holds is not reported.
    if (cx > 222 || cy > 222) return null;
    return Uint8Array.of(0x1b, 0x5b, 0x4d, code + 32, cx + 32, cy + 32);
}

// wheelKeys is the wheel as the cursor keys, on the alternate screen when a
// program asked for that: a key a line.
export function wheelKeys(lines, appCursor) {
    if (lines === 0) return null;
    const k = `${appCursor ? '\x1bO' : '\x1b['}${lines < 0 ? 'A' : 'B'}`;
    return enc.encode(k.repeat(Math.min(Math.abs(lines), 50)));
}
