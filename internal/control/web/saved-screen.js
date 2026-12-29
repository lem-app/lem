// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A terminal's last screen, kept by the dashboard for a page loaded again and sealed here, so that the
// dashboard holds what it cannot read. Only what is in sight, as text and colours: a program's escape
// sequences are never kept, and what is drawn back can hold none.

import { decodeBase64Url, encodeBase64Url } from './lem-protocol.js';

// hold: how long a screen may be kept. settle and every: how soon after output, and how often, one is
// taken. max: the most one may take, so that sealed it fits the message that carries it.
export const SCREEN = Object.freeze({ hold: 3_600_000, settle: 2000, every: 10_000, max: 49_124 });

const IV = 12;

const FLAGS = [['isBold', 1], ['isDim', 2], ['isItalic', 3], ['isUnderline', 4], ['isBlink', 5], ['isInverse', 7], ['isStrikethrough', 9], ['isOverline', 53]];

function colour(base, rgb, palette, n) {
    if (rgb) return [base, 2, n >> 16, (n >> 8) & 255, n & 255];
    return palette ? [base, 5, n] : [];
}

function sgrOf(cell) {
    return [
        ...FLAGS.filter(([is]) => cell[is]()).map(([, n]) => n),
        ...colour(38, cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor()),
        ...colour(48, cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor()),
    ].join(';');
}

/** What xterm.js shows of the live screen: each row a list of attributes and the text they are for. */
export function screenOf(term) {
    const b = term.buffer.active;
    const rows = [];
    for (let y = 0; y < term.rows; y++) {
        const line = b.getLine(b.baseY + y);
        const row = [];
        for (let x = 0; line !== undefined && x < term.cols; x++) {
            const cell = line.getCell(x);
            if (cell === undefined || cell.getWidth() === 0) continue;
            const text = cell.isInvisible() ? ' '.repeat(cell.getWidth()) : cell.getChars() || ' ';
            const sgr = sgrOf(cell);
            if (row.at(-2) === sgr) row[row.length - 1] += text;
            else row.push(sgr, text);
        }
        if (row.at(-2) === '') row.push(row.pop().trimEnd());
        if (row.at(-1) === '') row.length -= 2;
        rows.push(row);
    }
    return { x: b.cursorX, y: b.cursorY, rows };
}

const plain = (text) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
const attributes = (sgr) => (/^[\d;]*$/.test(sgr) ? `0;${sgr}` : '0');

/** What draws it on an empty grid of this size, the cursor's row in sight. */
export function screenText({ x, y, rows }, size) {
    const above = Math.max(0, y - size.rows + 1);
    const lines = rows.slice(above, above + size.rows).map((row, i) => {
        let line = `\x1b[${i + 1};1H`;
        for (let k = 0; k < row.length; k += 2) line += `\x1b[${attributes(row[k])}m${plain(row[k + 1])}`;
        return line;
    });
    return `\x1b[?7l${lines.join('')}\x1b[0m\x1b[?7h\x1b[${y - above + 1};${Math.min(x, size.cols - 1) + 1}H`;
}

const importKey = (key) => crypto.subtle.importKey('raw', decodeBase64Url(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
const cipher = (iv, at) => ({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(String(at)) });

async function seal(key, at, screen) {
    const text = new TextEncoder().encode(JSON.stringify(screen));
    if (text.byteLength > SCREEN.max) return null;
    const iv = crypto.getRandomValues(new Uint8Array(IV));
    const body = new Uint8Array(await crypto.subtle.encrypt(cipher(iv, at), key, text));
    const out = new Uint8Array(IV + body.byteLength);
    out.set(iv);
    out.set(body, IV);
    return encodeBase64Url(out);
}

async function open(key, { at, sealed }, now) {
    if (at > now || now - at >= SCREEN.hold) return null;
    try {
        const b = decodeBase64Url(sealed);
        const text = await crypto.subtle.decrypt(cipher(b.subarray(0, IV), at), key, b.subarray(IV));
        return JSON.parse(new TextDecoder().decode(text));
    } catch (e) {
        return null;
    }
}

/**
 * take()          the live screen now (screenOf), or null while there is none to keep
 * show(screen, ms) draws one kept before, which may stay up for ms at the most
 * hide()          takes that one off, if it is still up
 * post(message)   to the dashboard
 */
export class LastScreen {
    constructor({ take, show, hide, post }) {
        this.take = take;
        this.show = show;
        this.hide = hide;
        this.post = post;
        this.key = null;
        this.timer = 0;
        this.savedAt = -Infinity;
        this.turn = 0;
        this.gift = 0;
    }

    async given({ key, saved }) {
        const gift = ++this.gift;
        const own = await importKey(key);
        if (gift !== this.gift) return;
        this.key = own;
        if (saved === undefined) return;
        const screen = await open(own, saved, Date.now());
        if (screen !== null && gift === this.gift) this.show(screen, saved.at + SCREEN.hold - Date.now());
    }

    /** None may be kept here any more, nor the one from before shown. */
    off() {
        this.gift++;
        this.key = null;
        this.hide();
    }

    output() {
        if (this.key === null || this.timer !== 0) return;
        const wait = Math.max(SCREEN.settle, this.savedAt + SCREEN.every - performance.now());
        this.timer = setTimeout(() => void this.save(), wait);
    }

    async save() {
        clearTimeout(this.timer);
        this.timer = 0;
        const screen = this.key === null ? null : this.take();
        if (screen === null) return;
        this.savedAt = performance.now();
        const turn = ++this.turn;
        const at = Date.now();
        const sealed = await seal(this.key, at, screen);
        if (turn === this.turn) this.post({ v: 1, t: 'screen_keep', at, ...(sealed === null ? {} : { sealed }) });
    }

    /** The session ended: what was kept of it goes. */
    ended() {
        clearTimeout(this.timer);
        this.timer = 0;
        this.turn++;
        if (this.key !== null) this.post({ v: 1, t: 'screen_keep', at: Date.now() });
    }
}
