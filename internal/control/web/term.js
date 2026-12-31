// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Parses hostile bytes (anything the shell prints): links open only http(s) URLs without
// credentials;
// OSC 52 only writes, under the user's grant, and a query is never answered; windowOptions are all
// false,
// so no title is reported; a paste loses ESC and C1, since xterm brackets a paste without stripping
// ESC
// and a pasted ESC[201~ would end the bracket early.
// On a snapshot stream the bytes are the program's own, with no tmux between, and no query in
// them is answered at all: the engine answers from its own terminal state.

import { ResourceFrame, selectedPath } from './lem-frame.js';
import { BUILD, CP_ORIGIN, ORIGIN_PORT, ORIGIN_SUFFIX, OWN_TAB } from './lem-config.js';
import { FLAG_DAT, FLAG_FIN, FLAG_SYN, SWSP_CHUNK_SIZE } from './connection.js';
import { isIos, mountDictation } from './dictation.js';
import { ctrlByte, mountKeyBar } from './keybar.js';
import { appHashError, appPathError, LOOPBACK, sanitizeText } from './lem-wire.js';
import { childOf, folderNote, homeShort, otherKind, parentOf, seenEntries, sortedEntries } from './folder.js';
import { nameFrom, quotePath } from './paths.js';
import { agentNames } from './agent-names.js';
import { edgesOf, xtermEdges } from './edges.js';
import { LastScreen, screenOf, screenText } from './saved-screen.js';
import { READ, byteSize, createFileView, downloadName, sizeText, viewParts } from './viewer.js';

const TAG_STDIN = 0;
const TAG_STDOUT = 1;
const TAG_STDERR = 2;
const TAG_RESIZE = 4;
const TAG_SCROLL = 5;
const TAG_HISTORY = 6;
const TAG_SIZE = 7;
const TAG_SNAPSHOT = 8;
const TAG_NOTICE = 9;
const TAG_COLOURS = 14;
// rows.js's, which is loaded only with the rows on.
const TAG_FRAMES = 10;

// No user name or password: https://bank.example@evil.example/ reads as the bank.
export function safeLink(uri) {
    try {
        const u = new URL(uri);
        if (u.username !== '' || u.password !== '') return null;
        return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
    } catch (e) {
        return null;
    }
}

export function linkModifier(e, mac) {
    return mac ? e.metaKey : e.ctrlKey;
}

// With a mouse only Ctrl+click (Cmd+click on a Mac) acts, so the click that focuses the grid opens
// nothing.
export function linkAction(e, { mac, touch, view }) {
    if (touch) return 'ask';
    if (!linkModifier(e, mac)) return null;
    return view ? 'ask' : 'open';
}

// A link to the machine itself, over http: on the machine it is the program's own server, which
// the device in hand cannot reach, so it goes to the dashboard as a port and a path. https is
// left alone: an app is reached over http on the machine.
const BARE_START = /^(?:localhost|127\.0\.0\.1):\d/i;
export function localLink(uri) {
    let u;
    try {
        u = new URL(BARE_START.test(uri) ? `http://${uri}` : uri);
    } catch (e) {
        return null;
    }
    if (u.protocol !== 'http:' || u.username !== '' || u.password !== '' || !LOOPBACK.test(u.hostname)) return null;
    const port = u.port === '' ? 80 : Number(u.port);
    const path = u.pathname + u.search;
    return {
        href: u.href, port,
        ...(path !== '/' && appPathError(path) === null ? { path } : {}),
        ...(u.hash !== '' && appHashError(u.hash) === null ? { hash: u.hash } : {}),
    };
}

// Enter on a document's link, a press of its own. Not one held since before, nor with a modifier.
export function linkKey(e) {
    return e?.type === 'keydown' && e.isTrusted === true && e.key === 'Enter' && !e.repeat &&
        !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
}

// Sent only for the user's own act: a trusted event, within LINK_PRESS_MS of a trusted press in
// this window. Output never makes either.
export const LINK_PRESS_MS = 1000;
export function linkMessage(local, { trusted, now, pressedAt }) {
    if (local === null || trusted !== true || !(now - pressedAt < LINK_PRESS_MS)) return null;
    return {
        v: 1, t: 'link', port: local.port,
        ...(local.path === undefined ? {} : { path: local.path }),
        ...(local.hash === undefined ? {} : { hash: local.hash }),
    };
}

// Bare localhost:PORT and 127.0.0.1:PORT, as many dev servers print them: the web-links addon
// finds only http(s)://. Not after a letter, digit or . / : @ -, so not part of a longer name or
// URL.
const BARE_LOCAL_RE = /(^|[^\w./:@-])((?:localhost|127\.0\.0\.1):\d{1,5}(?:\/[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>])?)(?![\w:])/gi;
export function bareLocalLinks(text) {
    const out = [];
    BARE_LOCAL_RE.lastIndex = 0;
    for (let m; (m = BARE_LOCAL_RE.exec(text)) !== null;) {
        const start = m.index + m[1].length;
        out.push({ start, end: start + m[2].length, uri: m[2] });
    }
    return out;
}

export function linkTitle(href, { mac, touch }) {
    return touch ? href : `${href}\n${mac ? 'Cmd' : 'Ctrl'}+click to open`;
}

export function selectionButtons({ find }) {
    return { copy: true, find };
}

export function optionalAddon(term, make) {
    try {
        const addon = make();
        term.loadAddon(addon);
        return addon;
    } catch (e) {
        return null;
    }
}

// How long a link drawn under a resting mouse may wait to be shown as one.
const LINK_LOOK_MS = 100;
// How long the question a link asks must have been there before Open answers it.
const LINK_ANSWER_MS = 500;

export const ARM_MS = 1000;

// Another frame can move the keys into a terminal with no act of the user's
// (top.frames[i].focus()), and the
// dashboard sees it only later. So the frame arms only on the dashboard's give or a trusted press
// made
// while it has the keys or within ARM_MS before they arrive.
export class KeyGate {
    constructor({ now, hasFocus, ask }) {
        this.now = now;
        this.hasFocus = hasFocus;
        this.ask = ask;
        this.armed = false;
        this.armAt = -Infinity;
    }

    get live() {
        return this.armed || this.now() - this.armAt < ARM_MS;
    }

    give() {
        this.arm();
    }

    press(trusted) {
        if (trusted) this.arm();
    }

    arm() {
        if (this.hasFocus()) this.armed = true;
        else this.armAt = this.now();
    }

    focus() {
        if (this.now() - this.armAt < ARM_MS) this.armed = true;
        this.armAt = -Infinity;
        if (!this.armed) this.ask(true);
    }

    blur() {
        this.armed = false;
        this.armAt = -Infinity;
        this.ask(false);
    }

    session() {
        if (!this.hasFocus()) this.armed = false;
    }
}

// WebKit can refuse the grid's focus() until the user acts in this frame, so it is retried, but
// only
// while this frame keeps the keys and nothing in it took them: a late retry stole the keys from a
// dashboard
// button, or sent what was typed for find to the shell.
export const GRID_RETRY = Object.freeze({ every: 50, for: 2000 });
export function gridFocuser(env) {
    let timer = 0;
    return function focusGrid() {
        env.clearTimeout(timer);
        const t0 = env.now();
        const go = (retry) => {
            if (retry && (!env.hasFocus() || !env.idle() || env.findOpen())) return;
            env.focusGrid();
            if (!env.idle() || !env.hasFocus()) return;
            if (env.now() - t0 < GRID_RETRY.for) timer = env.setTimeout(go, GRID_RETRY.every, true);
        };
        go(false);
    };
}

const MODIFIERS = ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'];

// A key that brought the user to this terminal, and is still held when the terminal gets the keys:
// only its repeats come here, and they are no typing of the user's. An Enter or Space chose it in
// the dashboard, a ` changed to it from the Agent view. One that went down here repeats as ever. device-shim.js does the same for an app's page.
export class CarriedPress {
    constructor() {
        this.here = new Set();
    }

    // Whether the keydown is to be dropped.
    down(e) {
        if (e.key !== 'Enter' && e.key !== ' ' && e.key !== '`') return false;
        if (e.repeat) return !this.here.has(e.key);
        this.here.add(e.key);
        return false;
    }

    up(e) {
        this.here.delete(e.key);
    }

    blur() {
        this.here.clear();
    }
}

// Untrusted events never count. Ctrl+Space (NUL) and Shift+Space stay the program's.
export function paneChord(e) {
    if (e.type !== 'keydown' || e.isTrusted !== true || e.isComposing) return false;
    if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return false;
    return e.code === 'Space' || e.key === ' ' || e.keyCode === 32;
}

// Between an agent's conversation and its terminal. By the character, not the place on the keyboard:
// elsewhere that place has a character of its own, whose Ctrl programs use.
// Must match isViewKey in the dashboard's agent-bar.ts.
export function viewKey(e) {
    if (e.type !== 'keydown' || e.isTrusted !== true || e.isComposing) return false;
    return e.key === '`' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
}

// What the frame does with a keydown: 'pass' leaves it to whoever has the keys, 'take' drops it and
// 'flip' changes the view. With no Agent view there is nothing to change to, and the key is the
// program's. What lies over both views (`covered`) has the keys, and keeps them.
export function viewKeyStep(e, layout, covered) {
    if (layout === null || !viewKey(e)) return 'pass';
    return e.repeat || covered() ? 'take' : 'flip';
}

// Ctrl+F stays ^F, the shell's and the editors'.
export function findKey(e, mac) {
    if (e.type !== 'keydown' || e.altKey || (e.key !== 'f' && e.key !== 'F' && e.keyCode !== 70)) return false;
    return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey && !e.metaKey;
}

export const FIND = Object.freeze({
    highlightLimit: 1000,
    decorations: Object.freeze({
        matchBackground: '#4d3f00', matchOverviewRuler: '#a07c00',
        activeMatchBackground: '#a07c00', activeMatchBorder: '#ffd54d', activeMatchColorOverviewRuler: '#ffd54d',
    }),
});

export function findCountText(index, count, limit = FIND.highlightLimit) {
    if (count === 0) return 'No matches';
    if (count >= limit) return `${limit}+ matches`;
    if (index < 0) return count === 1 ? '1 match' : `${count} matches`;
    return `${index + 1} of ${count}`;
}

// Limits the flash so a program ringing nonstop cannot make the pane strobe.
export const BELL = Object.freeze({ every: 1000, flash: 150 });

export function bellDue(last, now, shown, every = BELL.every) {
    return shown && now - last >= every;
}

export const SIGNALS = Object.freeze({ every: 300, bellEvery: 1000, titleMax: 120 });

export function titleText(raw) {
    // Line ends and tabs are spaces first, so two words stay two words.
    const spaced = String(raw).slice(0, 8 * SIGNALS.titleMax).replace(/[\t\n\r\v\f\u0085\u2028\u2029]/g, ' ');
    const clean = sanitizeText(spaced, 8 * SIGNALS.titleMax).replace(/\s+/g, ' ').trim();
    return sanitizeText(clean, SIGNALS.titleMax).trimEnd();
}

export const PROGRAM_STATES = Object.freeze(['idle', 'working', 'blocked', 'done', 'error']);

// Hard caps: a report past one is dropped whole.
const STATUS_CAPS = Object.freeze({ report: 4096, key: 16, msg: 2732, title: 256, app: 32, id: 128 });

// Only the root record's state is taken: msg, title, app and progress never leave this frame, and a
// query is never answered.
export function programStatus(data) {
    if (typeof data !== 'string' || data === '?' || data.length > STATUS_CAPS.report) return null;
    const kv = new Map();
    for (const pair of data.split(':')) {
        const m = /^([a-z]+)=([A-Za-z0-9_.,+/=-]*)$/.exec(pair);
        if (m === null || m[1].length > STATUS_CAPS.key) continue;
        kv.set(m[1], m[2]);
    }
    for (const k of ['msg', 'title', 'app', 'id']) {
        if (kv.has(k) && kv.get(k).length > STATUS_CAPS[k]) return null;
    }
    if (kv.has('id') && kv.get('id') !== '') return null;
    const state = kv.get('state');
    if (state === 'clear') return 'none';
    return PROGRAM_STATES.includes(state) ? state : null;
}

// The one state a terminal's tab is told: its agent's session's while it has one, else its program's.
export function shownStatus(program, agent) {
    return PROGRAM_STATES.includes(agent) ? agent : program;
}

export function latestSender(send, every, { now = () => performance.now(), later = (fn, ms) => setTimeout(fn, ms) } = {}) {
    let sent;
    let has = false;
    let at = -Infinity;
    let waiting = false;
    let next;
    const flush = () => {
        waiting = false;
        if (has && next === sent) return;
        sent = next;
        has = true;
        at = now();
        send(sent);
    };
    return (v) => {
        next = v;
        if (waiting) return;
        const t = now();
        if (t - at >= every) {
            flush();
            return;
        }
        if (has && v === sent) return;
        waiting = true;
        later(flush, every - (t - at));
    };
}

export const UNICODE = Object.freeze({ version: 'lem-15-graphemes', base: '15-graphemes' });

// tmux gives these no cell; the graphemes addon gives them one.
export function zeroWidth(cp) {
    return cp === 0x200b || cp === 0x200e || cp === 0x200f || (cp >= 0x202a && cp <= 0x202e)
        || (cp >= 0x2060 && cp <= 0x206f) || cp === 0xfeff || cp === 0x061c || cp === 0x180e || cp === 0xe0001;
}

// Must match xterm's UnicodeService.createPropertyValue.
const unicodeProps = (kind, width, join) => ((kind & 0xffffff) << 3) | ((width & 3) << 1) | (join ? 1 : 0);

export function tmuxWidths(base) {
    return {
        version: UNICODE.version,
        get ambiguousCharsAreWide() {
            return base.ambiguousCharsAreWide;
        },
        wcwidth: (cp) => (zeroWidth(cp) ? 0 : base.wcwidth(cp)),
        charProperties: (cp, preceding) =>
            zeroWidth(cp) && preceding !== 0 ? unicodeProps(0, (preceding >> 1) & 3, true) : base.charProperties(cp, preceding),
    };
}

// Without ESC and C1 a paste cannot end a bracket, nor start a sequence for a program that reads C1
// from code points.
export function cleanPaste(text) {
    return String(text).replace(/[\x1b\x80-\x9f]/g, '');
}

// U+200C and U+200D stay: emoji sequences and Persian and Indic text need them, and they reorder
// nothing.
export const UNSEEN = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function cleanCopy(text) {
    return String(text)
        .replace(/\r\n?/g, '\n')
        .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
        .replace(UNSEEN, '');
}

// Anything printed meanwhile can write too (a tail -f, a remote host): the window bounds when, not
// who.
export const PROGRAM_COPY = Object.freeze({ window: 3000, maxBytes: 100 * 1024, every: 250, askEvery: 1000, offerFor: 15000 });

// A query (Pd '?') is never answered; other targets (primary, cut buffers) are refused.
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

// keyCode, as xterm and the browser's shortcuts use it, so the layout's V is the V.
export function clipboardKey(e, { mac, selection }) {
    if (e.altKey) return null;
    if (mac) return e.metaKey && !e.ctrlKey && !e.shiftKey && e.keyCode === 67 && selection ? 'copy' : null;
    if (!e.ctrlKey || e.metaKey) return null;
    if (e.shiftKey) return e.keyCode === 67 ? 'copy' : null;
    if (e.keyCode === 86) return 'paste';
    return (e.keyCode === 67 || e.keyCode === 45) && selection ? 'copy' : null;
}

// Yes when the version cannot tell: a wrong yes is a drag that does nothing, a wrong no tells the
// owner to reinstall.
export function touchScroll(advertised, byVersion) {
    return advertised || byVersion !== false;
}

export function synScroll(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.scroll === true;
    } catch (e) {
        return false;
    }
}

export function synCopy(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.copy === true;
    } catch (e) {
        return false;
    }
}

// Otherwise program copy becomes opt-in: only Allowed watches, and the question never comes.
export const WATCH_WHEN_ASKING = true;

// Off is never lifted from a tab, and allowed is raised only as the answer to this frame's own
// question;
// otherwise the tab shell only lowers the mode.
export function tabCopy(held, m, asked) {
    const off = held.off === true || m.off === true;
    const allow = !off && m.allow === true && (held.allow === true || asked === true);
    return { allow, off };
}

// A pause only narrows: the mode underneath is kept, and the SYN still says it, so the switch works
// on the open stream.
export function pausedCopy(held, paused) {
    return { allow: paused !== true && held.allow === true, off: held.off === true };
}

// Later, a raise from the tab shell is no answer, so it does not raise.
export function askAnswered(askAt, now) {
    return askAt !== null && now >= askAt && now - askAt <= PROGRAM_COPY.offerFor;
}

// An engine reads an absent member as taking copies.
export function synCopyMember(allowed, off, watchWhenAsking = WATCH_WHEN_ASKING) {
    if (off) return { copy: false };
    if (allowed || watchWhenAsking) return {};
    return { copy: false };
}

export function synHistory(payload, view = false) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.history === true && (view || v.scroll === true);
    } catch (e) {
        return false;
    }
}

// The engine tells this typing frame the terminal's size (tag 7), and the frame draws at it.
export function synFollow(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.follow === true;
    } catch (e) {
        return false;
    }
}

// The engine answers a program's colour queries from this page's colours (tag 14), which the
// frame sends when the stream opens: never on a view.
export function synColours(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.colours === true;
    } catch (e) {
        return false;
    }
}

// The SYN reply of the owner's typing attachment says the engine takes files through this
// terminal: a picture pasted, files dropped. A guest's never does, and the engine refuses one
// anyway.
export function synFiles(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.files === true;
    } catch (e) {
        return false;
    }
}

// The SYN reply of the owner's typing attachment says files are off only because the machine's
// terminal service is older than its engine: an update of the engine does not bring them.
export function synFilesRestart(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.files !== true && v.files_restart === true;
    } catch (e) {
        return false;
    }
}

// Why the Files panel does not open: nowhere to browse here, an older terminal service, or an
// engine from before files. The service's update closes the terminal this is read in, and a
// plain restart of it runs the old version again: lem status has the command and says the cost.
export function noFilesNote(here, restart) {
    if (!here) return 'Files are not available here';
    return restart ? "To browse files, update this machine's terminal service: lem status there says how"
        : 'Update Lem Engine on this machine to browse its files';
}

// The engine writes a dropped file only in the folder the page showed, which the file's SYN
// then names. An engine that does not say so takes no such member, and is sent none.
export function synFolderChecked(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.files === true && v.folder_checked === true;
    } catch (e) {
        return false;
    }
}

// Each file goes on a stream of its own (type "file"), its bytes sent only while the channel
// holds less than keysFirst, so a key typed meanwhile waits behind no more than that. Over
// relayAsk on a relayed connection the user is asked first.
export const FILES = Object.freeze({ max: 1 << 30, relayAsk: 100 * 1024 * 1024, keysFirst: 128 * 1024, piece: 1 << 20 });

// A path is typed only when nothing in it could act as a key or hide what it is.
export function typeablePath(p) {
    return typeof p === 'string' && p.startsWith('/') && !/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/.test(p);
}

// What is typed for files that arrived: their paths, quoted, a space after each, and no Enter.
export function typedPaths(paths) {
    return paths.every(typeablePath) ? paths.map((p) => `${quotePath(p)} `).join('') : null;
}

// What Insert path types: the path, quoted, relative when it is under folder (null when that is not
// known), a space after it and no Enter; null for one that is not typed.
export const insertedPath = (path, folder) => (typeablePath(path) ? `${quotePath(nameFrom(path, folder))} ` : null);

// The picture a paste carries when it carries no text: a screenshot. Text, when there is any,
// is pasted as text.
export function pastedPicture(cd) {
    if (!cd) return null;
    const text = cd.getData('text/plain');
    if (typeof text === 'string' && text !== '') return null;
    for (const item of Array.from(cd.items ?? [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) return item.getAsFile();
    }
    return null;
}

export function dragHasFiles(dt) {
    return Array.from(dt?.types ?? []).includes('Files');
}

// The files a drop carries; a folder is counted and left out.
export function droppedFiles(dt) {
    const files = [];
    let folders = 0;
    for (const item of Array.from(dt?.items ?? [])) {
        if (item.kind !== 'file') continue;
        if (item.webkitGetAsEntry?.()?.isDirectory) {
            folders++;
            continue;
        }
        const f = item.getAsFile();
        if (f !== null) files.push(f);
    }
    return { files, folders };
}

// What the user is told when a file did not arrive, by the engine's reset code.
export function fileFailure(code, name, done) {
    switch (code) {
    case 'permission_denied': return 'No permission to write in this folder';
    case 'too_large': return `${name} is over 1 GB`;
    case 'unsupported': return 'The folder of this terminal cannot be read';
    case 'folder_changed': return "The terminal's folder changed: drop again";
    case 'disconnected': return `The connection dropped at ${Math.floor(done * 100)}%: ${name} was not sent`;
    default: return `${name} could not be sent`;
    }
}

export class FileError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}

function deferred() {
    const d = {};
    d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
    d.promise.catch(() => {});
    return d;
}

// The page's end of the "file" and "folder" streams. The engine answers a file's SYN with an
// empty SYN, takes its bytes, and ends with a FIN that says where it is, or a reset: then
// nothing of the file is left.
export class FileSender {
    constructor({ resource, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
        this.resource = resource;
        this.sleep = sleep;
        this.streams = new Map();
    }

    owns(id) { return this.streams.has(id); }

    onFrame(f) {
        const s = this.streams.get(f.streamId);
        if (s === undefined) return;
        s.swsp.onArrived(f, true);
        if (f.flags & FLAG_SYN) s.accepted.resolve();
        if (f.flags & FLAG_FIN) {
            let v = null;
            try {
                v = JSON.parse(new TextDecoder().decode(f.payload));
            } catch (e) {
            }
            this.finish(s, v !== null && typeof v === 'object' ? v : null, 'unavailable');
        }
    }

    onReset(id, code) {
        const s = this.streams.get(id);
        if (s !== undefined) this.finish(s, null, code || 'unavailable');
    }

    // The session ended: whatever was on its way did not arrive.
    endAll() {
        for (const s of [...this.streams.values()]) this.finish(s, null, 'disconnected');
    }

    finish(s, value, code) {
        if (s.over) return;
        s.over = true;
        this.streams.delete(s.id);
        s.swsp.dropCredit(s.id);
        if (value !== null) {
            s.accepted.resolve();
            s.result.resolve(value);
        } else {
            const e = new FileError(code);
            s.accepted.reject(e);
            s.result.reject(e);
        }
    }

    open(swsp, syn) {
        const id = swsp.newStreamId();
        const s = { id, swsp, over: false, accepted: deferred(), result: deferred() };
        this.streams.set(id, s);
        swsp.openCredit(id);
        if (!swsp.send(id, FLAG_SYN, JSON.stringify({ type: syn.type, resource: this.resource(), ...syn.rest }))) this.finish(s, null, 'disconnected');
        return s;
    }

    // Where a dropped file would go: { folder, home, session }. session is the key of the session it
    // is for, null for the terminal, and is given back null by an engine that knows none.
    async folder(swsp, session = null) {
        let v;
        try {
            v = await this.open(swsp, { type: 'folder', rest: session === null ? {} : { session } }).result.promise;
        } catch (e) {
            if (session !== null && e.code === 'invalid_argument') return this.folder(swsp);
            throw e;
        }
        if (typeof v.folder !== 'string' || typeof v.home !== 'string') throw new FileError('unavailable');
        return { folder: v.folder, home: v.home, session };
    }

    // Sends file; resolves to the path it is at on the machine. A dropped file ('here') names
    // the folder the user was shown when folder is one (the engine said it checks it), which the
    // engine writes in only while it is still the terminal's, or session's. progress(fraction) after each
    // piece. A failure rejects with a FileError whose code says why; nothing of the file is left.
    async send(swsp, file, into, folder, progress = () => {}, signal = null, session = null) {
        const where = into === 'here' && folder !== null ? { into, ...(session === null ? {} : { session }), folder } : { into };
        const s = this.open(swsp, { type: 'file', rest: { ...where, name: file.name || '', size: file.size } });
        const id = s.id;
        try {
            await s.accepted.promise;
            let sent = 0;
            while (sent < file.size) {
                const end = Math.min(file.size, sent + FILES.piece);
                const buf = new Uint8Array(await file.slice(sent, end).arrayBuffer());
                for (let i = 0; i < buf.byteLength; i += SWSP_CHUNK_SIZE) {
                    // Given up by the page: the reset below has the engine keep nothing.
                    if (signal?.aborted) throw new FileError('cancelled');
                    while (!s.over && swsp.open && swsp.bufferedAmount > FILES.keysFirst) await this.sleep(10);
                    if (s.over) break;
                    if (!(await swsp.sendOnStream(id, FLAG_DAT, buf.subarray(i, i + SWSP_CHUNK_SIZE)))) throw new FileError('disconnected');
                }
                if (s.over) break;
                sent = end;
                progress(sent / Math.max(1, file.size));
            }
            if (!s.over && !(await swsp.sendOnStream(id, FLAG_FIN, new Uint8Array(0)))) throw new FileError('disconnected');
        } catch (e) {
            if (!s.over) {
                swsp.resetStream(id, 'cancelled', 'file not sent');
                this.finish(s, null, e instanceof FileError ? e.code : 'unavailable');
            }
        }
        const v = await s.result.promise;
        if (typeof v.path !== 'string') throw new FileError('unavailable');
        return v.path;
    }
}

// The SYN reply of the owner's typing attachment says the engine reads files through this
// terminal too: a path in its output opens in the viewer. A guest's never does.
export function synRead(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.files === true && v.read === true;
    } catch (e) {
        return false;
    }
}

// Paths in a terminal's output, as compilers, test runners and grep print them: absolute, under
// ~/, ./ or ../, or a folder and a file with an extension, each with an optional :line or
// :line:col. A bare file name only with a line ("main.go:12"). Not after a letter, digit or
// . / : @ ~ - \, so not part of a URL or a longer word; "and/or" and "12/18" are no file.
const PATH_SEG = '[\\p{L}\\p{N}_.@%+~-]+';
const PATH_RE = new RegExp(`(^|[^\\p{L}\\p{N}_./:@~\\\\-])(\\/?${PATH_SEG}(?:\\/${PATH_SEG})*)(?::(\\d{1,9})(?::(\\d{1,9}))?)?`, 'gu');
const PATH_EXT = /\.\p{L}[\p{L}\p{N}_]*$/u;
export function pathLinks(text) {
    const out = [];
    PATH_RE.lastIndex = 0;
    for (let m; (m = PATH_RE.exec(text)) !== null;) {
        let path = m[2];
        const start = m.index + m[1].length;
        let end = start + m[0].length - m[1].length;
        let line = m[3] === undefined ? 0 : Number(m[3]);
        let col = m[4] === undefined ? 0 : Number(m[4]);
        // A full stop that ends a sentence is not the file's.
        let to = path.length;
        while (to > 0 && path[to - 1] === '.') to--;
        if (line === 0 && to > 0 && path[to - 1] !== '/') {
            end -= path.length - to;
            path = path.slice(0, to);
        }
        const slash = path.includes('/');
        const last = path.slice(path.lastIndexOf('/') + 1);
        const ok = path.startsWith('/') ? path.length > 1
            : path.startsWith('~/') || path.startsWith('./') || path.startsWith('../') ? last !== ''
                : PATH_EXT.test(last) && (slash || line > 0);
        if (!ok) continue;
        if (line === 0) col = 0;
        out.push({ start, end, path, line, col });
    }
    return out;
}

// What the user is told when a file cannot be shown, by the engine's reset code.
export function readFailure(code) {
    switch (code) {
    case 'not_found': return 'No such file';
    case 'permission_denied': return 'No permission to read this file';
    case 'unsupported': return 'Only a file can be shown';
    case 'invalid_argument': return 'This path cannot be read';
    case 'disconnected': return 'The connection dropped';
    default: return 'The file could not be read';
    }
}

// The page's end of the "read" stream. The engine's SYN says what it opened
// ({path, home, size, bytes}); its DATs are the file's bytes, a FIN ends them, a reset says why
// not.
export class FileReader {
    constructor({ resource }) {
        this.resource = resource;
        this.streams = new Map();
    }

    owns(id) { return this.streams.has(id); }

    onFrame(f) {
        const s = this.streams.get(f.streamId);
        if (s === undefined) return;
        s.swsp.onArrived(f, true);
        if (f.flags & FLAG_SYN) {
            let v = null;
            try {
                v = JSON.parse(new TextDecoder().decode(f.payload));
            } catch (e) {
            }
            if (v === null || typeof v !== 'object' || typeof v.path !== 'string' || typeof v.home !== 'string' || !Number.isSafeInteger(v.size) || v.size < 0 || typeof v.bytes !== 'boolean') {
                this.fail(s, 'unavailable', true);
                return;
            }
            s.head = v;
            s.started(v);
        } else if (f.payload.byteLength > 0) {
            s.got += f.payload.byteLength;
            if (s.head === null || !s.head.bytes || s.got > s.head.size) {
                this.fail(s, 'unavailable', true);
                return;
            }
            s.parts.push(new Uint8Array(f.payload));
            s.held += f.payload.byteLength;
            if (s.held >= READ.fold) {
                s.blobs.push(new Blob(s.parts));
                s.parts = [];
                s.held = 0;
            }
            s.progress(s.got / Math.max(1, s.head.size));
        }
        if (f.flags & FLAG_FIN) {
            if (s.head === null || (s.head.bytes && s.got !== s.head.size)) {
                this.fail(s, 'unavailable', false);
                return;
            }
            this.end(s);
            const body = s.head.bytes ? new Blob([...s.blobs, ...s.parts]) : null;
            s.blobs = [];
            s.parts = [];
            s.result.resolve({ ...s.head, body });
        }
    }

    onReset(id, code) {
        const s = this.streams.get(id);
        if (s !== undefined) this.fail(s, code || 'unavailable', false);
    }

    endAll() {
        for (const s of [...this.streams.values()]) this.fail(s, 'disconnected', false);
    }

    // Stops a read nobody waits for any more.
    cancel(id) {
        const s = this.streams.get(id);
        if (s !== undefined) this.fail(s, 'cancelled', true);
    }

    end(s) {
        this.streams.delete(s.id);
        s.swsp.dropCredit(s.id);
    }

    fail(s, code, tell) {
        if (!this.streams.has(s.id)) return;
        this.end(s);
        if (tell) s.swsp.resetStream(s.id, 'cancelled', 'read stopped');
        s.result.reject(new FileError(code));
    }

    // Reads path; resolves to {path, home, size, bytes, body}, body a Blob of the bytes, null
    // when the engine sent none. started(head) once the engine has said what it opened; progress(fraction).
    read(swsp, path, { whole = false, started = () => {}, progress = () => {} } = {}) {
        const id = swsp.newStreamId();
        const s = { id, swsp, head: null, got: 0, parts: [], blobs: [], held: 0, started, progress, result: deferred() };
        this.streams.set(id, s);
        swsp.openCredit(id);
        if (!swsp.send(id, FLAG_SYN, JSON.stringify({ type: 'read', resource: this.resource(), path, ...(whole ? { whole: true } : {}) }))) this.fail(s, 'disconnected', false);
        return { id, done: s.result.promise };
    }
}

// The SYN reply of the owner's typing attachment says the engine lists folders through this
// terminal too: its Files panel. A guest's never does.
export function synList(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.files === true && v.read === true && v.list === true;
    } catch (e) {
        return false;
    }
}

// The SYN reply of the owner's typing attachment says this page may ask about the Claude Code
// plugin ("agent-setup" streams, agent-ask.js). A guest's never does.
export function synAgentSetup(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.agent_setup === true;
    } catch (e) {
        return false;
    }
}

// The SYN reply of a typing attachment, a guest's too, says this page may open the "agent" stream,
// what a coding agent in this terminal says. A view's never does.
export function synAgent(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.agent === true;
    } catch (e) {
        return false;
    }
}

// The SYN reply of the owner's typing attachment says this page may take what the terminal's programs
// want opened (open-stream.js). A guest's never does.
export function synOpen(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.open === true;
    } catch (e) {
        return false;
    }
}

// The engine's bounds on a listing (wire.MaxListEntries, MaxListBytes): past them the page takes
// none of it.
export const LIST = Object.freeze({ maxEntries: 2000, maxBytes: 512 * 1024 });

const LIST_KINDS = new Set(['dir', 'file', 'link', 'other']);

// A listing as the engine sends it, checked again: null for anything else. A name that is not one
// step, or has a character that would act or hide what it is, is left out and counted with the
// names the engine left out.
export function listDoc(text) {
    let v;
    try {
        v = JSON.parse(text);
    } catch (e) {
        return null;
    }
    if (v === null || typeof v !== 'object' || typeof v.path !== 'string' || !v.path.startsWith('/') || typeof v.home !== 'string'
        || !Array.isArray(v.entries) || v.entries.length > LIST.maxEntries || typeof v.more !== 'boolean'
        || !Number.isSafeInteger(v.unnamed) || v.unnamed < 0) return null;
    if (!typeablePath(v.path)) return null;
    const entries = [];
    let unnamed = v.unnamed;
    for (const e of v.entries) {
        if (e === null || typeof e !== 'object' || typeof e.name !== 'string' || !LIST_KINDS.has(e.kind)
            || !Number.isSafeInteger(e.size) || e.size < 0 || !Number.isSafeInteger(e.mtime)) return null;
        if (e.name === '' || e.name === '.' || e.name === '..' || e.name.includes('/') || e.name.includes('�') || !typeablePath(`/${e.name}`)) {
            unnamed++;
            continue;
        }
        entries.push({ name: e.name, kind: e.kind, size: e.size, mtime: e.mtime });
    }
    return { path: v.path, home: v.home, entries, more: v.more, unnamed };
}

// The widths of a pane "Keep open" is remembered for, each its own; null is a phone's, or as
// narrow, where the panel is a sheet over the whole frame (term.css).
export function paneSize(width) {
    return width < 600 ? null : width < 1000 ? 'medium' : 'wide';
}

// What the user chose in the panel, as this browser keeps it.
export function filesChoices(text) {
    let v = null;
    try {
        v = JSON.parse(text);
    } catch (e) {
    }
    return { hidden: v?.hidden === true, dock: { medium: v?.dock?.medium === true, wide: v?.dock?.wide === true } };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// When a file changed, short: the time within the year, the year past it.
export function whenText(mtime, now = Date.now()) {
    const d = new Date(mtime * 1000);
    const day = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
    if (d.getFullYear() !== new Date(now).getFullYear()) return `${day}, ${d.getFullYear()}`;
    return `${day} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// What the user is told when a folder cannot be listed, by the engine's reset code.
export function listFailure(code) {
    switch (code) {
    case 'not_found': return 'No such folder';
    case 'permission_denied': return 'No permission to read this folder';
    case 'unsupported': return 'Only a folder can be opened here, and no link is followed';
    case 'invalid_argument': return 'This folder cannot be shown';
    case 'disconnected': return 'The connection dropped';
    default: return 'The folder could not be read';
    }
}

// The page's end of the "list" stream: an empty SYN, the listing's JSON document as DATs, a FIN;
// a reset says why not.
export class FolderLister {
    constructor({ resource }) {
        this.resource = resource;
        this.streams = new Map();
    }

    owns(id) { return this.streams.has(id); }

    onFrame(f) {
        const s = this.streams.get(f.streamId);
        if (s === undefined) return;
        s.swsp.onArrived(f, true);
        if (f.payload.byteLength > 0) {
            if (!(f.flags & FLAG_SYN) && s.got + f.payload.byteLength <= LIST.maxBytes) {
                s.parts.push(new Uint8Array(f.payload));
                s.got += f.payload.byteLength;
            } else {
                this.fail(s, 'unavailable', true);
                return;
            }
        }
        if (f.flags & FLAG_FIN) {
            this.end(s);
            const all = new Uint8Array(s.got);
            let at = 0;
            for (const p of s.parts) {
                all.set(p, at);
                at += p.byteLength;
            }
            let text = null;
            try {
                text = new TextDecoder('utf-8', { fatal: true }).decode(all);
            } catch (e) {
            }
            const doc = text === null ? null : listDoc(text);
            if (doc === null) s.result.reject(new FileError('unavailable'));
            else s.result.resolve(doc);
        }
    }

    onReset(id, code) {
        const s = this.streams.get(id);
        if (s !== undefined) this.fail(s, code || 'unavailable', false);
    }

    endAll() {
        for (const s of [...this.streams.values()]) this.fail(s, 'disconnected', false);
    }

    cancel(id) {
        const s = this.streams.get(id);
        if (s !== undefined) this.fail(s, 'cancelled', true);
    }

    end(s) {
        this.streams.delete(s.id);
        s.swsp.dropCredit(s.id);
    }

    fail(s, code, tell) {
        if (!this.streams.has(s.id)) return;
        this.end(s);
        if (tell) s.swsp.resetStream(s.id, 'cancelled', 'list stopped');
        s.result.reject(new FileError(code));
    }

    // Lists path: null the terminal's folder, '~' home, or an absolute path. Resolves to the
    // checked listing (listDoc).
    list(swsp, path = null) {
        const id = swsp.newStreamId();
        const s = { id, swsp, got: 0, parts: [], result: deferred() };
        this.streams.set(id, s);
        swsp.openCredit(id);
        if (!swsp.send(id, FLAG_SYN, JSON.stringify({ type: 'list', resource: this.resource(), ...(path === null ? {} : { path }) }))) this.fail(s, 'disconnected', false);
        return { id, done: s.result.promise };
    }
}

// xterm.js's own colours, as this page draws with no theme of its own: the default foreground,
// background and cursor, then the 16 of the palette.
export const XTERM_COLOURS = Object.freeze([
    [0xff, 0xff, 0xff], [0x00, 0x00, 0x00], [0xff, 0xff, 0xff],
    [0x2e, 0x34, 0x36], [0xcc, 0x00, 0x00], [0x4e, 0x9a, 0x06], [0xc4, 0xa0, 0x00],
    [0x34, 0x65, 0xa4], [0x75, 0x50, 0x7b], [0x06, 0x98, 0x9a], [0xd3, 0xd7, 0xcf],
    [0x55, 0x57, 0x53], [0xef, 0x29, 0x29], [0x8a, 0xe2, 0x34], [0xfc, 0xe9, 0x4f],
    [0x72, 0x9f, 0xcf], [0xad, 0x7f, 0xa8], [0x34, 0xe2, 0xe2], [0xee, 0xee, 0xec],
]);

// The look the dashboard sends (init's look, the look message): checked here again, whatever
// the schema let through, and turned into xterm.js's options and style properties. A font's name
// goes between double quotes in a font list, which xterm.js also writes into its own style rule:
// letters, digits, spaces and . _ + - cannot end the quotes. Null for anything else.
export const LOOK_FONTS = 'Menlo, Monaco, "DejaVu Sans Mono", monospace';
const LOOK_COLOUR = /^#[0-9a-f]{6}$/;
const LOOK_SEL = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/;
const LOOK_FONT = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$/;
const LOOK_SHAPES = ['block', 'bar', 'underline'];
const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed',
    'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
const hexColour = (c) => `#${c.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
const rgbOf = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
// The page's own: what it drew before looks, and draws for a dashboard that sends none.
export const PAGE_LOOK = Object.freeze({
    bg: hexColour(XTERM_COLOURS[1]), fg: hexColour(XTERM_COLOURS[0]), cursor: hexColour(XTERM_COLOURS[2]), sel: '#ffffff4d',
    ansi: XTERM_COLOURS.slice(3).map(hexColour), lh: 100, weight: 400, pad: 4, shape: 'block',
});
export function lookOf(look) {
    if (look === null || typeof look !== 'object') return null;
    const { bg, fg, cursor, sel, ansi, font, size, lh, weight, pad, shape, agent } = look;
    const colour = (c) => typeof c === 'string' && LOOK_COLOUR.test(c);
    const int = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
    if (![bg, fg, cursor].every(colour) || typeof sel !== 'string' || !LOOK_SEL.test(sel)) return null;
    if (!Array.isArray(ansi) || ansi.length !== 16 || !ansi.every(colour)) return null;
    if (font !== undefined && (typeof font !== 'string' || !LOOK_FONT.test(font))) return null;
    if (size !== undefined && !int(size, FONT.min, FONT.max)) return null;
    if (!int(lh, 100, 200) || !int(weight, 100, 900) || !int(pad, 0, 32) || !LOOK_SHAPES.includes(shape)) return null;
    const agentLook = agentLookOf(agent);
    if (agentLook === null) return null;
    return {
        theme: {
            background: bg, foreground: fg, cursor, cursorAccent: bg, selectionBackground: sel,
            ...Object.fromEntries(ANSI_NAMES.map((n, i) => [n, ansi[i]])),
        },
        fontFamily: font === undefined ? LOOK_FONTS : `"${font}", ${LOOK_FONTS}`,
        fontWeight: Math.round(weight / 100) * 100,
        lineHeight: lh / 100,
        cursorStyle: shape,
        size: size ?? null,
        pad,
        colours: [fg, bg, cursor, ...ansi].map(rgbOf),
        agent: agentLook,
    };
}
// The Agent view's own: names and numbers only, so no colour or font of it comes from outside the
// page. Absent, the app's light at the size it was made for.
export const AGENT_LOOK = Object.freeze({ scheme: 'light', size: 14, mono: false });
const AGENT_SCHEMES = ['light', 'dark', 'terminal'];
function agentLookOf(a) {
    if (a === undefined) return AGENT_LOOK;
    if (a === null || typeof a !== 'object' || Object.keys(a).some((k) => !Object.hasOwn(AGENT_LOOK, k))) return null;
    const { scheme, size, mono } = a;
    if (!AGENT_SCHEMES.includes(scheme) || !Number.isInteger(size) || size < 12 || size > 20 || typeof mono !== 'boolean') return null;
    return { scheme, size, mono };
}
// The Files panel in the terminal's colours: its surfaces the background with a little of the
// text's colour in it, and every word at 4.5:1 or better on the palest or darkest of them,
// whatever the theme gives. A colour too close to its ground goes toward the text's, and the
// text's own toward black or white.
const mixed = (a, b, k) => hexColour(rgbOf(a).map((v, i) => Math.round(v + (rgbOf(b)[i] - v) * k)));
const luminance = (h) => {
    const [r, g, b] = rgbOf(h).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export function contrastOf(a, b) {
    const [x, y] = [luminance(a), luminance(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
const legible = (c, toward, ground) => {
    for (let k = 0; k < 1; k += 0.1) {
        const m = mixed(c, toward, k);
        if (contrastOf(m, ground) >= 4.5) return m;
    }
    return toward;
};
export function panelColours({ background: bg, foreground: fg, blue }) {
    const light = contrastOf(bg, '#000000') >= contrastOf(bg, '#ffffff');
    const hover = mixed(bg, fg, 0.1);
    const text = legible(fg, light ? '#000000' : '#ffffff', hover);
    return {
        scheme: light ? 'light' : 'dark', bg, bar: mixed(bg, fg, 0.05), hover, line: mixed(bg, fg, 0.25), text,
        muted: legible(mixed(bg, fg, 0.6), text, hover), off: mixed(bg, fg, 0.4), accent: legible(blue, text, hover),
    };
}
// A change of the grid's measure (font, size, line height, weight, padding) is laid out once the
// look stops changing: a slider dragged would tell the program a size at every step.
export const LOOK_SETTLE_MS = 250;
// A pane that shows the conversation has every step of a divider dragged (Tiling.tsx holds the
// others): the terminal in it is laid out once they stop.
export const RESIZE_SETTLE_MS = 250;

// coloursPayload is tag 14's payload, the tag left out: 19 RGB triples
// (protocol/vectors/wire/terminal-colours.json).
export function coloursPayload(colours) {
    const b = new Uint8Array(19 * 3);
    colours.forEach((c, i) => b.set(c, 3 * i));
    return b;
}

// The engine keeps the terminal's screen and history itself and sends them as snapshots: the
// history is then xterm's own scrollback, and tmux's extras (tags 5 and 6) are not used.
export function synSnapshot(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.snapshot === true;
    } catch (e) {
        return false;
    }
}

export function snapshotSends(tag) {
    return tag === TAG_STDIN || tag === TAG_RESIZE || tag === TAG_COLOURS;
}

// Must match wire/termsnapshot.go and protocol/vectors/wire/terminal-snapshot.json.
export const SNAPSHOT = Object.freeze({ begin: 1, chunk: 2, end: 3, head: 2, maxChunk: 32768 });

export function snapshotMessage(p) {
    if (p.byteLength < SNAPSHOT.head || p.byteLength > SNAPSHOT.maxChunk || p[0] !== TAG_SNAPSHOT) return null;
    const op = p[1];
    const text = p.subarray(SNAPSHOT.head);
    if (op === SNAPSHOT.chunk ? text.byteLength === 0 : text.byteLength !== 0 || (op !== SNAPSHOT.begin && op !== SNAPSHOT.end)) return null;
    return { op, text };
}

// What a snapshot stream does with one DAT, open being whether a begin has had no end yet. Output
// between the two is dropped: it would be drawn into a screen it was not written for. 'other' is
// any other tag.
export function snapshotStep(open, p) {
    if (p.byteLength === 0) return 'drop';
    if (p[0] === TAG_STDOUT || p[0] === TAG_STDERR) return open || p.byteLength < 2 ? 'drop' : 'output';
    if (p[0] !== TAG_SNAPSHOT) return 'other';
    const m = snapshotMessage(p);
    if (m === null) return 'drop';
    if (m.op === SNAPSHOT.begin) return 'begin';
    if (!open) return 'drop';
    return m.op === SNAPSHOT.chunk ? 'chunk' : 'end';
}

// CAN ends whatever sequence the output was cut in, RIS empties the screens, the scrollback and
// the modes. xterm keeps across RIS a hidden cursor and the colours a program set (OSC 4, 10, 11,
// 12), which no terminal the snapshot was written for does: text set to the background's colour
// would stay unreadable through every later snapshot.
export const SNAPSHOT_COLOURS = '\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07';
export const SNAPSHOT_RESET = `\x18\x1bc\x1b[?25h${SNAPSHOT_COLOURS}`;
// A sequence a snapshot leaves open does not go on into the output after it, where it would count
// as the program's live output.
export const SNAPSHOT_END = '\x18';

// A snapshot that replaces a screen already drawn (the engine skipped output a slow browser
// could not keep up with) is gathered whole and drawn at once inside synchronized output, so
// the old screen stays until the new one is complete: nothing flickers, and on a slow link no
// half-drawn screen shows while the rest arrives, and a terminal that shows its screen is never
// put in the loading state. gatherMax bounds what is gathered: a whole snapshot of a full
// scrollback is far under it. Only one larger is drawn as a first snapshot is, with the grid
// hidden. The frame turns synchronized output on only for this: a program's own is never
// honoured.
export const RESYNC = Object.freeze({ gatherMax: 8 << 20, syncOn: '\x1b[?2026h', syncOff: '\x1b[?2026l' });

// While the person has scrolled up in the history, a snapshot that would replace it waits, with
// everything after it, until they are back at the bottom: their place and selection stay. What
// waits is credited at this pace, so the engine keeps sending, the stream is never taken for one
// that stopped, and the engine, finding the frame slow, sends a newer snapshot that replaces what
// waits rather than every byte. What waits is bounded by max: past it, it is drawn, and the place
// is lost. Output that large has as a rule pushed the place out of xterm's 5000 rows anyway. A
// selection at the bottom is kept the same way, for selectionMs at the most each time.
export const HOLD = Object.freeze({ rate: 128 << 10, tick: 100, max: 4 << 20, selectionMs: 10000 });

// Every piece of a snapshot stream that xterm is handed something for is counted against the
// stream's window until xterm has parsed it: a begin and an end are two bytes each, and each
// queues a reset.
export function snapshotCredit(piece) {
    return piece === 'begin' || piece === 'chunk' || piece === 'end' || piece === 'output';
}

// xterm's reset makes new screens and leaves the old ones' markers alive, and with them every
// link (OSC 8) the old screens held: a program that prints links and resets would grow the page
// without end. Not public: read from the pinned file's fields (its node test checks them).
export function dropMarkers(term) {
    const set = term?._core?.buffers;
    for (const b of [set?.normal, set?.alt]) {
        if (typeof b?.clearAllMarkers === 'function') b.clearAllMarkers();
    }
}

// xterm's reset empties what its DOM renderer has drawn, and lets the selection go, which draws the
// rows: both at once, inside synchronized output too, so a snapshot that takes more than a frame to
// parse showed blank or half drawn. Until what this returns is called, the drawn screen stays. Not
// public: read from the pinned file's fields (its node test checks them).
export function keepDrawn(term) {
    const renderer = term?._core?._renderService?._renderer?.value;
    if (typeof renderer?.clear !== 'function' || typeof renderer.renderRows !== 'function') return () => {};
    renderer.clear = () => {};
    renderer.renderRows = () => {};
    return () => {
        delete renderer.clear;
        delete renderer.renderRows;
    };
}

// xterm hands its answers to a program's queries to onData while it parses the output that asked,
// and the user's keys, pastes and mouse reports from events, never while it parses. So what comes
// while the parser runs is an answer, and the parser is handed the very object that was written,
// so an answer belongs to the bytes that asked and to the stream they came on, whatever stream is
// open by then. Only bytes marked answerable are answered, and only into their own stream. The
// parser's entry is not public: read from the pinned file's field (its node test checks the
// name). That the wrap is in place proves nothing about a build that calls its parser another
// way, so ok is true only once a query fed to the terminal has been seen parsed and answered
// under the watch: until then, and where that fails, nothing can be told apart. done says the
// check is over, its reset made, whatever it found: a stream is opened only then, so the check
// never shares the terminal with a stream's output.
export class ParseWatch {
    constructor(term) {
        this.depth = 0;
        this.chunk = null;
        this.owners = new WeakMap();
        this.ok = false;
        this.done = true;
        this.checked = Promise.resolve(false);
        const handler = term?._core?._inputHandler;
        if (typeof handler?.parse !== 'function') return;
        const parse = handler.parse;
        const watch = this;
        const watched = function (...args) {
            const outer = watch.chunk;
            watch.depth++;
            watch.chunk = args[0];
            try {
                return parse.apply(this, args);
            } finally {
                watch.depth--;
                watch.chunk = outer;
            }
        };
        try {
            handler.parse = watched;
        } catch (e) {
            return;
        }
        if (handler.parse !== watched) return;
        this.done = false;
        this.checked = this.check(term);
    }

    // A status report asks for nothing and draws nothing; the reset after it leaves the terminal
    // as it was made. Run before any stream exists, so the answer has nowhere to go.
    check(term) {
        return new Promise((done) => {
            const probe = new TextEncoder().encode('\x1b[5n');
            let seen = false;
            let sub = null;
            try {
                sub = term.onData((d) => {
                    if (this.depth > 0 && this.chunk === probe && d === '\x1b[0n') seen = true;
                });
                term.write(probe, () => {
                    sub.dispose();
                    term.reset();
                    this.ok = seen;
                    this.done = true;
                    done(seen);
                });
            } catch (e) {
                sub?.dispose();
                this.done = true;
                done(false);
            }
        });
    }

    get parsing() {
        return this.depth > 0;
    }

    // owner: the stream the bytes came on.
    answerable(chunk, owner) {
        if (typeof chunk === 'object' && chunk !== null && typeof owner === 'object' && owner !== null) this.owners.set(chunk, owner);
    }

    // The stream whose bytes xterm is answering now, or null where what it emits is no answer
    // that may be sent.
    get answering() {
        if (this.depth === 0 || typeof this.chunk !== 'object' || this.chunk === null) return null;
        return this.owners.get(this.chunk) ?? null;
    }
}

// Must match wire/termnotice.go and protocol/vectors/wire/terminal-notice.json. A notice shows
// for showFor, and the next one no sooner than gap after it went: a notice is up at most half the
// time, and what is shown changes at most once in showFor + gap.
export const NOTICE = Object.freeze({ maxItems: 8, maxName: 160, nameChars: 40, marks: 2, showFor: 5000, gap: 5000, nameMin: 48 });
const NOTICE_NAMED = new Map([[1, 'joined (can type)'], [2, 'joined (viewing)'], [3, 'now viewing'], [4, 'left'], [5, 'left (could type)']]);
const NOTICE_COUNTED = new Map([[7, 'more left'], [8, 'more viewing']]);
// Kinds that say one fixed thing, with nothing from the stream in it: the whole line, and the
// short form for where the line is said without names.
const NOTICE_FIXED = new Map([
    [6, ['program copy paused', 'copy paused']],
    [9, ['output held until a program finishes a long sequence', 'output held']],
    [10, ['this terminal was lost', 'terminal lost']],
    [11, ['this window\'s size is not the terminal\'s', 'size not applied']],
]);

// One bad item and the whole DAT is no notice: half a line could say the opposite of the whole.
export function noticeMessage(p) {
    if (p.byteLength < 2 || p[0] !== TAG_NOTICE || p[1] === 0 || p[1] > NOTICE.maxItems) return null;
    const items = [];
    let at = 2;
    for (let i = 0; i < p[1]; i++) {
        if (p.byteLength < at + 2 || p.byteLength < at + 2 + p[at + 1]) return null;
        const kind = p[at];
        const arg = p.subarray(at + 2, at + 2 + p[at + 1]);
        at += 2 + arg.byteLength;
        if (NOTICE_NAMED.has(kind)) {
            if (arg.byteLength === 0 || arg.byteLength > NOTICE.maxName || arg.some((c) => c < 0x20 || c === 0x7f)) return null;
            try {
                items.push({ kind, name: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(arg) });
            } catch (e) {
                return null;
            }
        } else if (NOTICE_COUNTED.has(kind)) {
            const count = arg.byteLength === 2 ? arg[0] | (arg[1] << 8) : 0;
            if (count === 0) return null;
            items.push({ kind, count });
        } else if (NOTICE_FIXED.has(kind) && arg.byteLength === 0) {
            items.push({ kind });
        } else {
            return null;
        }
    }
    return at === p.byteLength ? items : null;
}

// A name is whatever a guest's account says. What stays: letters, decimal digits, at most
// NOTICE.marks combining marks after a letter or digit, the space, and - . _ @ +. Of the modifier
// letters only those that are ordinary parts of names in their scripts stay (the iteration,
// length and voicing marks of Japanese, Thai, Lao, Khmer and others, the Arabic tatweel); the
// spacing modifiers, which draw as quotes and accents, do not. That keeps markup, controls, separators
// and the plainest lookalikes out, and stops marks stacking over the lines around. It does not
// make a name free of everything that draws like a quote or a bar: letters of many scripts do.
// What tells a name from the frame's words is the page, which draws each name in a box of its
// own. '' is no name.
const NAME_LETTER = /[\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{Nd}\u3005\u309d\u309e\u30fc-\u30fe\uff70\uff9e\uff9f\u0e46\u0ec6\u17d7\u0640\ua015\ua9cf\ua9e6\uaa70]/u;
const NAME_NOT = /[\u115f\u1160\u3164\uffa0\u01c0-\u01c3\ua78b\ua78c\u0149]/;
const NAME_MARK = /[\p{Mn}\p{Mc}]/u;
const NAME_PUNCTUATION = ' -._@+';
export function noticeName(raw) {
    let kept = '';
    let marks = -1;
    // Decomposed, so an accent counts as a mark however the name spells it.
    for (const ch of sanitizeText(String(raw), 4 * NOTICE.maxName).normalize('NFD')) {
        if (NAME_LETTER.test(ch) && !NAME_NOT.test(ch)) {
            kept += ch;
            marks = 0;
        } else if (NAME_MARK.test(ch)) {
            if (marks < 0 || marks >= NOTICE.marks) continue;
            kept += ch;
            marks++;
        } else if (NAME_PUNCTUATION.includes(ch)) {
            kept += ch;
            marks = -1;
        }
    }
    const clean = kept.normalize('NFC').replace(/ +/g, ' ').trim();
    if (!NAME_LETTER.test(clean)) return '';
    const chars = [...clean];
    return chars.length > NOTICE.nameChars ? `${chars.slice(0, NOTICE.nameChars).join('').trimEnd()}\u2026` : clean;
}

// The line in pieces: the words are this frame's own, and only a cleaned name and a number come
// from the stream. A name is a piece of its own, which the page draws in a box of its own: where
// a name starts and ends is the box, whatever the name looks like.
export function noticeParts(items) {
    const parts = [];
    for (const it of items) {
        if (parts.length > 0) parts.push({ t: ', ', name: false });
        if (NOTICE_NAMED.has(it.kind)) {
            const name = noticeName(it.name);
            parts.push(name === '' ? { t: 'someone', name: false } : { t: name, name: true });
            parts.push({ t: ` ${NOTICE_NAMED.get(it.kind)}`, name: false });
        } else if (NOTICE_COUNTED.has(it.kind)) {
            parts.push({ t: `${it.count} ${NOTICE_COUNTED.get(it.kind)}`, name: false });
        } else {
            parts.push({ t: NOTICE_FIXED.get(it.kind)?.[0] ?? '', name: false });
        }
    }
    if (parts.length > 0 && !parts[0].name) parts[0].t = parts[0].t.charAt(0).toUpperCase() + parts[0].t.slice(1);
    return parts;
}

export function noticeText(items) {
    return noticeParts(items).map((p) => p.t).join('');
}

// The same notice with no names, for where the whole line does not fit: how many joined, left
// and are now viewing, in the frame's words alone. Nothing of it can be cut mid-item.
export function noticeSummary(items) {
    let joined = 0;
    let left = 0;
    let viewing = 0;
    const fixed = [];
    for (const it of items) {
        if (it.kind === 1 || it.kind === 2) joined++;
        else if (it.kind === 4 || it.kind === 5) left++;
        else if (it.kind === 3) viewing++;
        else if (it.kind === 7) left += it.count;
        else if (it.kind === 8) viewing += it.count;
        else if (NOTICE_FIXED.has(it.kind) && !fixed.includes(NOTICE_FIXED.get(it.kind)[1])) fixed.push(NOTICE_FIXED.get(it.kind)[1]);
    }
    const said = [];
    if (joined > 0) said.push(`${joined} joined`);
    if (left > 0) said.push(`${left} left`);
    if (viewing > 0) said.push(`${viewing} now viewing`);
    said.push(...fixed);
    if (said.length > 0 && said[0] === 'copy paused') said[0] = 'program copy paused';
    const line = said.join(', ');
    return [{ t: line.charAt(0).toUpperCase() + line.slice(1), name: false }];
}
// Where even that does not fit.
export const NOTICE_SHORT = Object.freeze([Object.freeze({ t: 'Sharing changed', name: false })]);

// How long a notice that arrives at `now` waits, the last one having been shown at `lastAt`.
export function noticeDelay(lastAt, now) {
    return Math.max(0, lastAt + NOTICE.showFor + NOTICE.gap - now);
}

export function sessionMode(session) {
    return session !== null && typeof session === 'object' && session.mode === 'view' ? 'view' : 'control';
}

// One input event as the stream's DAT frames. xterm hands over a paste whole, whatever its size,
// and a frame holds less than 64 KiB: so pieces, each within what the app path sends at a time,
// and each with the tag, since the engine reads every payload's first byte as one. Only stdin
// is ever long, and the engine writes its bytes to the shell as they come, so a piece may end
// inside a character or an escape sequence. Queued as one batch, nothing else comes between them.
export function taggedFrames(tag, bytes) {
    const room = SWSP_CHUNK_SIZE - 1;
    const frames = [];
    for (let off = 0; off < bytes.length || off === 0; off += room) {
        const piece = bytes.subarray(off, off + room);
        const buf = new Uint8Array(1 + piece.length);
        buf[0] = tag;
        buf.set(piece, 1);
        frames.push([FLAG_DAT, buf]);
    }
    return frames;
}

// Tag 4's payload: cols u16, rows u16.
export function resizePayload(cols, rows) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint16(0, cols, true);
    new DataView(b.buffer).setUint16(2, rows, true);
    return b;
}

export function viewSends(tag) {
    return tag === TAG_HISTORY;
}

const cells = (n) => Number.isInteger(n) && n >= 2 && n <= 1000;

export function synSize(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        if (v === null || typeof v !== 'object' || !cells(v.cols) || !cells(v.rows)) return null;
        return { cols: v.cols, rows: v.rows };
    } catch (e) {
        return null;
    }
}

// Must match wire/termsize.go and protocol/vectors/wire/terminal-size.json.
export function sizeMessage(p) {
    if (p.byteLength !== 5 || p[0] !== TAG_SIZE) return null;
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const cols = v.getUint16(1, true);
    const rows = v.getUint16(3, true);
    return cells(cols) && cells(rows) ? { cols, rows } : null;
}

export function viewSizeMessage(cid, size) {
    if (typeof cid !== 'string' || size === null || typeof size !== 'object' || !cells(size.cols) || !cells(size.rows)) return null;
    return { v: 1, t: 'view_size', cid, cols: size.cols, rows: size.rows };
}

// Nothing the engine said is carried.
export function streamEndMessage(cid, opened) {
    if (typeof cid !== 'string') return null;
    return { v: 1, t: 'stream_end', cid, reason: opened === true ? 'ended' : 'refused' };
}

// The engine sends one every 250 ms at most, so only a flood or two bunched by the network wait;
// nothing is reordered.
export const VIEW_SIZE_GAP = 100;

// Bounds what a hostile engine can hold in the tab; past it, output is drawn as it comes.
export const VIEW_SIZE_HELD_MAX = 256;

export class SizeHold {
    constructor(deliver, { gap = VIEW_SIZE_GAP, max = VIEW_SIZE_HELD_MAX, now = () => performance.now(),
        setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t) } = {}) {
        this.deliver = deliver;
        this.gap = gap;
        this.max = max;
        this.now = now;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.at = -Infinity;
        this.held = null;
        this.timer = 0;
    }

    sized() {
        this.at = this.now();
    }

    take(f, size) {
        if (this.held !== null) {
            this.held.push(f);
            if (this.held.length > this.max) this.release();
            return;
        }
        if (size && this.now() - this.at < this.gap) {
            this.held = [f];
            this.timer = this.setTimer(() => this.release(), Math.max(0, this.at + this.gap - this.now()));
            return;
        }
        this.deliver(f);
    }

    release() {
        this.clearTimer(this.timer);
        this.timer = 0;
        const q = this.held;
        this.held = null;
        if (q === null) return;
        for (const g of q) {
            if (this.deliver(g) === false) return;
        }
    }

    drop() {
        this.held = null;
        this.clearTimer(this.timer);
        this.timer = 0;
    }
}

export const VIEW_FONT_MIN = 4;

export function fitFont(fits, lo, hi) {
    const n = Math.round((hi - lo) * 2);
    if (n < 0 || !fits(lo)) return null;
    let a = 0;
    let b = n;
    while (a < b) {
        const mid = Math.ceil((a + b) / 2);
        if (fits(lo + mid / 2)) a = mid;
        else b = mid - 1;
    }
    return lo + a / 2;
}

// A wide character's second cell is ['', 0] and belongs to it.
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

export function before(p, q) {
    return p[1] < q[1] || (p[1] === q[1] && p[0] < q[0]);
}

export function selectRange(a, b, cols) {
    const [s, e] = before(b, a) ? [b, a] : [a, b];
    return { col: s[0], row: s[1], length: (e[1] - s[1]) * cols + e[0] - s[0] + 1 };
}

// xterm sends a bare CR for Enter, Shift+Enter and Ctrl+Enter alike, so Shift+Enter sends ESC CR,
// which tmux
// passes as M-Enter (a CSI u form is dropped unless the pane asked for extended keys). Alt+arrow
// sends Ctrl's
// word moves, as xterm 5.5 did: line editors do not bind xterm 6's ESC[1;3D. Not during an IME
// composition.
export function keyBytes(e, mac = false) {
    if (e.isComposing) return null;
    if (e.keyCode === 13) return e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey ? '\x1b\r' : null;
    if (!e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) return null;
    switch (e.keyCode) {
        case 37: return mac ? '\x1bb' : '\x1b[1;5D';
        case 39: return mac ? '\x1bf' : '\x1b[1;5C';
        case 38: return mac ? null : '\x1b[1;5A';
        case 40: return mac ? null : '\x1b[1;5B';
        default: return null;
    }
}

// The paste keys are left to the browser's paste event (cleanPaste), never sent as ^V or Insert.
export function viewKeyBytes(e, appCursor, mac = false) {
    if (e.isComposing || e.metaKey) return null;
    if (clipboardKey(e, { mac, selection: false }) === 'paste' || (e.shiftKey && !e.ctrlKey && !e.altKey && e.key === 'Insert')) return null;
    const esc = e.altKey ? '\x1b' : '';
    if ([...e.key].length === 1 && !e.ctrlKey) return esc + e.key;
    if (e.ctrlKey) {
        const c = e.shiftKey && /^[a-zA-Z]$/.test(e.key) ? null : ctrlByte(e.key);
        return c === null ? null : esc + c;
    }
    const arrow = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D' }[e.key];
    if (arrow) return esc + (appCursor ? '\x1bO' : '\x1b[') + arrow;
    const keys = {
        Enter: e.shiftKey ? '\x1b\r' : '\r', Backspace: '\x7f', Tab: e.shiftKey ? '\x1b[Z' : '\t', Escape: '\x1b',
        Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~', Insert: '\x1b[2~', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
    };
    return e.key in keys ? esc + keys[e.key] : null;
}

export function menuToApp(mode, e) {
    return mode !== 'none' && !e.shiftKey;
}

// autoMin 7: the floor of legible on a 2x-3x phone screen; 80 columns on an iPhone's 390 px need
// about 7.5.
export const FONT = Object.freeze({ desktop: 14, autoMin: 7, min: 6, max: 28, cols: 80 });

export function clampFont(size) {
    if (typeof size !== 'number' || !Number.isFinite(size)) return null;
    return Math.min(FONT.max, Math.max(FONT.min, Math.round(size * 2) / 2));
}

// Storage is untrusted: only a value clampFont keeps as it is.
export function storedFont(raw) {
    if (typeof raw !== 'string' || !/^\d{1,2}(\.5)?$/.test(raw)) return null;
    const n = Number(raw);
    return clampFont(n) === n ? n : null;
}

export function autoFont(colsAt, most = FONT.desktop) {
    let lo = 0;
    let hi = (Math.max(most, FONT.autoMin) - FONT.autoMin) * 2;
    if (colsAt(FONT.autoMin) < FONT.cols) return FONT.autoMin;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (colsAt(FONT.autoMin + mid / 2) >= FONT.cols) lo = mid;
        else hi = mid - 1;
    }
    return FONT.autoMin + lo / 2;
}

export function pinchFont(start, d0, d) {
    if (!(d0 > 0) || !(d > 0)) return clampFont(start);
    return clampFont(start * d / d0);
}

export function gestureAxis(dx, dy, slop = 10) {
    if (Math.hypot(dx, dy) < slop) return null;
    return Math.abs(dy) >= Math.abs(dx) ? 'y' : 'x';
}

// steps > 0 is the finger moving down, which brings older lines into view (a wheel up).
export function dragSteps(carry, dy, row) {
    const total = carry + dy;
    if (!(row > 0)) return { steps: 0, carry: 0 };
    const steps = Math.trunc(total / row);
    return { steps, carry: total - steps * row };
}

export const MOMENTUM = Object.freeze({ friction: 0.995, min: 0.05, start: 0.3, window: 100 });

// Shorter than iOS's and Android's own long press (about 500 ms), so the selection comes first.
export const LONG_PRESS = 450;

// 'system' when the platform took the press (the field has the focus, or the touch was cancelled):
// its menu
// is up, so nothing opens here.
export function blankPress({ layer, cancelled, focused }) {
    return layer && (cancelled || focused) ? 'system' : 'bar';
}

// Typed, a newline in such text would run what precedes it; as a paste it is cleaned and bracketed.
export function insertAsPaste(text) {
    // eslint-disable-next-line no-control-regex
    return [...text].length > 1 || /[\x00-\x1f\x7f-\x9f]/.test(text);
}

export const SCROLL_WAIT = 150;

export function momentum(v, dt) {
    const k = Math.pow(MOMENTUM.friction, dt);
    // The integral of v·k^t over dt: travel matches the decay exactly.
    const dy = v * (k - 1) / Math.log(MOMENTUM.friction);
    return { dy, v: v * k };
}

// The platform's input time, not the handling time: a busy page runs touch events late, and a
// flick's speed
// is the finger's. now where the timeStamp is on another clock.
export function eventTime(timeStamp, now) {
    return Number.isFinite(timeStamp) && timeStamp > 0 && timeStamp <= now && now - timeStamp < 10000 ? timeStamp : now;
}

export function releaseVelocity(samples, now) {
    const recent = samples.filter(([t]) => now - t <= MOMENTUM.window);
    if (recent.length < 2) return 0;
    const [t0, y0] = recent[0];
    const [t1, y1] = recent[recent.length - 1];
    return t1 > t0 ? (y1 - y0) / (t1 - t0) : 0;
}

// On a snapshot stream no screen is tmux's: the history is xterm's own scrollback.
export function dragRoute(mouseTrackingMode, bufferType, snapshot = false) {
    return !snapshot && mouseTrackingMode === 'none' && bufferType === 'alternate' ? 'tmux' : 'wheel';
}

// Must match wire/termhistory.go and protocol/vectors/wire/terminal-history.json.
export const HISTORY = Object.freeze({
    open: 1, page: 2, close: 3,
    alt: 1, unavailable: 2, gone: 4, cut: 8,
    maxPage: 1000, maxAnswer: 32768, head: 17,
    openWait: 3000,
});

export function historyRequest(op, snap, from, lines) {
    const b = new Uint8Array(12);
    const v = new DataView(b.buffer);
    b[0] = TAG_HISTORY;
    b[1] = op;
    v.setUint32(2, snap, true);
    v.setUint32(6, from, true);
    v.setUint16(10, lines, true);
    return b;
}

export function historyAnswer(p) {
    if (p.byteLength < HISTORY.head || p.byteLength > HISTORY.maxAnswer || p[0] !== TAG_HISTORY) return null;
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const a = {
        op: p[1], snap: v.getUint32(2, true), total: v.getUint32(6, true), from: v.getUint32(10, true),
        count: v.getUint16(14, true), flags: p[16], text: p.subarray(HISTORY.head),
    };
    const none = (a.flags & (HISTORY.alt | HISTORY.unavailable | HISTORY.gone)) !== 0;
    let ends = 0;
    for (const c of a.text) if (c === 10) ends++;
    const bad = (a.op !== HISTORY.open && a.op !== HISTORY.page) || (a.flags & ~15) !== 0
        || (none && (a.count !== 0 || a.text.length !== 0 || a.snap !== 0 || a.total !== 0 || a.from !== 0))
        || (!none && a.snap === 0) || a.from + a.count > a.total || ends !== a.count
        || (a.text.length > 0 && a.text[a.text.length - 1] !== 10);
    return bad ? null : a;
}

const unseen = new RegExp(UNSEEN.source);

export const PLAIN = Object.freeze({});

export function applySgr(st, params) {
    const ps = params === '' ? ['0'] : params.split(';');
    const out = { ...st };
    const hex = (n) => Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, '0');
    // 38;5;n, 38;2;r;g;b, or one parameter 38:5:n, 38:2::r:g:b (38:2:r:g:b).
    const colour = (i) => {
        let sub = ps[i].split(':').slice(1);
        let used = 0;
        if (sub.length === 0) {
            const k = ps[i + 1] === '5' ? 2 : ps[i + 1] === '2' ? 4 : 0;
            sub = ps.slice(i + 1, i + 1 + k);
            used = sub.length;
        }
        let c;
        if (sub[0] === '5' && sub.length >= 2) c = Math.max(0, Math.min(255, Number(sub[1]) | 0));
        if (sub[0] === '2' && sub.length >= 4) {
            const rgb = sub.length >= 5 ? sub.slice(2, 5) : sub.slice(1, 4);
            c = `#${rgb.map((x) => hex(Number(x))).join('')}`;
        }
        return { c, used };
    };
    const flags = { 1: 'b', 2: 'd', 3: 'i', 4: 'u', 7: 'r', 8: 'h', 9: 's', 21: 'u', 53: 'o' };
    const clears = { 22: ['b', 'd'], 23: ['i'], 24: ['u'], 27: ['r'], 28: ['h'], 29: ['s'], 55: ['o'] };
    for (let i = 0; i < ps.length; i++) {
        const n = Number(ps[i].split(':')[0] || '0');
        if (!Number.isInteger(n)) continue;
        if (n === 0) {
            for (const k of Object.keys(out)) delete out[k];
        } else if (flags[n]) {
            out[flags[n]] = true;
        } else if (clears[n]) {
            for (const k of clears[n]) delete out[k];
        } else if (n >= 30 && n <= 37) {
            out.fg = n - 30;
        } else if (n >= 90 && n <= 97) {
            out.fg = n - 82;
        } else if (n >= 40 && n <= 47) {
            out.bg = n - 40;
        } else if (n >= 100 && n <= 107) {
            out.bg = n - 92;
        } else if (n === 38 || n === 48 || n === 58) {
            const { c, used } = colour(i);
            i += used;
            const k = n === 38 ? 'fg' : n === 48 ? 'bg' : 'ul';
            if (c === undefined) delete out[k];
            else out[k] = c;
        } else if (n === 39) {
            delete out.fg;
        } else if (n === 49) {
            delete out.bg;
        } else if (n === 59) {
            delete out.ul;
        }
    }
    return Object.freeze(out);
}

// Only SGR is read: every other sequence, control and UNSEEN is dropped and the text is rendered
// only as
// text, so nothing in the history acts or reorders. Trailing blank cells are trimmed: -J keeps
// them, and
// they would wrap into an empty row.
export function historyLines(s) {
    const lines = [];
    let runs = [];
    let cur = '';
    let st = PLAIN;
    const flush = () => {
        if (cur !== '') runs.push({ text: cur, sgr: st });
        cur = '';
    };
    const end = () => {
        flush();
        while (runs.length > 0) {
            const r = runs[runs.length - 1];
            if (r.sgr.bg !== undefined || r.sgr.r || r.sgr.u || r.sgr.s || r.sgr.o) break;
            const t = r.text.replace(/ +$/, '');
            if (t !== '') {
                runs[runs.length - 1] = { text: t, sgr: r.sgr };
                break;
            }
            runs.pop();
        }
        lines.push(runs);
        runs = [];
    };
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c === 0x1b) {
            const n = s[i + 1];
            if (n === '[') {
                let j = i + 2;
                while (j < s.length && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f) j++;
                while (j < s.length && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++;
                if (j < s.length && s[j] === 'm' && /^[0-9;:]*$/.test(s.slice(i + 2, j))) {
                    flush();
                    st = applySgr(st, s.slice(i + 2, j));
                }
                i = s[j] === '\n' ? j - 1 : j;
            } else if (n === ']' || n === 'P' || n === '_' || n === '^' || n === 'X') {
                let j = i + 2;
                while (j < s.length && s[j] !== '\x07' && s[j] !== '\n' && !(s[j] === '\x1b' && s[j + 1] === '\\')) j++;
                i = s[j] === '\x1b' ? j + 1 : s[j] === '\n' ? j - 1 : j;
            } else if (n !== '\n') {
                i += 1;
            }
            continue;
        }
        if (c === 10) {
            end();
            continue;
        }
        if (c === 9) {
            cur += ' ';
            continue;
        }
        if (c < 0x20 || c === 0x7f || (c >= 0x80 && c < 0xa0)) continue;
        if (c >= 0x61c && unseen.test(s[i])) continue;
        cur += s[i];
    }
    if (cur !== '' || runs.length > 0) end();
    return lines;
}

export const PALETTE = Object.freeze((() => {
    const p = ['#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf',
        '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec'];
    const v = [0, 95, 135, 175, 215, 255];
    const h = (n) => n.toString(16).padStart(2, '0');
    for (let i = 0; i < 216; i++) p.push(`#${h(v[Math.floor(i / 36)])}${h(v[Math.floor(i / 6) % 6])}${h(v[i % 6])}`);
    for (let i = 0; i < 24; i++) p.push(`#${h(8 + 10 * i).repeat(3)}`);
    return p;
})());

export function sgrStyle(sgr, fg = '#ffffff', bg = '#000000') {
    const pick = (c, bold) => (c === undefined ? undefined
        : typeof c === 'string' ? c : PALETTE[bold && c < 8 ? c + 8 : c]);
    let f = pick(sgr.fg, sgr.b) ?? fg;
    let b = pick(sgr.bg, false);
    if (sgr.r) [f, b] = [b ?? bg, f];
    const css = {};
    if (f !== fg) css.color = f;
    if (b !== undefined) css.backgroundColor = b;
    if (sgr.h) css.color = 'transparent';
    if (sgr.b) css.fontWeight = 'bold';
    if (sgr.i) css.fontStyle = 'italic';
    if (sgr.d) css.opacity = '0.5';
    const deco = [sgr.u && 'underline', sgr.s && 'line-through', sgr.o && 'overline'].filter(Boolean);
    if (deco.length > 0) css.textDecorationLine = deco.join(' ');
    if (sgr.u && sgr.ul !== undefined) css.textDecorationColor = pick(sgr.ul, false);
    return css;
}

export function wideChar(cp) {
    return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0x33ff)
        || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xa000 && cp <= 0xa4cf)
        || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f)
        || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f)
        || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd);
}

export function scrollPayload(lines) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setInt16(0, Math.max(-32768, Math.min(32767, Math.trunc(lines))), true);
    return b;
}

export const GPU = Object.freeze({ releaseAfter: 5000, maxLosses: 3 });

// A context taken back because too many are open is not asked for again at once: that would take
// another frame's.
export class RendererChoice {
    constructor({ releaseAfter = GPU.releaseAfter, maxLosses = GPU.maxLosses } = {}) {
        this.releaseAfter = releaseAfter;
        this.maxLosses = maxLosses;
        this.unsupported = false;
        this.losses = 0;
        this.lostThisShow = false;
        this.visible = null;
        this.hiddenAt = 0;
    }

    shown(on, now) {
        if (on === this.visible) return;
        if (on && this.visible === false) this.lostThisShow = false;
        if (!on) this.hiddenAt = now;
        this.visible = on;
    }

    failed() {
        this.unsupported = true;
    }

    lost() {
        this.losses++;
        this.lostThisShow = true;
    }

    want(current, now) {
        if (this.unsupported || this.losses >= this.maxLosses || this.lostThisShow) return 'dom';
        if (this.visible) return 'webgl';
        return current === 'webgl' && now - this.hiddenAt < this.releaseAfter ? 'webgl' : 'dom';
    }

    wait(current, now) {
        if (this.visible || current !== 'webgl') return null;
        return Math.max(0, this.hiddenAt + this.releaseAfter - now);
    }
}

// WebGL on a CPU renderer competes with xterm's parser and is slower than the DOM.
export const SOFTWARE_GL = Object.freeze(['swiftshader', 'llvmpipe', 'softpipe', 'software', 'microsoft basic render']);

// WebKit names every GL "Apple GPU": real on an Apple device, a mask elsewhere (WebKitGTK, WPE),
// taken as software.
export function softwareGl(name, apple = true) {
    if (typeof name !== 'string') return false;
    const n = name.toLowerCase();
    if (n.trim() === 'apple gpu' && !apple) return true;
    return SOFTWARE_GL.some((s) => n.includes(s));
}

// The platform first: a user agent may be set to anything (Safari's own on Linux). iPadOS says
// MacIntel.
export function appleDevice(platform, userAgent) {
    if (platform) return /Mac|iPhone|iPad|iPod/.test(String(platform));
    return /\b(Macintosh|iPhone|iPad|iPod)\b/.test(String(userAgent || ''));
}

export const SLOW_GPU = Object.freeze({
    window: 1000, windows: 3, backlog: 64 * 1024, parseFloor: 2 * 1024 * 1024, frameBound: 100,
    // The atlas never shrinks (clearTextureAtlas keeps its pages) and can grow to gigabytes, so
    // past this area
    // the addon is replaced by a new one, which starts from one page.
    atlasArea: 4 * 1024 * 1024,
});

export class SlowGpu {
    constructor(o = SLOW_GPU) {
        this.o = o;
        this.run = 0;
        this.slow = false;
    }

    window({ ms, parsed, pending, arrived, frame }) {
        if (this.slow) return true;
        const behind = pending >= this.o.backlog && parsed < (this.o.parseFloor * ms) / 1000;
        const choppy = arrived > 0 && frame !== null && frame > this.o.frameBound;
        this.run = behind || choppy ? this.run + 1 : 0;
        if (this.run >= this.o.windows) this.slow = true;
        return this.slow;
    }

    reset() {
        this.run = 0;
    }
}

// Output counts once xterm has parsed it, so a terminal that cannot keep up stops the engine's
// pump.
// The whole payload, tag included, as SwspChannel.onArrived counted it.
export function outputCredit(payload) {
    const b = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    return { bytes: b.byteLength, onParse: b.byteLength > 1 && (b[0] === TAG_STDOUT || b[0] === TAG_STDERR) };
}

// Whole-trip speed figures, taken in this page and kept in its memory only: durations, never a
// key or anything shown, and nothing is sent but to the dashboard when it asks (timings_ask).
// Each ends at the first animation frame after the renderer drew: what the page can see. They
// cannot see the display's own delay from that frame to light, nor tell an echo from other
// output: the first output after a key is taken as its echo. So only a key typed at rest counts:
// no output for TRIP.rest before it, and no other key outstanding, or a flood's next piece would
// pass for the echo.
//   key   from the key's keydown or beforeinput event to the first animation frame after the
//         output that followed it was drawn
//   open  from the document's start (performance.timeOrigin, a navigation's start) to the
//         first animation frame after its first screen from the machine was drawn; once a page,
//         and only if the page stayed shown
//   back  from the page shown again (visible, or its frame in sight again) to the first
//         animation frame after it was drawn; or, where nothing needed drawing within
//         TRIP.shownQuiet, the first animation frame after it was shown. From a reconnect's
//         start (D's prepare) to the first animation frame after the new stream's first output
//         was drawn.
// And the page's own opening, once, in four steps that add up to it: page and files (the
// document's start to its ready), permit and signalling (to the host's offer, the last one before
// the session), connection (to the session's handshake), first screen (to the first animation
// frame after its first screen was drawn, only if the page stayed shown).
export const TRIP = Object.freeze({ keep: 256, rest: 150, keyEvent: 100, keyGive: 2000, backGive: 60000, shownQuiet: 500, max: 600000 });

// The last `keep` durations, as whole milliseconds; their median and 95th percentile by rank.
export class Durations {
    constructor(keep = TRIP.keep) {
        this.keep = keep;
        this.d = [];
        this.next = 0;
    }

    add(ms) {
        if (!Number.isFinite(ms)) return;
        const v = Math.min(TRIP.max, Math.max(0, Math.round(ms)));
        if (this.d.length < this.keep) this.d.push(v);
        else {
            this.d[this.next] = v;
            this.next = (this.next + 1) % this.keep;
        }
    }

    clear() {
        this.d = [];
        this.next = 0;
    }

    summary() {
        const n = this.d.length;
        if (n === 0) return { n: 0, p50: 0, p95: 0 };
        const s = Int32Array.from(this.d).sort();
        const rank = (q) => s[Math.min(n - 1, Math.ceil(q * n) - 1)];
        return { n, p50: rank(0.5), p95: rank(0.95) };
    }
}

// What is being timed, and when each ends. Times are performance.now()'s and events' own
// timeStamps (the same clock). The page tells it what happened; it says whether a draw must be
// watched for (output() true, shown() what it times), and the page then calls drawn() with the
// first animation frame's time after the renderer drew.
export class TripTimes {
    constructor(shownAtStart) {
        this.key = new Durations();
        this.open = new Durations();
        this.back = new Durations();
        this.renderer = null;
        this.lastOut = -Infinity;
        this.lastInput = -Infinity;
        this.k = null;
        this.b = null;
        // The page's first screen: from its start, only if it was shown from its start.
        this.o = shownAtStart ? { t0: 0, out: false, until: Infinity } : null;
        this.everDrawn = false;
        // When the opening reached each step, from the document's start.
        this.at = { ready: null, offer: null, session: null, screen: null };
    }

    // The opening reached a step: ready and the session once, the offer until the session.
    reached(step, now) {
        if (this.at.session !== null || (step === 'ready' && this.at.ready !== null)) return;
        this.at[step] = now;
    }

    input(ts) {
        this.lastInput = ts;
    }

    // Bytes for the program went. A key event just before makes it a key; one already
    // outstanding, or output still arriving, makes neither count.
    sent(now) {
        // One that got no echo in its time is outstanding no more.
        if (this.k !== null && now <= this.k.until) {
            this.k = null;
            return;
        }
        this.k = null;
        if (now - this.lastInput > TRIP.keyEvent || now - this.lastOut < TRIP.rest) return;
        this.k = { t0: this.lastInput, out: false, until: now + TRIP.keyGive };
    }

    // seen: the page is in sight. A first screen that comes while it is not is drawn only once it
    // is, which is no measure of the opening.
    output(now, seen = true) {
        this.lastOut = now;
        if (!seen) this.o = null;
        let watch = false;
        for (const w of [this.k, this.b, this.o]) {
            if (w === null || w.out) continue;
            w.out = true;
            watch = true;
        }
        return watch;
    }

    // A reconnect starts: its screen is the new stream's.
    reconnect(now, seen = true) {
        if (!this.everDrawn) return;
        this.k = null;
        if (!seen) {
            this.b = null;
            return;
        }
        this.b = { t0: now, out: false, until: now + TRIP.backGive };
    }

    // Shown again: whatever it draws next is the screen coming back.
    shown(ts) {
        if (!this.everDrawn || this.b !== null) return null;
        this.b = { t0: ts, out: true, until: ts + TRIP.backGive };
        return this.b;
    }

    // Out of sight, nothing outstanding is timed: what it waits for is not drawn. A page that was
    // not in sight yet (was false: the dashboard lays it out while it connects) is still opening.
    hidden(was = true) {
        this.k = null;
        this.b = null;
        if (was) this.o = null;
    }

    // The renderer changed: its figures are its own.
    use(renderer) {
        if (renderer === this.renderer) return;
        this.renderer = renderer;
        this.key.clear();
        this.back.clear();
    }

    // t: the first animation frame after the renderer drew.
    drawn(t) {
        this.everDrawn = true;
        const k = this.k, b = this.b, o = this.o;
        if (k !== null && k.out) {
            if (t <= k.until) this.key.add(t - k.t0);
            this.k = null;
        }
        if (b !== null && b.out) {
            if (t <= b.until) this.back.add(t - b.t0);
            this.b = null;
        }
        if (o !== null && o.out) {
            this.open.add(t - o.t0);
            this.o = null;
            if (this.at.session !== null) this.at.screen = t;
        }
    }

    // Shown, and nothing was drawn within TRIP.shownQuiet: the screen it kept was current.
    quiet(b, firstFrame) {
        if (this.b !== b) return;
        this.b = null;
        if (firstFrame !== null) this.back.add(firstFrame - b.t0);
    }

    waiting() {
        return (this.k !== null && this.k.out) || (this.b !== null && this.b.out) || (this.o !== null && this.o.out);
    }

    reset() {
        this.key.clear();
        this.open.clear();
        this.back.clear();
        this.k = null;
        this.b = null;
    }

    figures() {
        const f = { r: this.renderer ?? 'xterm', key: this.key.summary(), open: this.open.summary(), back: this.back.summary() };
        const { ready, offer, session, screen } = this.at;
        const opening = {};
        const step = (k, from, to) => {
            if (from !== null && to !== null) opening[k] = Math.min(TRIP.max, Math.max(0, Math.round(to - from)));
        };
        step('files', 0, ready);
        step('signal', ready, offer);
        step('connect', offer, session);
        step('screen', session, screen);
        if (Object.keys(opening).length > 0) f.opening = opening;
        return f;
    }
}

// The frame says it is ready before xterm.js and its addons have loaded, so the permit, the
// signalling and the connection go on while they load. Until the terminal is built and binds its
// own hooks, what the frame is told is kept in order and given to them then. No stream can begin
// before: the terminal's SYN, sent from onSession, opens it, so a stream's frames or reset before
// the bind belong to none and go; a session that ended before it is dropped with it. The offer's
// and a prepare's time are their own, not the bind's. A wheel before there is a screen means
// nothing and goes.
// The keys are not kept in the queue: at most one focus is held, and it is given only if this
// window still has the focus at the bind and has not lost it since. One the person has moved on
// from would take the keys from wherever they went, and the dashboard's focus guard would say so.
// Of each other kind only the latest is held: a later look, copy, prepare, offer or session
// supersedes the one before (a session ends before the next begins). init, look and copy keep the
// place they first came in; prepare, offer and session move to where they last came (MOVES). So what is
// held is bounded by the kinds, however long the terminal takes to build and however often the
// dashboard reconnects meanwhile.
const MOVES = new Set(['onPrepare', 'onOffer', 'onSession']);

export class EarlyHooks {
    constructor() {
        this.real = null;
        this.held = new Map();
        this.focus = false;
        const hold = (name) => (...args) => {
            if (this.real !== null) return this.real[name]?.(...args);
            // A setting keeps its first place, so one that came before the session is applied
            // before it, with its latest value; a step of the connection moves to where it last came.
            if (MOVES.has(name)) this.held.delete(name);
            this.held.set(name, args);
            return undefined;
        };
        this.hooks = {
            onInit: hold('onInit'),
            onLook: hold('onLook'),
            // Not the terminal's to wait for: its grid is measured in what is left.
            onOverhang: (px) => document.documentElement.style.setProperty('--lem-overhang', `${px}px`),
            onCopy: hold('onCopy'),
            onFocus: (...args) => {
                if (this.real !== null) return this.real.onFocus?.(...args);
                this.focus = true;
                return undefined;
            },
            onWheel: (...args) => this.real?.onWheel?.(...args),
            onTouch: (...args) => this.real?.onTouch?.(...args),
            onPrepare: (at = performance.now()) => hold('onPrepare')(at),
            onOffer: (at = performance.now()) => hold('onOffer')(at),
            onSession: hold('onSession'),
            onSessionEnd: (...args) => {
                if (this.real !== null) return this.real.onSessionEnd?.(...args);
                this.held.delete('onSession');
                return undefined;
            },
            onStreamFrame: (...args) => this.real?.onStreamFrame?.(...args),
            onStreamReset: (...args) => this.real?.onStreamReset?.(...args),
            onTimings: (...args) => this.real?.onTimings?.(...args) ?? null,
            // Not held: a panel asked for before the terminal is drawn has nothing to list from.
            onFiles: (...args) => this.real?.onFiles?.(...args),
            onAgentAsk: (...args) => this.real?.onAgentAsk?.(...args),
            onAgentLayout: (...args) => this.real?.onAgentLayout?.(...args),
            // Settings: they may come right after init, before the terminal is built.
            onAgentPanes: hold('onAgentPanes'),
            onAgentSession: hold('onAgentSession'),
            onSessionsAsk: hold('onSessionsAsk'),
            onOpenAnswer: (...args) => this.real?.onOpenAnswer?.(...args),
            onOpenReturn: (...args) => this.real?.onOpenReturn?.(...args),
            onAgentPush: hold('onAgentPush'),
            onScreen: hold('onScreen'),
            onScreenOff: hold('onScreenOff'),
            onAgentStart: hold('onAgentStart'),
            // Not held, and it ends a held subscription: there is no machine to tell yet.
            onAgentUnpush: (...args) => {
                if (this.real !== null) return this.real.onAgentUnpush?.(...args);
                this.held.delete('onAgentPush');
                return undefined;
            },
        };
    }

    // This window lost the focus: a held focus is the person's no longer.
    blurred() {
        this.focus = false;
    }

    // Once: the held calls go to real in the order they last came, then the held focus if this
    // window still has it (hasFocus), then every call goes straight to real.
    bind(real, hasFocus) {
        if (this.real !== null) return;
        this.real = real;
        const held = this.held;
        this.held = new Map();
        for (const [name, args] of held) real[name]?.(...args);
        const focus = this.focus;
        this.focus = false;
        if (focus && hasFocus()) real.onFocus?.();
    }
}

function main() {
    if (location.pathname !== '/__bb/term') return;
    const trip = new TripTimes(document.visibilityState === 'visible');
    // A page that cannot show a terminal makes no connection, and says so: the dashboard shows the
    // connection failed rather than open over an empty frame.
    let frame = null;
    const broken = (e) => {
        if (e !== undefined) console.error('[term] the terminal could not be built:', e);
        frame?.fail();
    };
    const early = new EarlyHooks();
    addEventListener('blur', () => early.blurred());
    frame = new ResourceFrame({
        kind: 'terminal',
        win: window,
        rtc: { RTCPeerConnection },
        config: { cpOrigin: CP_ORIGIN, suffix: ORIGIN_SUFFIX, port: ORIGIN_PORT, build: BUILD, ownTab: OWN_TAB },
        hooks: early.hooks,
    });
    trip.reached('ready', performance.now());
    if (!frame.start()) return;
    const build = () => {
        try {
            if (typeof Terminal === 'undefined') throw new Error('xterm.js did not load');
            terminal(frame, trip, early);
        } catch (e) {
            broken(e);
        }
    };
    const parsed = document.readyState !== 'loading' ? Promise.resolve()
        : new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    Promise.all([runScripts(VENDOR.map((v) => new URL(v, import.meta.url).href)), parsed]).then(build, broken);
}

// What the fit addon keeps for a scrollbar, in pixels.
const ADDON_SCROLLBAR = 14;

// xterm.js and its addons, beside this file; term.html preloads them. Run here, after the frame
// has said it is ready, never as the document's own scripts (term.html says why).
export const VENDOR = Object.freeze([
    './vendor/xterm-6.0.0/lib/xterm.js',
    './vendor/addon-fit-0.11.0/lib/addon-fit.js',
    './vendor/addon-webgl-0.19.0/lib/addon-webgl.js',
    './vendor/addon-search-0.16.0/lib/addon-search.js',
    './vendor/addon-web-links-0.12.0/lib/addon-web-links.js',
    './vendor/addon-unicode-graphemes-0.4.0/lib/addon-unicode-graphemes.js',
]);

// Classic scripts, run in the order given (async false); settles once each has run or failed to
// load. xterm.js missing is checked by the build; an addon missing is not fatal: term.js does
// without it.
function runScripts(urls) {
    const one = (src) => new Promise((resolve) => {
        const el = document.createElement('script');
        el.async = false;
        el.src = src;
        el.onload = () => resolve(true);
        el.onerror = () => resolve(false);
        document.head.append(el);
    });
    return Promise.all(urls.map(one)).then(() => undefined);
}

function terminal(frame, trip, early) {
    /* global Terminal, FitAddon, WebglAddon, SearchAddon, WebLinksAddon, UnicodeGraphemesAddon */
    const FONT_KEY = 'lem.term.font.v1';
    let chosen = null;
    try {
        chosen = storedFont(localStorage.getItem(FONT_KEY));
    } catch (e) {
    }
    const pointer = matchMedia('(pointer: coarse)');
    const coarse = () => pointer.matches;
    const term = new Terminal({
        // Steady unless the program asks for a blinking one: the DOM renderer blinks by an
        // animation that never ends, and while one runs the browser makes a frame every 16.7 ms
        // and handles what arrives after a key only after the next of them.
        cursorBlink: false,
        fontFamily: LOOK_FONTS,
        fontSize: chosen ?? FONT.desktop,
        scrollback: 5000,
        convertEol: false,
        // Without it a Mac has no way to select over a program that tracks the mouse.
        macOptionClickForcesSelection: true,
        windowOptions: {
            restoreWin: false, minimizeWin: false, setWinPosition: false, setWinSizePixels: false,
            raiseWin: false, lowerWin: false, refreshWin: false, setWinSizeChars: false,
            maximizeWin: false, fullscreenWin: false, getWinState: false, getWinPosition: false,
            getWinSizePixels: false, getScreenSizePixels: false, getCellSizePixels: false,
            getWinSizeChars: false, getScreenSizeChars: false, getIconTitle: false,
            getWinTitle: false, pushTitle: false, popTitle: false, setWinLines: false,
        },
        linkHandler: { activate: (event, uri) => openLink(event, uri), hover: (event, uri) => linkHover(uri), leave: () => linkLeave() },
        // Find's decorations and the unicode handling are xterm's proposed API; only Lem's code
        // runs in this frame.
        allowProposedApi: true,
    });
    const fit = new FitAddon.FitAddon();
    // As xterm.js 6.1's scrollbar.showScrollbar: false, which 6.0.0 has not: a touch screen draws no
    // scrollbar (term.css), and the columns take the width the addon keeps for one. The rows' cell
    // is not xterm.js's, and the addon knows only that.
    const proposed = fit.proposeDimensions.bind(fit);
    fit.proposeDimensions = () => {
        const p = proposed();
        if (p === undefined || !(coarse() || rowsView?.on)) return p;
        const laid = term._core._renderService.dimensions.css.cell;
        const cell = rowsView?.on ? rowsView.cellIn(laid) : laid;
        const width = el.clientWidth - (coarse() ? 0 : ADDON_SCROLLBAR);
        return { cols: Math.max(2, Math.floor(width / cell.width)), rows: Math.max(1, Math.floor(el.clientHeight / cell.height)) };
    };
    term.loadAddon(fit);
    const el = document.getElementById('terminal');
    term.open(el);
    const edges = document.createElement('div');
    edges.className = 'lem-edges';
    el.append(edges);
    // The row stream drawn in place of xterm.js's screen (term-rows.js): the dashboard's setting
    // "New terminal renderer", which init carries as rows: true, or a developers' switch in this
    // origin's storage. Off by default; loaded only when on, so with it off the frame loads what
    // it always did.
    let rowsOn = false;
    try {
        rowsOn = localStorage.getItem('lem.term.rows.v1') === 'on';
    } catch (e) {
    }
    let rowsMod = null;
    // The connection's session, for a stream opened again on the byte stream (rowsView.fallback).
    let lastSession = null;
    let rowsView = null;
    let rowsLoading = null;
    const rowsLoad = () => {
        rowsLoading = import('./term-rows.js').then((m) => { rowsMod = m; }, () => { rowsOn = false; });
    };
    if (rowsOn) rowsLoad();
    // Until armed, every key, paste and IME text is dropped here, in the window's capture phase,
    // before anything
    // else sees it. Key releases go on: the key bar and xterm keep their state by them.
    let tellKeys = () => {};
    let tellFocusOut = () => {};
    let tellLink = () => {};
    let pressedAt = -Infinity;
    let resendStatus = () => {};
    // What a coding agent's session says of its state (agent-view.js), once the status is wired.
    let tellAgentStatus = () => {};
    const CLICK_TO_TYPE = 'Click here to type';
    const gate = new KeyGate({
        now: () => performance.now(),
        hasFocus: () => document.hasFocus(),
        ask: (has) => tellKeys(has),
    });
    const sinks = () => [term.textarea, pasteField, pasteLayer];
    // A coding agent's session in this terminal as a conversation (openAgent), null until offered.
    let agentView = null;
    let agentPush = null;
    let agentPanes = 'focused';
    // The session the user opened, until there is a view to show it.
    let agentOpens = null;
    let boxHeld = null;
    const gated = (e) => {
        if (gate.live) {
            boxHeld = null;
            return;
        }
        if (e.cancelable) e.preventDefault();
        e.stopImmediatePropagation();
        if (e.type === 'keydown') say(CLICK_TO_TYPE);
        // An IME's text already in a field goes with it.
        if ((e.type === 'input' || e.type === 'compositionend') && sinks().includes(e.target)) e.target.value = '';
        // In the message box too, but not the draft it goes into.
        if (!(e.target instanceof HTMLTextAreaElement) || agentView?.owns(e.target) !== true) return;
        if (e.type === 'compositionstart') boxHeld = e.target.value;
        else if ((e.type === 'input' || e.type === 'compositionend') && boxHeld !== null) e.target.value = boxHeld;
        if (e.type === 'compositionend') boxHeld = null;
    };
    for (const type of ['keydown', 'keypress', 'beforeinput', 'input', 'paste', 'drop', 'compositionstart', 'compositionupdate', 'compositionend']) {
        window.addEventListener(type, gated, true);
    }
    const carried = new CarriedPress();
    window.addEventListener('keydown', (e) => {
        if (!carried.down(e)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
    }, true);
    window.addEventListener('keyup', (e) => carried.up(e), true);
    window.addEventListener('blur', () => carried.blur());
    // Right after the gate and before everything else, so a viewer can leave too and no program
    // gets it.
    // Output never makes a trusted key event, so no program can send it.
    window.addEventListener('keydown', (e) => {
        if (!paneChord(e)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) tellFocusOut();
    }, true);
    window.addEventListener('keydown', (e) => {
        const step = viewKeyStep(e, agentView?.layout ?? null, () => viewerOpen() || filesKeys() || askKeys());
        if (step === 'pass') return;
        e.preventDefault();
        e.stopImmediatePropagation();
        // The rest of this press is no typing in the view it goes to, also once Ctrl is let go.
        carried.up(e);
        if (step === 'flip') agentView.flip();
    }, true);
    for (const type of ['pointerdown', 'mousedown', 'touchstart']) {
        window.addEventListener(type, (e) => {
            gate.press(e.isTrusted);
            if (e.isTrusted) pressedAt = performance.now();
        }, { capture: true, passive: true });
    }
    window.addEventListener('focus', () => gate.focus());
    window.addEventListener('blur', () => gate.blur());
    // The one way links open: http(s) only, no opener or referrer. In a view the text is someone
    // else's program's, so it asks, and a link to the machine opens on this device as any other.
    function openLink(event, uri) {
        // A touch's own mouse events: the tap has asked already.
        if (performance.now() - touchedAt < 1000) return;
        const local = localLink(uri);
        const href = local === null ? safeLink(uri) : local.href;
        if (href === null) return;
        const act = linkAction(event, { mac, touch: coarse(), view: viewMode });
        if (act === 'ask') askLink(href, local, event);
        else if (act === 'open' && local !== null && !viewMode) tellLink(event, local);
        else if (act === 'open') window.open(href, '_blank', 'noopener,noreferrer');
    }
    // A link to the machine goes to the dashboard at once: its question is the only one. In a view
    // it is someone else's program's text, and the frame asks as for any other.
    function askLink(href, local, event) {
        if (local !== null && !viewMode) tellLink(event, local);
        else offerLink(href);
    }
    // Not through the browser's mouse events for a tap: Chromium sends them at once, before xterm
    // has found the link, and touch adjustment may move them to another row.
    let touchedAt = -Infinity;
    let tapping = false;
    // The touchend of the tap being looked up, the user's act a link to the machine is sent for.
    let tapEvent = null;
    // The mouse is over a link of xterm.js's, whatever it leads to.
    let overLink = false;
    // Dispatched on the screen alone, not bubbling, so no mouse report reaches the program.
    const mouseTo = (x, y) => screenEl.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y }));
    // xterm.js asks for a row's links only as the mouse comes to it from another.
    function mouseOffRow(x, y) {
        const r = screenEl.getBoundingClientRect();
        const h = r.height / term.rows;
        screenEl.dispatchEvent(new MouseEvent('mouseleave'));
        mouseTo(x, y + h < r.bottom ? y + h : y - h);
    }
    function tapLink(x, y, event) {
        if (rowsView?.on) {
            // The rows find their own links: a tap on one asks.
            const uri = rowsView.linkAt(x, y) ?? '';
            const local = localLink(uri);
            const href = local === null ? safeLink(uri) : local.href;
            if (href !== null) askLink(href, local, event);
            return;
        }
        if (screenEl === null) return;
        mouseOffRow(x, y);
        tapping = true;
        tapEvent = event;
        try {
            mouseTo(x, y);
        } finally {
            tapping = false;
            tapEvent = null;
        }
    }
    function linkHover(uri) {
        overLink = true;
        const local = localLink(uri);
        const href = local === null ? safeLink(uri) : local.href;
        if (href === null) return;
        el.title = linkTitle(href, { mac, touch: coarse() });
        if (!tapping) return;
        const act = linkAction(null, { mac, touch: true, view: viewMode });
        if (act === 'ask') askLink(href, local, tapEvent);
        else if (act === 'open') window.open(href, '_blank', 'noopener,noreferrer');
    }
    function linkLeave() {
        overLink = false;
        el.removeAttribute('title');
    }
    // Never the addon's own handler, which would open any match itself.
    optionalAddon(term, () => new WebLinksAddon.WebLinksAddon((event, uri) => openLink(event, uri), { hover: (event, uri) => linkHover(uri), leave: () => linkLeave() }));
    // A row's text a cell at a time, so a wide character before a link moves it by its width.
    term.registerLinkProvider?.({
        provideLinks(y, done) {
            const line = term.buffer.active.getLine(y - 1);
            if (line === undefined) return done(undefined);
            let text = '';
            const at = [];
            for (let x = 0; x < line.length; x++) {
                const cell = line.getCell(x);
                if (cell === undefined || cell.getWidth() === 0) continue;
                const chars = cell.getChars() || ' ';
                for (let k = 0; k < chars.length; k++) at.push(x);
                text += chars;
            }
            const links = bareLocalLinks(text).map((l) => ({
                range: { start: { x: at[l.start] + 1, y }, end: { x: at[l.end - 1] + 1, y } },
                text: l.uri,
                activate: (event, uri) => openLink(event, uri),
                hover: (event, uri) => linkHover(uri),
                leave: () => linkLeave(),
            }));
            // Paths only where the engine reads them: the owner's own typing stream.
            if (readOn()) {
                for (const p of pathLinks(text)) {
                    links.push({
                        range: { start: { x: at[p.start] + 1, y }, end: { x: at[p.end - 1] + 1, y } },
                        text: text.slice(p.start, p.end),
                        activate: (event) => openPath(event, p),
                        hover: () => pathHover(p),
                        leave: () => linkLeave(),
                    });
                }
            }
            done(links.length === 0 ? undefined : links);
        },
    });
    // The addon's provider is not public: read from the pinned file's field (its node test checks
    // the name).
    const graphemes = optionalAddon(term, () => new UnicodeGraphemesAddon.UnicodeGraphemesAddon());
    const base = graphemes?._provider15Graphemes;
    if (base?.version === UNICODE.base) {
        term.unicode.register(tmuxWidths(base));
        term.unicode.activeVersion = UNICODE.version;
    } else if (graphemes !== null) {
        term.unicode.activeVersion = UNICODE.base;
    }
    const searcher = optionalAddon(term, () => new SearchAddon.SearchAddon({ highlightLimit: FIND.highlightLimit }));
    // DEC mode 2026 is not honoured from a program: xterm holds the redraw up to a second per
    // set, so a program repeating it would hold a viewer's screen to one redraw a second. The
    // frame sets it itself around a resync (RESYNC), and only then is it let through.
    let resyncing = false;
    term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => !resyncing && params.length > 0 && params.every((p) => p === 2026));
    term.onWriteParsed(() => {
        if (!resyncing && term.modes.synchronizedOutputMode) term.write('\x1b[?2026l');
    });
    const gpu = new RendererChoice();
    const screenEl = term.element.querySelector('.xterm-screen');
    // A press on a link with the link's modifier is the terminal's. xterm.js finds its links on the
    // screen and reports the mouse from the element around it, where it also starts listening for
    // the drag and the release: a press stopped in between opens its link and tells the program
    // nothing. Every button pressed before all are up goes where the first one went.
    let linkPressed = false;
    screenEl?.addEventListener('mousedown', (e) => {
        const first = (e.buttons & (e.buttons - 1)) === 0;
        if (first) linkPressed = overLink && linkModifier(e, mac) && term.modes.mouseTrackingMode !== 'none' && !(mac ? e.altKey : e.shiftKey);
        if (!linkPressed) return;
        e.preventDefault();
        e.stopPropagation();
        term.focus();
    });
    // The links xterm.js keeps for the row under the mouse are of the text it had when the mouse
    // came to it: once the screen is drawn anew, a press would open one of those, or none. They
    // are asked for again before xterm.js hears of the mouse, or else soon, not at every draw: a
    // program that prints without end would pay for it in each frame.
    // Where the mouse rests is read from pointer events: a mouse event's point is moved (unscale).
    let resting = null;
    let outdated = false;
    let relook = 0;
    const lookAgain = () => {
        clearTimeout(relook);
        relook = 0;
        if (resting === null) return;
        outdated = false;
        mouseOffRow(resting.x, resting.y);
        mouseTo(resting.x, resting.y);
    };
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
        screenEl?.addEventListener(type, (e) => {
            resting = e.pointerType === 'touch' ? null : { x: e.clientX, y: e.clientY };
            if (outdated) lookAgain();
        });
    }
    screenEl?.addEventListener('pointerleave', () => { resting = null; });
    term.onRender(() => {
        outdated = true;
        if (resting !== null && relook === 0) relook = setTimeout(lookAgain, LINK_LOOK_MS);
    });
    let webgl = null;
    el.dataset.renderer = 'dom';
    const dropWebgl = () => {
        if (webgl === null) return;
        const { addon, gl } = webgl;
        webgl = null;
        el.dataset.renderer = 'dom';
        try {
            addon.dispose();
        } catch (e) {
        }
        // Now, not at garbage collection: a page has only about 16 contexts.
        try {
            gl?.getExtension('WEBGL_lose_context')?.loseContext();
        } catch (e) {
        }
    };
    let gpuKind = null;
    const glName = (gl) => {
        try {
            // Firefox no longer has the extension; its RENDERER is real.
            const ext = gl.getExtension('WEBGL_debug_renderer_info');
            return String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
        } catch (e) {
            return '';   // No name: the caveat test stands.
        }
    };
    const giveUp = (why) => {
        gpuKind = why;
        gpu.failed();
        el.dataset.gpu = why;
    };
    const useWebgl = () => {
        if (typeof WebglAddon === 'undefined') {
            gpu.failed();
            return;
        }
        const had = new Set(screenEl?.querySelectorAll('canvas') ?? []);
        let addon = null;
        // failIfMajorPerformanceCaveat makes a browser on a software GL refuse, so the addon
        // throws. Only for that call.
        const getContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, opts, ...rest) {
            return getContext.call(this, type, type === 'webgl2' ? { ...opts, failIfMajorPerformanceCaveat: true } : opts, ...rest);
        };
        try {
            addon = new WebglAddon.WebglAddon();
            term.loadAddon(addon);
        } catch (e) {
            try {
                addon?.dispose();
            } catch (e2) {
            }
            giveUp('none');
            return;
        } finally {
            HTMLCanvasElement.prototype.getContext = getContext;
        }
        let gl = null;
        for (const c of screenEl?.querySelectorAll('canvas') ?? []) {
            if (!had.has(c)) gl = gl ?? c.getContext('webgl2');
        }
        webgl = { addon, gl, area: 0 };
        el.dataset.renderer = 'webgl';
        // Before anything is drawn (the addon draws in an animation frame). The name goes nowhere.
        if (gpuKind === null) {
            if (softwareGl(gl === null ? '' : glName(gl), appleDevice(navigator.platform, navigator.userAgent))) {
                dropWebgl();
                giveUp('software');
                return;
            }
            gpuKind = 'ok';
        }
        // Its first page came before these listeners and is not counted.
        const w = webgl;
        addon.onAddTextureAtlasCanvas((c) => { w.area += c.width * c.height; });
        addon.onRemoveTextureAtlasCanvas((c) => { w.area -= c.width * c.height; });
        addon.onContextLoss(() => lost());
    };
    // The addon would wait 3 s for the context, drawing nothing. The event does not bubble: this
    // listener has it
    // on its way down to the canvas.
    function lost() {
        if (webgl === null) return;
        gpu.lost();
        dropWebgl();
        pickRenderer();
    }
    screenEl?.addEventListener('webglcontextlost', lost, true);
    let gpuTimer = 0;
    // A hidden pane's frame is 0 by 0 in Chromium, but WebKit keeps its last size; the
    // IntersectionObserver sees it go.
    let onScreen = null;
    const shown = () => document.visibilityState === 'visible' && el.clientWidth > 0 && el.clientHeight > 0 && onScreen !== false;
    function pickRenderer() {
        clearTimeout(gpuTimer);
        gpuTimer = 0;
        // The rows draw the screen, or will once the stream says it carries frames: xterm.js's
        // drawing is hidden, and takes no WebGL context of its own beside theirs.
        if (rowsView?.on || (rowsOn && stream?.frames !== false)) {
            dropWebgl();
            return;
        }
        const now = performance.now();
        gpu.shown(shown(), now);
        const want = gpu.want(webgl !== null ? 'webgl' : 'dom', now);
        if (want === 'webgl' && webgl === null) useWebgl();
        else if (want === 'dom' && webgl !== null) dropWebgl();
        const wait = gpu.wait(webgl !== null ? 'webgl' : 'dom', now);
        if (wait !== null) gpuTimer = setTimeout(pickRenderer, wait + 1);
    }
    // Speed figures (TripTimes). Per key: two event times kept and a few comparisons; a draw is
    // watched for only while something waits for one, and nothing is added to drawing otherwise.
    const tripRenderer = () => (rowsView?.on ? 'rows' : 'xterm');
    addEventListener('keydown', (e) => trip.input(e.timeStamp), true);
    addEventListener('beforeinput', (e) => trip.input(e.timeStamp), true);
    // The renderer a draw is watched on: a watch on one that stopped (the rows refused) does not
    // hold up the other's.
    let tripWatch = null;
    const tripFrame = (drewAt) => {
        tripWatch = null;
        requestAnimationFrame((t) => {
            trip.use(tripRenderer());
            trip.drawn(Math.max(t, drewAt));
            if (trip.waiting()) tripDraw(false);
        });
    };
    // afterParse: xterm.js draws output only once it has parsed it, in a frame after; a draw
    // before that is not the output's.
    const tripDraw = (afterParse) => {
        const on = tripRenderer();
        if (tripWatch === on) return;
        tripWatch = on;
        if (on === 'rows') {
            rowsView.hooks.drawn = (hidden) => {
                if (hidden) return;
                rowsView.hooks.drawn = undefined;
                tripFrame(performance.now());
            };
            return;
        }
        const rendered = () => {
            const r = term.onRender(() => {
                r.dispose();
                tripFrame(performance.now());
            });
        };
        if (!afterParse) {
            rendered();
            return;
        }
        const p = term.onWriteParsed(() => {
            p.dispose();
            rendered();
        });
    };
    const tripSeen = () => onScreen !== false && document.visibilityState === 'visible';
    const tripOutput = () => {
        if (trip.output(performance.now(), tripSeen())) tripDraw(true);
    };
    const tripShown = (ts) => {
        const b = trip.shown(ts);
        if (b === null) return;
        if (tripRenderer() === 'rows') {
            // It draws what it kept in the next animation frame, if anything is to be drawn, and
            // tells only of the machine's frames, the next of which may be long in coming.
            requestAnimationFrame(() => requestAnimationFrame((t) => trip.quiet(b, Math.max(t, ts))));
            return;
        }
        let first = null;
        requestAnimationFrame((t) => { first = Math.max(t, ts); });
        tripDraw(false);
        setTimeout(() => trip.quiet(b, first), TRIP.shownQuiet);
    };
    document.addEventListener('visibilitychange', (e) => {
        if (document.visibilityState === 'visible') tripShown(e.timeStamp);
        else trip.hidden();
    });
    document.addEventListener('visibilitychange', pickRenderer);
    new IntersectionObserver((entries) => {
        const e = entries[entries.length - 1];
        if (e === undefined) return;
        const was = onScreen;
        onScreen = e.isIntersecting;
        pickRenderer();
        if (!e.isIntersecting) trip.hidden(was === true);
        else if (was === false && document.visibilityState === 'visible') tripShown(e.time);
    }).observe(el);
    // A display: none frame may get no rendering steps, so no ResizeObserver callback says so;
    // reading its box does.
    setInterval(() => {
        if (gpu.visible !== shown()) pickRenderer();
    }, 1000);
    // For the rest of the page's life: no going back and forth.
    const slowGpu = new SlowGpu();
    const out = { written: 0, parsed: 0, at: -Infinity };
    let frameGaps = [];
    let framesOn = false;
    let frameLast = 0;
    const frameTick = (t) => {
        if (webgl === null || performance.now() - out.at > SLOW_GPU.window) {
            framesOn = false;
            return;
        }
        if (frameLast !== 0) frameGaps.push(t - frameLast);
        frameLast = t;
        requestAnimationFrame(frameTick);
    };
    const outputCame = (n) => {
        out.written += n;
        out.at = performance.now();
        if (framesOn || webgl === null) return;
        framesOn = true;
        frameLast = 0;
        requestAnimationFrame(frameTick);
    };
    let slowFrom = null;
    setInterval(() => {
        const now = performance.now();
        if (webgl === null || !shown()) {
            slowGpu.reset();
            slowFrom = null;
            frameGaps = [];
            return;
        }
        // Not cleared: clearing would keep every page it grew.
        if (webgl.area > SLOW_GPU.atlasArea) {
            dropWebgl();
            useWebgl();
            if (webgl === null) return;
        }
        const from = slowFrom;
        slowFrom = { at: now, written: out.written, parsed: out.parsed };
        const gaps = frameGaps.sort((a, b) => a - b);
        frameGaps = [];
        if (from === null) return;
        const ms = now - from.at;
        const frame = gaps.length > 0 ? gaps[gaps.length >> 1] : framesOn ? ms : null;
        const slow = slowGpu.window({
            ms, parsed: out.parsed - from.parsed, pending: out.written - out.parsed, arrived: out.written - from.written, frame,
        });
        if (slow) {
            gpu.failed();
            el.dataset.gpu = 'slow';
            dropWebgl();
            pickRenderer();
        }
    }, SLOW_GPU.window);
    let lastBell = -Infinity;
    let bellTimer = 0;
    term.onBell(() => {
        const now = performance.now();
        if (!bellDue(lastBell, now, shown())) return;
        lastBell = now;
        el.classList.add('lem-bell');
        clearTimeout(bellTimer);
        bellTimer = setTimeout(() => el.classList.remove('lem-bell'), BELL.flash);
    });
    let viewMode = false;
    let viewSize = null;
    // The grid drawn smaller than xterm lays it out, past VIEW_FONT_MIN: 1, or the scale.
    let gridScale = 1;
    const scaleGrid = (k) => {
        gridScale = k < 1 ? k : 1;
        term.element.style.transform = gridScale < 1 ? `scale(${gridScale})` : '';
    };
    // xterm finds the cell under a point by its own cell size, which a scale does not change:
    // the point is moved to where it lies in the grid as laid out. First of all listeners, so
    // xterm's selection, links and mouse reports, and the wheel steps dispatched here, all read it.
    const unscale = (e) => {
        if (gridScale === 1 || !(e.target instanceof Node) || !(el.contains(e.target) || e.buttons !== 0)) return;
        const screen = term.element?.querySelector('.xterm-screen');
        if (!screen) return;
        const r = screen.getBoundingClientRect();
        Object.defineProperty(e, 'clientX', { value: r.left + (e.clientX - r.left) / gridScale });
        Object.defineProperty(e, 'clientY', { value: r.top + (e.clientY - r.top) / gridScale });
    };
    for (const type of ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'wheel']) {
        window.addEventListener(type, unscale, { capture: true, passive: true });
    }
    // A terminal of another size than the window's, drawn whole at the largest font up to hi
    // that fits it, and past VIEW_FONT_MIN scaled. The cells a point is read against are the
    // drawn ones (unscale, cellAt).
    const layoutGrid = ({ cols, rows }, hi) => {
        if (el.clientWidth <= 0 || el.clientHeight <= 0) return;
        if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
        const size = fitFont((s) => {
            term.options.fontSize = s;
            const p = fit.proposeDimensions();
            return p !== undefined && p.cols >= cols && p.rows >= rows;
        }, VIEW_FONT_MIN, Math.max(VIEW_FONT_MIN, hi));
        term.options.fontSize = size ?? VIEW_FONT_MIN;
        scaleGrid(1);
        if (size !== null) return;
        requestAnimationFrame(() => {
            const screen = term.element?.querySelector('.xterm-screen');
            if (!screen || screen.offsetWidth <= 0 || screen.offsetHeight <= 0) return;
            scaleGrid(Math.min(1, el.clientWidth / screen.offsetWidth, el.clientHeight / screen.offsetHeight));
        });
    };
    const layoutView = () => {
        if (viewSize !== null) layoutGrid(viewSize, chosen ?? lookFont());
    };
    // A typing frame whose SYN reply said follow draws the terminal at the size the engine
    // gives (followed), as a view does, and asks with tag 4 only for its own: the size its
    // window has at its own font. Asking for the size it draws at would hold the terminal
    // there for good, and two such windows would pull each other to the wrong size.
    let follows = false;
    let followed = null;
    let asked = null;
    // The frame's own font while it draws at a smaller one, and the size its window last had at
    // its own font: what a new stream asks for, though the window is hidden then.
    let ownFont = null;
    let ownSize = null;
    const askSize = (cols, rows) => {
        if (asked !== null && asked.cols === cols && asked.rows === rows) return;
        asked = { cols, rows };
        send(TAG_RESIZE, resizePayload(cols, rows));
    };
    const followLayout = () => {
        const own = fit.proposeDimensions();
        if (own !== undefined) {
            ownSize = { cols: own.cols, rows: own.rows };
            askSize(own.cols, own.rows);
        }
        if (followed === null) return;
        const mine = own !== undefined && own.cols === followed.cols && own.rows === followed.rows;
        document.body.classList.toggle('lem-follow', !mine);
        if (!mine) {
            ownFont = term.options.fontSize;
            layoutGrid(followed, ownFont);
            return;
        }
        scaleGrid(1);
        if (term.cols !== followed.cols || term.rows !== followed.rows) term.resize(followed.cols, followed.rows);
    };
    // Follows the width (rotation), not the height (a keyboard opening).
    let autoWidth = -1;
    // The look's size, which a pinched one (chosen) goes before.
    let look = lookOf(PAGE_LOOK);
    let lookWait = 0;
    const lookFont = () => look.size ?? FONT.desktop;
    const refit = () => {
        if (lookWait !== 0 || el.clientWidth <= 0 || el.clientHeight <= 0) return;
        if (viewMode) {
            layoutView();
            return;
        }
        if (ownFont !== null) {
            term.options.fontSize = chosen ?? ownFont;
            ownFont = null;
        }
        if (chosen === null && coarse()) {
            if (el.clientWidth !== autoWidth) {
                autoWidth = el.clientWidth;
                // xterm measures the cell as the option changes, so the fit addon proposes the
                // columns for each size tried.
                term.options.fontSize = autoFont((size) => {
                    term.options.fontSize = size;
                    return fit.proposeDimensions()?.cols ?? 0;
                }, lookFont());
            }
        } else if (chosen === null && term.options.fontSize !== lookFont()) {
            autoWidth = -1;
            term.options.fontSize = lookFont();
        }
        if (follows) {
            followLayout();
            return;
        }
        fit.fit();
        // The rows draw xterm.js's grid in xterm.js's cell (term-rows.js).
        rowsView?.setFont(term.options.fontFamily, term.options.fontSize);
        ownSize = { cols: term.cols, rows: term.rows };
    };
    pointer.addEventListener('change', () => {
        autoWidth = -1;
        refit();
    });
    let edgesDrawn = 'none';
    const drawEdges = () => {
        const grid = rowsView?.on ? rowsView.edges() : xtermEdges(term);
        const { pad, theme } = look;
        const background = edgesOf({ ...grid, pad, page: parseInt(theme.background.slice(1), 16) });
        if (background === edgesDrawn) return;
        edgesDrawn = background;
        edges.style.background = background;
    };
    term.onRender(drawEdges);
    refit();
    term.write('Connecting…\r\n');

    let agentLoading = false;
    // While the agent view holds the keys nothing typed is sent (send), and the page gives the
    // grid no focus either: after a reconnect, a window come back to, a panel closed.
    const holdsKeys = () => agentView?.holds === true;
    const focusTerm = term.focus.bind(term);
    term.focus = () => {
        if (!holdsKeys()) focusTerm();
    };
    // The bar's bytes still go through onData and send(), whose view gates drop them.
    const keyBarAllowed = () => !viewMode && !holdsKeys();
    // While find's field has the focus the bar's keys do nothing: a key
    // meant for the field never reaches the shell.
    const keybar = mountKeyBar({
        term, el, enabled: keyBarAllowed, onFind: () => findOpen(), find: searcher !== null,
        held: () => document.activeElement === findInput,
    });

    // Whether what is typed now is sent: not without a stream, nor where a key would only bring the
    // live screen back.
    const typingGoes = () => stream !== null && stream.opened && !viewMode && !holdsKeys() && !swallowing()
        && !kept && (!stream.snapshot || parseWatch.ok) && !(hist?.state === 'open' && stale());
    let dictated = false;
    const dictation = !isIos(navigator) ? null : mountDictation({
        term, el, takes: keyBarAllowed, ready: typingGoes, armed: keybar.armed,
        type: ({ text, paste }) => {
            dictated = true;
            try {
                if (paste) term.paste(text);
                else term.input(text);
            } finally {
                dictated = false;
            }
        },
        // The words show at the cursor, so on the live screen.
        started: () => {
            closeHistory(false);
            agentStart?.step();
        },
        cell: () => {
            const grid = gridEl();
            return { width: (grid?.clientWidth ?? 0) / term.cols, height: (grid?.clientHeight ?? 0) / term.rows };
        },
    });
    // A session that ended takes no more: the next one here is another shell.
    const dictationOver = () => {
        if (dictation?.drop()) say('The session ended before the dictated words were typed.');
    };

    const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
    window.addEventListener('keydown', (e) => {
        if (searcher === null || !findKey(e, mac) || viewerOpen() || filesKeys() || agentKeys() || askKeys()) return;
        e.preventDefault();
        e.stopPropagation();
        findOpen();
    }, true);
    let imeKey = false;
    term.attachCustomKeyEventHandler((e) => {
        if (e.type === 'keydown') imeKey = e.isComposing || e.keyCode === 229;
        if (viewMode) {
            if (clipboardKey(e, { mac, selection: term.hasSelection() }) === 'copy' && e.type === 'keydown') {
                e.preventDefault();
                copySelection();
            }
            return false;
        }
        if (keybar.key(e)) return false;
        const bytes = keyBytes(e, mac);
        if (bytes !== null) {
            // The cancelled keydown fires no keypress and puts no newline in xterm's textarea.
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
                // Windows Terminal's rule: the next Ctrl+C interrupts.
                if (!mac && e.keyCode === 67 && !e.shiftKey) term.clearSelection();
            }
            return false;
        }
        // false: xterm neither handles nor cancels the key, so the browser pastes.
        return k === null;
    });
    // xterm cancels most keys at keydown, but it takes capitals, the space and what a layout
    // composes (dead keys, AltGr, Option) at keypress and lets the browser type them into its
    // hidden textarea too. Nothing reads them there, and the edit costs a frame that the key's
    // echo then waits for. The browser still types them
    // - on a phone, whose keyboard corrects and deletes by what the field holds;
    // - after a key an IME took, whose text xterm reads from the field;
    // - over a selection, which is the text selected with the mouse, put there by xterm: left
    //   there, it would throw off where xterm looks for the next composition.
    term.onKey(({ domEvent: e }) => {
        const { selectionStart, selectionEnd } = term.textarea;
        if (e.type === 'keypress' && !imeKey && !coarse() && selectionStart === selectionEnd) e.preventDefault();
    });

    let copying = null;
    let copied = false;
    document.addEventListener('copy', (e) => {
        // A copy of the page's own (copyText) is its text, wherever the keys are.
        if (copying === null && (agentKeys() || askKeys() || findBar.contains(e.target) || viewer.contains(e.target) || filesPanel.contains(e.target))) return;
        const text = copying ?? viewSelection() ?? (term.hasSelection() ? term.getSelection() : null);
        if (text === null || !e.clipboardData) return;
        e.clipboardData.setData('text/plain', text);
        e.preventDefault();
        e.stopImmediatePropagation();   // xterm's own would write it again
        copied = copying !== null;
    }, true);
    const copySelection = () => copyText(term.getSelection());
    function copyText(text) {
        if (text === '') return false;
        putText(text);
        return true;
    }
    // Resolves to whether the clipboard has it. The first way is over before this returns.
    async function putText(text) {
        copying = text;
        copied = false;
        try {
            document.execCommand('copy');
        } catch (e) {
        }
        copying = null;
        if (copied) return true;
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch (e) {
            return false;
        }
    }

    // Taken before xterm, ESC removed: xterm brackets a paste but does not strip ESC.
    const pasteIn = (e) => {
        if (viewMode) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        const picture = filesOn() ? pastedPicture(e.clipboardData) : null;
        if (picture !== null) {
            e.preventDefault();
            e.stopImmediatePropagation();
            putFiles([picture], 'paste');
            return;
        }
        const text = e.clipboardData?.getData('text/plain');
        if (typeof text !== 'string') return;
        e.preventDefault();
        e.stopImmediatePropagation();
        term.paste(cleanPaste(text));
    };
    el.addEventListener('paste', pasteIn, true);

    el.addEventListener('contextmenu', (e) => {
        if (menuToApp(term.modes.mouseTrackingMode, e)) e.preventDefault();
    });

    let stream = null;
    // The grid shows the screen of a connection that is gone, or of the page before this one, until the
    // next one's comes.
    let kept = false;
    let keptTimer = 0;
    let keptTill = 0;
    const keep = (on) => {
        if (on === kept) return;
        clearTimeout(keptTimer);
        keptTimer = 0;
        kept = on;
        el.classList.toggle('lem-kept', on);
        frame.post({ v: 1, t: 'kept', on });
    };
    const resetGrid = () => {
        dropMarkers(term);
        term.reset();
    };
    const dropKept = () => {
        if (!kept) return;
        keep(false);
        if (stream !== null) stream.drawn = false;
        rowsView?.stop();
        pickRenderer();
        resetGrid();
    };
    // The screen of s is on the grid whole. What waited for it goes on.
    const screenCame = (s) => {
        if (stream !== s) return;
        s.drawn = true;
        if (!kept) return;
        keep(false);
        agentStart?.step();
    };
    // The rows draw no screen of xterm.js's, and leave none in it to keep.
    const lastScreen = new LastScreen({
        take: () => (stream === null || !stream.drawn || stream.loading || kept || viewMode || rowsOn ? null : screenOf(term)),
        show: (screen, ms) => {
            if (lastSession !== null || rowsOn) return;
            resetGrid();
            term.write(screenText(screen, term));
            keep(true);
            keptTill = Date.now() + ms;
            keptTimer = setTimeout(dropKept, ms);
        },
        hide: () => {
            if (keptTimer !== 0) dropKept();
        },
        post: (m) => frame.post(m),
    });
    term.onWriteParsed(() => lastScreen.output());
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') void lastScreen.save();
        // A timer stands still while a computer sleeps.
        else if (keptTimer !== 0 && Date.now() >= keptTill) dropKept();
    });
    const snapshot = () => stream !== null && stream.snapshot;
    const rowsMake = () => (rowsView ??= new rowsMod.RowsView({
        term, el, send: (tag, bytes) => send(tag, bytes),
        hooks: {
            history: (a) => onHistory(a),
            // A stream of frames refused: this terminal goes back to the byte stream, on a new
            // stream of the same connection.
            fallback: () => {
                rowsOn = false;
                dropKept();
                rowsView?.stop();
                pickRenderer();
                const s = stream;
                stream = null;
                if (s !== null) {
                    try {
                        s.swsp.resetStream(s.id, 'cancelled', 'frames refused');
                    } catch (e) {
                    }
                }
                if (lastSession !== null) frame.hooks.onSession(lastSession);
            },
            shown: () => {
                if (stream?.frames) screenCame(stream);
            },
            painted: drawEdges,
            findShow: (r) => findShow(r),
            // The rows took a new size or cell: an open history view lies over them again.
            layout: () => {
                if (hist?.state === 'open') layoutHistory();
            },
            // A frame is output: an open history view says so, or goes live at its bottom.
            output: () => {
                if (hist !== null) newOutput();
                dictation?.place();
            },
            title: (t) => tellTitle(titleText(t)),
            status: (st) => tellStatus(st === '' ? 'none' : programStatus(st) ?? 'none'),
            say: (t) => say(t),
            links: {
                takes: (e) => linkModifier(e, mac),
                activate: (e, uri) => {
                    // A tap is tapLink's, as on xterm.js's links.
                    if (e.pointerType === 'touch') return true;
                    const act = linkAction(e, { mac, touch: coarse(), view: viewMode });
                    openLink(e, uri);
                    return act !== null;
                },
                hover: (uri) => linkHover(uri),
                leave: () => linkLeave(),
            },
        },
    }));
    let personTyped = false;
    // What the terminal says of itself, which a program waits for and no person typed. Told by
    // where it is made, never by its bytes: xterm answers a query while it parses the output that
    // asked, and reports its focus inside that very event of its field.
    // Words dictated are the person's even there: the field losing the focus is what sends them.
    const ownReport = () => !dictated && (parseWatch.parsing
        || ((window.event?.type === 'focus' || window.event?.type === 'blur') && window.event.target === term.textarea));
    // The one gate every DAT passes: whatever is typed, pasted, dropped, pressed on the key bar or
    // pointed at ends here, and none of it goes while the agent view holds the keys. A view sends history requests only, whatever asked, and a
    // snapshot stream neither those nor scrolls.
    const send = (tag, bytes) => {
        if (stream === null || (viewMode && !viewSends(tag)) || (stream.snapshot && !snapshotSends(tag))) return;
        // The new screen's first output may ask before it is drawn: that answer goes (parseWatch).
        const answers = tag === TAG_STDIN && parseWatch.parsing && !dictated;
        if (kept && !answers && (tag === TAG_STDIN || tag === TAG_SCROLL || tag === TAG_HISTORY)) return;
        if (tag === TAG_STDIN && holdsKeys() && !ownReport()) return;
        if (tag === TAG_STDIN && !ownReport()) {
            personTyped = true;
            agentStart?.typed();
        }
        const s = stream;
        s.swsp.queueOnStream(s, s.id, taggedFrames(tag, bytes)).then((sent) => {
            // Not sent though this stream and its channel are still there: the channel would not
            // take a frame, and input with a piece missing must not go on as if whole. This page
            // has the one stream and no way to open another, so losing it is losing the
            // connection: it ends as on a closed channel, and the dashboard decides what follows.
            // Not as a stream the engine ended: the shell is alive.
            if (sent || stream !== s || !s.swsp.open) return;
            frame.onSendFailed(s.swsp.dc);
        });
    };
    // On a snapshot stream the engine answers a program's queries from its own terminal state;
    // an answer from here too would reach the program twice, and once more for every other frame
    // attached. Where answers cannot be told from typing, nothing is sent.
    // The rule goes with the bytes that asked, not with the stream open when xterm reaches them:
    // output still queued from one stream is not answered into the stream after it, whatever
    // either is, and nothing is answered before a stream's SYN reply has said which kind it is.
    const parseWatch = new ParseWatch(term);
    // A session that is ready before the check is over: its stream is opened when it is.
    let sessionWaits = null;
    const answer = () => {
        if (parseWatch.ok) return parseWatch.parsing && (stream === null || parseWatch.answering !== stream);
        if (stream !== null && stream.opened && !stream.snapshot) return false;
        if (snapshot()) say('Typing is unavailable here: reload this page.');
        return true;
    };
    term.onData((data) => {
        if (viewMode) return;
        if (answer()) return;
        if (swallowed(data)) return;
        // Ctrl or Alt on the bar is for the next key, not for words dictated before it.
        if (!dictated) data = keybar.typed(data);
        closeHistory(false);
        live();
        send(TAG_STDIN, new TextEncoder().encode(data));
        trip.sent(performance.now());
    });
    term.onBinary((data) => {
        if (viewMode) return;
        if (answer()) return;
        if (swallowed(data)) return;
        closeHistory(false);
        live();
        send(TAG_STDIN, Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff));
        trip.sent(performance.now());
    });
    // A frame that follows resizes its grid to the terminal's size, which it never asks for.
    term.onResize(({ cols, rows }) => {
        if (!follows) send(TAG_RESIZE, resizePayload(cols, rows));
    });

    const note = document.createElement('div');
    note.className = 'lem-note';
    note.setAttribute('role', 'status');
    note.hidden = true;
    document.body.append(note);
    let noteTimer = 0;
    const say = (text) => {
        note.textContent = text;
        note.hidden = false;
        clearTimeout(noteTimer);
        noteTimer = setTimeout(() => { note.hidden = true; }, 4000);
    };
    // Shown until replaced or taken away: a file on its way, where a drop would go.
    const show = (text) => {
        note.textContent = text;
        note.hidden = false;
        clearTimeout(noteTimer);
    };
    const unshow = () => {
        clearTimeout(noteTimer);
        note.hidden = true;
    };

    // Files: a picture pasted, files dropped from the desktop. Only on the stream whose SYN reply
    // offers them, the owner's typing one; each goes on a stream of its own, one at a time, and
    // once they are on the machine their quoted paths are typed at the cursor, with no Enter.
    const files = new FileSender({ resource: () => frame.resourceId });
    const filesOn = () => !viewMode && stream !== null && stream.opened && !kept && stream.files === true;
    const relayOffer = document.createElement('div');
    relayOffer.className = 'lem-copy-offer lem-file-offer';
    relayOffer.setAttribute('role', 'dialog');
    relayOffer.setAttribute('aria-label', 'Send over a relayed connection');
    relayOffer.hidden = true;
    const relayLine = document.createElement('span');
    const relaySend = document.createElement('button');
    relaySend.type = 'button';
    relaySend.textContent = 'Send';
    const relayCancel = document.createElement('button');
    relayCancel.type = 'button';
    relayCancel.className = 'lem-quiet';
    relayCancel.textContent = 'Cancel';
    const relayButtons = document.createElement('span');
    relayButtons.append(relayCancel, relaySend);
    relayOffer.append(relayLine, relayButtons);
    document.body.append(relayOffer);
    // back: where the keys go after the answer, the terminal's grid unless said.
    const askRelay = (bytes, back = () => term.focus()) => new Promise((resolve) => {
        relayLine.textContent = `Send ${sizeText(bytes)} over a relayed connection?`;
        relayOffer.hidden = false;
        const answer = (yes) => {
            relayOffer.hidden = true;
            relaySend.onclick = null;
            relayCancel.onclick = null;
            back();
            resolve(yes);
        };
        relaySend.onclick = () => answer(true);
        relayCancel.onclick = () => answer(false);
    });
    let filesQueue = Promise.resolve();
    // shown, for a drop, is the lookup of the folder the user was told it goes to.
    const putFiles = (list, into, shown = null) => {
        filesQueue = filesQueue.then(() => sendFiles(list, into, shown)).catch(() => {});
    };
    async function sendFiles(list, into, shown) {
        if (!filesOn()) return;
        let folder = null;
        if (into === 'here' && stream.folderChecked === true) {
            try {
                ({ folder } = await (shown ?? files.folder(stream.swsp)));
            } catch (e) {
                say(fileFailure(e.code, 'The file', 0));
                return;
            }
        }
        const big = list.find((f) => f.size > FILES.max);
        if (big !== undefined) {
            say(fileFailure('too_large', big.name || 'The file', 0));
            return;
        }
        const total = list.reduce((n, f) => n + f.size, 0);
        if (total > FILES.relayAsk && frame.pc !== null && (await selectedPath(frame.pc)) === 'relay' && !(await askRelay(total))) return;
        const paths = [];
        let failed = null;
        for (const [i, f] of list.entries()) {
            if (!filesOn()) break;
            const name = into === 'paste' ? 'the picture' : (f.name || 'the file');
            const label = list.length > 1 ? `Sending ${i + 1} of ${list.length}, ${name}` : `Sending ${name}`;
            let done = 0;
            show(`${label}…`);
            try {
                paths.push(await files.send(stream.swsp, f, into, folder, (p) => {
                    done = p;
                    show(`${label}… ${Math.floor(p * 100)}%`);
                }));
            } catch (e) {
                failed = fileFailure(e.code, name, done);
                break;
            }
        }
        unshow();
        const text = paths.length > 0 ? typedPaths(paths) : '';
        if (text === null) failed = failed ?? 'Sent, but its path cannot be typed';
        else if (text !== '' && holdsKeys()) failed = failed ?? 'Sent, but its path was not typed';
        else if (text !== '' && filesOn()) term.paste(cleanPaste(text));
        if (failed !== null) say(failed);
    }
    // The Agent view's files go by the same streams, one at a time behind the terminal's own, and
    // only where the terminal takes files: the owner's typing stream. One that is no picture goes to the
    // folder of the session shown, by its key. Their paths go with the message, never typed here.
    // What the Agent view sent over a relayed connection since the user was last asked: the ask is
    // for what goes together, as for a drop of many files.
    let agentRelayed = 0;
    const agentFiles = {
        can: () => filesOn(),
        // Where a file dropped on the session of that key goes, null where the engine does not check it.
        folder: async (session) => (filesOn() && stream.folderChecked === true ? files.folder(stream.swsp, session) : null),
        // to is what folder() gave, or { session } where the person was not told.
        send: (file, into, to, progress, signal) => {
            const go = filesQueue.then(async () => {
                if (!filesOn()) throw new FileError('disconnected');
                if (signal?.aborted) throw new FileError('cancelled');
                if (file.size > FILES.max) throw new FileError('too_large');
                let { folder = null, session } = to;
                if (into === 'here' && folder === null && stream.folderChecked === true) ({ folder, session } = await files.folder(stream.swsp, session));
                if (frame.pc !== null && (await selectedPath(frame.pc)) === 'relay') {
                    agentRelayed += file.size;
                    if (agentRelayed > FILES.relayAsk) {
                        if (!(await askRelay(agentRelayed, () => agentView?.focus()))) {
                            agentRelayed -= file.size;
                            throw new FileError('cancelled');
                        }
                        agentRelayed = 0;
                    }
                }
                return files.send(stream.swsp, file, into, folder, progress, signal, session);
            });
            filesQueue = go.catch(() => {});
            return go;
        },
        why: (code, name, done) => (code === 'cancelled' ? 'Not sent' : fileFailure(code, name, done)),
        dropped: droppedFiles,
    };
    // Over the terminal the pane says where a drop goes; a pane that does not have the keys says
    // to click it first, as for a key. The drop goes to the folder this drag was told of, and
    // nowhere else.
    let dragTimer = 0;
    let dragFolder = null;
    const dragEnd = () => {
        if (dragTimer === 0) return;
        clearTimeout(dragTimer);
        dragTimer = 0;
        dragFolder = null;
        unshow();
    };
    window.addEventListener('dragover', (e) => {
        if (!dragHasFiles(e.dataTransfer)) return;
        // Never the browser's own: it would open the file in place of the terminal.
        e.preventDefault();
        // Behind the conversation nothing shows where its path would be typed.
        const on = filesOn() && !agentFront() && !askKeys();
        const live = gate.live && !holdsKeys();
        e.dataTransfer.dropEffect = on && live ? 'copy' : 'none';
        if (!on) return;
        clearTimeout(dragTimer);
        dragTimer = setTimeout(dragEnd, 1000);
        if (!live) {
            show(CLICK_TO_TYPE);
            return;
        }
        if (dragFolder !== null) return;
        const asked = files.folder(stream.swsp);
        dragFolder = asked;
        asked.catch(() => {});
        show('Drop into the folder of this terminal');
        asked.then(({ folder, home }) => {
            if (dragFolder === asked) show(`Drop into ${homeShort(folder, home)}`);
        }, () => {});
    });
    document.addEventListener('dragleave', (e) => {
        if (e.relatedTarget === null) dragEnd();
    });
    // A drop the gate let through: the pane has the keys.
    window.addEventListener('drop', (e) => {
        if (!dragHasFiles(e.dataTransfer)) return;
        e.preventDefault();
        const shown = dragFolder;
        dragEnd();
        if (!filesOn() || agentFront() || askKeys()) return;
        if (holdsKeys()) {
            say(CLICK_TO_TYPE);
            return;
        }
        const { files: list, folders } = droppedFiles(e.dataTransfer);
        if (folders > 0) say('Only files can be dropped, not folders');
        if (list.length > 0) putFiles(list, 'here', shown);
    });

    // The viewer: one file named in the output, read only. Only on the stream whose SYN reply
    // offers reads, the owner's typing one. It takes the keys while open; Esc closes it and gives
    // them back where they were.
    const reads = new FileReader({ resource: () => frame.resourceId });
    const readOn = () => !viewMode && stream !== null && stream.opened && stream.read === true;
    const viewer = document.createElement('div');
    viewer.className = 'lem-viewer';
    viewer.setAttribute('role', 'dialog');
    viewer.setAttribute('aria-modal', 'true');
    viewer.hidden = true;
    const viewerBar = document.createElement('div');
    viewerBar.className = 'lem-viewer-bar';
    const viewerName = document.createElement('span');
    viewerName.className = 'lem-viewer-name';
    const viewerPath = document.createElement('bdi');
    viewerName.append(viewerPath);
    const viewerButton = (label, aria) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        if (aria) b.setAttribute('aria-label', aria);
        // The keys stay with the viewer.
        b.addEventListener('mousedown', (e) => e.preventDefault());
        return b;
    };
    // Its label is the view a press gives; only a file with two has it.
    const viewerToggle = viewerButton('Source');
    viewerToggle.hidden = true;
    const viewerDownload = viewerButton('Download');
    const viewerClose = viewerButton('×', 'Close');
    viewerBar.append(viewerName, viewerToggle, viewerDownload, viewerClose);
    const viewerBody = document.createElement('div');
    viewerBody.className = 'lem-viewer-body';
    // The keys go to what scrolls, so the arrows and Page Up and Down move through the file.
    viewerBody.tabIndex = -1;
    const viewerKeys = () => viewerBody.focus({ preventScroll: true });
    viewer.append(viewerBar, viewerBody);
    // Under the viewer and over everything else while it is open: a press beside it gives the
    // keys to nothing behind it.
    const viewerBack = document.createElement('div');
    viewerBack.className = 'lem-viewer-back';
    viewerBack.hidden = true;
    for (const type of ['mousedown', 'pointerdown', 'touchstart']) {
        viewerBack.addEventListener(type, (e) => {
            if (e.cancelable) e.preventDefault();
            viewerKeys();
        });
    }
    document.body.append(viewerBack, viewer);
    const viewerOpen = () => !viewer.hidden;
    // The read on its way, so a close or another open stops it.
    let viewing = null;
    let viewerHad = null;
    // What draws each of the open file's two views.
    let viewerViews = null;
    const showView = (name) => {
        viewer.dataset.view = name;
        viewerToggle.textContent = name === 'source' ? 'Rendered' : 'Source';
        viewerBody.scrollTop = 0;
        viewerBody.scrollLeft = 0;
        viewerViews[name]();
    };
    const noViews = () => {
        viewerViews = null;
        viewerToggle.hidden = true;
        delete viewer.dataset.view;
    };
    viewerToggle.addEventListener('click', () => {
        if (viewerViews === null) return;
        showView(viewer.dataset.view === 'source' ? 'rendered' : 'source');
        // What had them may be gone with the other view.
        if (!viewer.contains(document.activeElement)) viewerKeys();
    });
    // A link in a document asks, with a mouse too: its text may name another address than its own.
    const documentLink = (uri) => localLink(uri)?.href ?? safeLink(uri);
    // The link to the machine Enter went down on. It is sent when the key comes up there: the app it
    // opens takes the keys, and one still held would go on pressing what has the focus in its page.
    let keyedLink = null;
    window.addEventListener('keydown', (e) => {
        if (!e.repeat) keyedLink = null;
    }, true);
    // The link's own blur too, as it is on its way down.
    window.addEventListener('blur', () => { keyedLink = null; }, true);
    window.addEventListener('keyup', (e) => {
        if (e.isTrusted !== true || e.key !== 'Enter' || keyedLink === null) return;
        const { a, local } = keyedLink;
        keyedLink = null;
        if (e.target === a) tellLink(e, local, performance.now());
    }, true);
    const openDocumentLink = (href, event) => {
        if (event.isTrusted !== true) return;
        const local = localLink(href);
        if (local !== null && !viewMode && linkKey(event)) {
            keyedLink = { a: event.currentTarget, local };
            return;
        }
        askLink(href, local, event);
        if (event.type === 'keydown' && !linkOffer.hidden) linkCancel.focus();
    };
    const fileView = createFileView(viewerBody, { link: documentLink, open: openDocumentLink });
    // A failure that says the text was no file at all: a slash command, a word, a folder. A press
    // on text there does what it did before paths were links, nothing, rather than open an error.
    // One in the Files panel was a file a moment ago, and says what became of it.
    const NOT_A_FILE = new Set(['not_found', 'invalid_argument', 'unsupported']);
    // The read asked for by the last press, until the engine says what it opened: only then does
    // the viewer show, so text that names no file opens nothing.
    let probing = null;
    function openFile(link, { fromText = false } = {}) {
        if (!readOn()) return;
        if (probing !== null) reads.cancel(probing.id);
        const r = reads.read(stream.swsp, link.path, {
            started: (head) => {
                if (probing === r) {
                    probing = null;
                    showFile(link, r);
                }
                if (viewing !== r) return;
                viewerPath.textContent = homeShort(head.path, head.home);
                viewer.dataset.path = head.path;
                viewerSize = head.size;
                viewerDownload.disabled = false;
            },
        });
        probing = r;
        r.done.then(async (v) => {
            const bytes = v.body === null ? null : new Uint8Array(await v.body.arrayBuffer());
            const file = { path: v.path, size: v.size, bytes };
            const parts = await viewParts(file);
            if (viewing !== r) return;
            viewing = null;
            const views = fileView.views(file, link.line, parts);
            viewer.dataset.kind = views.kind;
            if (views.rendered === null) {
                views.source();
                return;
            }
            viewerViews = views;
            viewerToggle.hidden = false;
            showView(views.first);
        }).catch((e) => {
            if (probing === r) {
                probing = null;
                if (e.code === 'cancelled' || (fromText && NOT_A_FILE.has(e.code))) return;
                // A file there that cannot be read: the viewer says why.
                showFile(link, r);
            }
            if (viewing !== r) return;
            viewing = null;
            viewer.dataset.kind = 'failed';
            fileView.plain(readFailure(e.code));
        });
    }
    // The viewer, for the read r of link: what was open in it closes.
    function showFile(link, r) {
        closeFile(false);
        noViews();
        hideLink();
        if (!viewerOpen()) viewerHad = document.activeElement;
        viewerPath.textContent = link.path;
        viewer.setAttribute('aria-label', link.path);
        viewer.dataset.path = link.path;
        viewerDownload.disabled = true;
        fileView.plain('Opening\u2026');
        viewerBack.hidden = false;
        viewer.hidden = false;
        viewerKeys();
        // A press on the grid gives xterm the keys once it is over: they come back here.
        setTimeout(() => {
            if (viewerOpen() && !viewer.contains(document.activeElement)) viewerKeys();
        }, 0);
        viewing = r;
    }
    function closeFile(keys = true) {
        if (viewing !== null) reads.cancel(viewing.id);
        // A press whose file has not opened yet is let go with the viewer.
        if (keys && probing !== null) {
            reads.cancel(probing.id);
            probing = null;
        }
        viewing = null;
        if (!keys || !viewerOpen()) return;
        // A download is the open file's: it ends with it.
        if (downloading?.from === 'viewer') reads.cancel(downloading.id);
        viewerBack.hidden = true;
        viewer.hidden = true;
        viewerBody.replaceChildren();
        noViews();
        hideLink();
        delete viewer.dataset.kind;
        delete viewer.dataset.path;
        // The keys go back where they were: find's field, or the grid.
        const had = viewerHad;
        viewerHad = null;
        if (had !== null && had !== document.body && had.isConnected && !viewer.contains(had)) had.focus();
        else keysIn();
    }
    // A download reads the file again, whole, on its own stream: what is shown may be only its
    // start. One at a time; closing the viewer stops it.
    let downloading = null;
    let viewerSize = 0;
    const tooLarge = (size) => {
        if (!coarse() || size <= READ.touchMax) return false;
        say(`Over ${sizeText(READ.touchMax)}: too large to download on this device`);
        return true;
    };
    // Saves the file at path, size bytes when it was last seen, null when it was not;
    // progress(fraction). Resolves once it is saved or not; false when it did not start.
    async function download(path, size, from, progress) {
        if (downloading !== null || !readOn()) return false;
        if (size !== null && tooLarge(size)) return false;
        const r = reads.read(stream.swsp, path, { whole: true, progress, started: (head) => { if (tooLarge(head.size)) reads.cancel(r.id); } });
        downloading = { id: r.id, from };
        try {
            const v = await r.done;
            if (v.body === null) throw new FileError('unavailable');
            const url = URL.createObjectURL(new Blob([v.body], { type: 'application/octet-stream' }));
            const a = document.createElement('a');
            a.href = url;
            a.download = downloadName(v.path);
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 60_000);
        } catch (e) {
            if (e.code !== 'cancelled') say(readFailure(e.code));
        } finally {
            downloading = null;
        }
        return true;
    }
    // The machine's files for the Agent view. Whether they are this page's to read is known once
    // its typing stream is, and stays while that is away.
    let agentReads = false;
    const agentMachine = {
        get readable() {
            if (stream?.opened) agentReads = readOn();
            return agentReads && !viewMode;
        },
        read: (path) => (readOn() ? reads.read(stream.swsp, path) : null),
        cancel: (id) => reads.cancel(id),
        why: readFailure,
        list: (path) => (listOn() ? lister.list(stream.swsp, path) : null),
        stopList: (id) => lister.cancel(id),
        whyList: listFailure,
        get hidden() { return choices.hidden; },
        set hidden(on) { showHidden(on); },
        download: (path, size, progress) => download(path, size, 'agent', progress),
        copyPath,
        paths: pathLinks,
        link: documentLink,
        open: openDocumentLink,
    };
    viewerDownload.addEventListener('click', async () => {
        const path = viewer.dataset.path;
        if (downloading !== null || path === undefined) return;
        viewerDownload.disabled = true;
        await download(path, viewerSize, 'viewer', (p) => { viewerDownload.textContent = `${Math.floor(p * 100)}%`; });
        viewerDownload.textContent = 'Download';
        viewerDownload.disabled = !viewerOpen();
    });
    viewerClose.addEventListener('click', () => closeFile());
    viewer.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        if (linkOffer.hidden) closeFile();
        else hideLink();
    });
    // A path pressed with Ctrl (Cmd on a Mac), or tapped: the viewer opens at its line.
    function openPath(event, link) {
        // A touch's own mouse events: the tap has opened it already.
        if (performance.now() - touchedAt < 1000) return;
        if (event?.isTrusted !== true || linkAction(event, { mac, touch: coarse(), view: viewMode }) === null) return;
        openFile(link, { fromText: true });
    }
    function pathHover(link) {
        overLink = true;
        el.title = linkTitle(link.path, { mac, touch: coarse() });
        if (tapping && tapEvent?.isTrusted === true && readOn()) openFile(link, { fromText: true });
    }

    // The Files panel: the folders of the machine, from the terminal's own, read only. Opened
    // from the pane's menu (the files message), only on the stream whose SYN reply offers
    // listings, the owner's typing one. Over the right of the pane, so the terminal keeps its
    // size and a full-screen program is not redrawn; beside the terminal, which is then narrower,
    // with Keep open; the whole frame on a phone. A file opens in the viewer; Esc gives the keys
    // back to the terminal, and closes the panel where it is not kept open.
    const lister = new FolderLister({ resource: () => frame.resourceId });
    const listOn = () => readOn() && stream.list === true;
    const filesPanel = document.createElement('div');
    filesPanel.className = 'lem-files';
    filesPanel.setAttribute('role', 'dialog');
    filesPanel.setAttribute('aria-label', 'Files');
    filesPanel.hidden = true;
    const filesBar = document.createElement('div');
    filesBar.className = 'lem-files-bar';
    const filesUp = viewerButton('↑', 'Up');
    const filesName = document.createElement('span');
    filesName.className = 'lem-files-name';
    const filesPath = document.createElement('bdi');
    filesName.append(filesPath);
    const filesKeep = viewerButton('Keep open');
    filesKeep.className = 'lem-files-word';
    const filesClose = viewerButton('×', 'Close files');
    filesBar.append(filesUp, filesName, filesKeep, filesClose);
    const filesFilter = document.createElement('input');
    filesFilter.className = 'lem-files-filter';
    filesFilter.type = 'search';
    filesFilter.placeholder = 'Filter';
    filesFilter.setAttribute('aria-label', 'Filter');
    filesFilter.autocomplete = 'off';
    filesFilter.spellcheck = false;
    const filesHidden = viewerButton('Hidden files');
    filesHidden.className = 'lem-files-word';
    const filesTools = document.createElement('div');
    filesTools.className = 'lem-files-tools';
    filesTools.append(filesFilter, filesHidden);
    const filesList = document.createElement('div');
    filesList.className = 'lem-files-list';
    filesList.setAttribute('role', 'list');
    const filesNote = document.createElement('p');
    filesNote.className = 'lem-files-note';
    filesNote.setAttribute('role', 'status');
    // Under the list, which does not move as it appears.
    const filesGo = viewerButton("Go to terminal's folder");
    filesGo.className = 'lem-files-word lem-files-go';
    filesGo.hidden = true;
    filesPanel.append(filesBar, filesTools, filesList, filesGo, filesNote);
    filesPanel.tabIndex = -1;
    document.body.append(filesPanel);
    const filesOpen = () => !filesPanel.hidden;
    function filesKeys() {
        return filesOpen() && filesPanel.contains(document.activeElement);
    }
    const FILES_KEY = 'lem.term.files.v1';
    let choices = filesChoices(null);
    try {
        choices = filesChoices(localStorage.getItem(FILES_KEY));
    } catch (e) {
    }
    const keepChoices = () => {
        try {
            localStorage.setItem(FILES_KEY, JSON.stringify(choices));
        } catch (e) {
        }
    };
    // One class moves the terminal's edge, so the program is told one size. A hidden frame may be
    // 0 wide, which says nothing of its pane.
    const dockFiles = () => {
        if (window.innerWidth === 0) return;
        const size = paneSize(window.innerWidth);
        const keep = size !== null && choices.dock[size];
        filesKeep.hidden = size === null;
        filesKeep.setAttribute('aria-pressed', String(keep));
        document.body.classList.toggle('lem-files-docked', keep && filesOpen());
    };
    window.addEventListener('resize', dockFiles);
    // A touch screen's keyboard would cover the list: there the panel takes the keys, not its
    // filter.
    const filesFocus = () => (coarse() ? filesPanel : filesFilter).focus({ preventScroll: true });
    // The terminal's folder when the panel last went to it, and as the engine last said. Asked
    // once output has been quiet a while, as after a cd, and only while the panel is open.
    let folderWas = null;
    let folderNow = null;
    let folderTimer = 0;
    let folderAsked = -Infinity;
    const drawGo = () => {
        filesGo.hidden = folderNow === null || folderNow === folderWas || folderNow === shownDir?.path;
    };
    const askFolder = async () => {
        if (!filesOpen() || !filesOn()) return;
        const asked = performance.now();
        folderAsked = asked;
        try {
            const { folder } = await files.folder(stream.swsp);
            // Asked again, or gone to the terminal's folder, meanwhile.
            if (folderAsked !== asked || !filesOpen()) return;
            folderNow = folder;
            drawGo();
        } catch (e) {
        }
    };
    const folderSoon = () => {
        if (!filesOpen()) return;
        clearTimeout(folderTimer);
        folderTimer = setTimeout(askFolder, Math.max(500, folderAsked + 3000 - performance.now()));
    };
    // An Enter held down as the keys come back to the grid, from Insert path or a close button,
    // repeats there, and would run what was just typed: one first pressed outside it is not the
    // grid's until it is pressed again.
    let enterOutside = false;
    window.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        const grid = el.contains(e.target);
        if (!e.repeat) enterOutside = !grid;
        else if (enterOutside && grid) {
            e.preventDefault();
            e.stopImmediatePropagation();
        }
    }, true);
    // One at a time: a held Enter presses the button again before the folder is known.
    let inserting = false;
    async function insertPath(path) {
        if (inserting) return;
        const s = stream;
        if (!listOn() || kept) {
            say(listFailure('disconnected'));
            return;
        }
        inserting = true;
        // The folder of now, which a relative path is read from; the whole path where it is not known.
        let folder = null;
        try {
            ({ folder } = await files.folder(s.swsp));
        } catch (e) {
        }
        inserting = false;
        if (stream !== s || !listOn()) {
            say(listFailure('disconnected'));
            return;
        }
        const text = insertedPath(path, folder);
        if (text === null) {
            say('This path cannot be typed');
            return;
        }
        // Nothing typed leaves while the agent view holds the keys (send): said, not lost.
        if (holdsKeys()) {
            say('Open the terminal to insert a path');
            return;
        }
        if (paneSize(window.innerWidth) === null) closeFiles();
        if (document.hasFocus()) term.focus();
        term.paste(cleanPaste(text));
    }
    function copyPath(path) {
        say(typeablePath(path) && copyText(path) && copied ? 'Path copied' : 'The path could not be copied');
    }
    // A row's actions, in words, under it: one row's at a time.
    let actionsRow = null;
    const closeActions = () => {
        if (actionsRow === null) return;
        actionsRow.querySelector('.lem-files-actions')?.remove();
        actionsRow.querySelector('.lem-files-more').setAttribute('aria-expanded', 'false');
        actionsRow = null;
    };
    const openActions = (row, e, path) => {
        const was = actionsRow;
        closeActions();
        if (was === row) return;
        actionsRow = row;
        row.querySelector('.lem-files-more').setAttribute('aria-expanded', 'true');
        const actions = document.createElement('div');
        actions.className = 'lem-files-actions';
        const act = (label, fn) => {
            const b = viewerButton(label);
            b.className = 'lem-files-word';
            b.addEventListener('click', () => fn(b));
            actions.append(b);
        };
        act('Insert path', () => insertPath(path));
        act('Copy path', () => copyPath(path));
        if (e.kind === 'file') {
            act('Download', async (b) => {
                if (downloading !== null) return;
                b.disabled = true;
                await download(path, e.size, 'files', (p) => { b.textContent = `${Math.floor(p * 100)}%`; });
                b.textContent = 'Download';
                b.disabled = false;
            });
        }
        row.append(actions);
        actions.scrollIntoView({ block: 'nearest' });
    };
    // The listing shown, and the one on its way.
    let shownDir = null;
    let listing = null;
    const filesSay = (text) => {
        filesNote.textContent = text;
        filesNote.hidden = text === '';
    };
    const drawList = () => {
        const want = filesFilter.value.trim().toLowerCase();
        filesList.replaceChildren();
        actionsRow = null;
        filesHidden.setAttribute('aria-pressed', String(choices.hidden));
        if (shownDir === null) return;
        const seen = seenEntries(shownDir.entries, choices.hidden);
        const rows = sortedEntries(seen).filter((e) => want === '' || e.name.toLowerCase().includes(want));
        const now = Date.now();
        for (const e of rows) {
            const row = document.createElement('div');
            row.className = 'lem-files-row';
            row.setAttribute('role', 'listitem');
            row.dataset.kind = e.kind;
            if (e.name.startsWith('.')) row.dataset.dot = '';
            const open = document.createElement('button');
            open.type = 'button';
            open.className = 'lem-files-open';
            const name = document.createElement('bdi');
            name.className = 'lem-files-entry';
            name.textContent = e.kind === 'dir' ? `${e.name}/` : e.name;
            const meta = document.createElement('span');
            meta.className = 'lem-files-meta';
            meta.textContent = e.kind === 'file' ? `${byteSize(e.size)} · ${whenText(e.mtime, now)}`
                : e.kind === 'dir' ? whenText(e.mtime, now) : otherKind(e);
            open.append(name, meta);
            // A link is not followed, and nothing but a file or a folder is opened.
            if (e.kind !== 'file' && e.kind !== 'dir') open.disabled = true;
            const path = childOf(shownDir.path, e.name);
            row.dataset.path = path;
            open.addEventListener('click', () => {
                if (e.kind === 'dir') listDir(path);
                else if (e.kind === 'file') openFile({ path, line: 0 });
            });
            const more = viewerButton('⋯', `More: ${e.name}`);
            more.className = 'lem-files-more';
            more.setAttribute('aria-expanded', 'false');
            more.addEventListener('click', () => openActions(row, e, path));
            row.append(open, more);
            filesList.append(row);
        }
        filesSay(folderNote(shownDir, seen.length, rows.length));
    };
    // Lists path (null the terminal's folder, '~' home) in place of what is shown.
    function listDir(path) {
        if (!listOn()) {
            say(listFailure('disconnected'));
            return;
        }
        if (listing !== null) lister.cancel(listing.id);
        const r = lister.list(stream.swsp, path);
        listing = r;
        listing.path = path;
        filesPanel.setAttribute('aria-busy', 'true');
        r.done.then((doc) => {
            if (listing !== r) return;
            listing = null;
            filesPanel.removeAttribute('aria-busy');
            const fresh = shownDir === null || shownDir.path !== doc.path;
            shownDir = doc;
            filesPanel.dataset.path = doc.path;
            filesPath.textContent = homeShort(doc.path, doc.home);
            filesUp.disabled = parentOf(doc.path) === null;
            if (fresh) filesFilter.value = '';
            if (path === null) {
                folderWas = doc.path;
                folderNow = doc.path;
                folderAsked = performance.now();
            }
            drawGo();
            drawList();
            if (fresh && filesKeys()) filesFocus();
        }).catch((e) => {
            if (listing !== r) return;
            listing = null;
            filesPanel.removeAttribute('aria-busy');
            if (e.code !== 'cancelled') say(listFailure(e.code));
            // Nothing shown yet: the panel says why in place of a list.
            if (shownDir === null) filesSay(listFailure(e.code));
        });
    }
    function openFiles() {
        if (!listOn()) {
            say(noFilesNote(!viewMode && stream !== null && stream.opened, stream?.filesRestart === true));
            return;
        }
        if (!filesOpen()) {
            filesPanel.hidden = false;
            dockFiles();
            shownDir = null;
            folderWas = null;
            folderNow = null;
            drawGo();
            drawList();
            filesPath.textContent = '';
            filesUp.disabled = true;
            filesSay('');
            listDir(null);
        }
        filesFocus();
    }
    function closeFiles() {
        if (!filesOpen()) return;
        if (listing !== null) lister.cancel(listing.id);
        listing = null;
        if (downloading?.from === 'files') reads.cancel(downloading.id);
        const had = filesKeys();
        filesPanel.hidden = true;
        dockFiles();
        shownDir = null;
        clearTimeout(folderTimer);
        drawList();
        delete filesPanel.dataset.path;
        if (had) keysIn();
    }
    filesUp.addEventListener('click', () => {
        // From the folder on its way, if one is: Up pressed twice goes up twice.
        const from = listing?.path?.startsWith('/') ? listing.path : shownDir?.path;
        const up = from === undefined ? null : parentOf(from);
        if (up !== null) listDir(up);
    });
    filesClose.addEventListener('click', () => closeFiles());
    filesFilter.addEventListener('input', () => drawList());
    function showHidden(on) {
        choices.hidden = on;
        keepChoices();
        drawList();
    }
    filesHidden.addEventListener('click', () => showHidden(!choices.hidden));
    filesKeep.addEventListener('click', () => {
        const size = paneSize(window.innerWidth);
        if (size === null) return;
        choices.dock[size] = !choices.dock[size];
        keepChoices();
        dockFiles();
    });
    filesGo.addEventListener('click', () => listDir(null));
    const rowButtons = () => [...filesList.querySelectorAll('button')].filter((b) => !b.disabled);
    filesPanel.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            if (document.body.classList.contains('lem-files-docked')) term.focus();
            else closeFiles();
            return;
        }
        if (e.key === 'Enter' && (mac ? e.metaKey : e.ctrlKey)) {
            // The row the keys are on, or from the filter the first.
            e.preventDefault();
            if (e.repeat) return;
            const path = (document.activeElement.closest('.lem-files-row') ?? filesList.firstElementChild)?.dataset.path;
            if (path !== undefined) insertPath(path);
            return;
        }
        const buttons = rowButtons();
        const at = buttons.indexOf(document.activeElement);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            if (buttons.length === 0) return;
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : -1;
            const next = at === -1 ? (step > 0 ? 0 : buttons.length - 1) : at + step;
            if (next < 0) filesFilter.focus();
            else buttons[Math.min(next, buttons.length - 1)].focus();
            return;
        }
        if (e.key === 'Enter' && e.target === filesFilter) {
            // The first that matches opens.
            e.preventDefault();
            filesList.querySelector('.lem-files-open:not(:disabled)')?.click();
            return;
        }
        if (e.key === 'Backspace' && e.target !== filesFilter && !filesUp.disabled) {
            e.preventDefault();
            filesUp.click();
        }
    });

    term.onWriteParsed(() => {
        agentView?.place();
        agentStart?.step();
    });

    // The conversation of a coding agent in this terminal (agent-view.js), and what it needs of
    // this page. Loaded the first time an engine offers its stream, never otherwise.
    // Front: it is in the terminal's place. Keys: the frame's keys are its own.
    function agentFront() { return agentView?.front === true; }
    function agentKeys() { return agentView?.keys === true; }
    function openAgent() {
        if (agentView !== null) {
            agentView.connect(stream.swsp);
            return;
        }
        if (agentLoading) return;
        agentLoading = true;
        // agent-view.js imports it: asked for beside it, not a trip to the server later.
        import('./markdown.js').catch(() => {});
        const css = document.createElement('link');
        css.rel = 'stylesheet';
        css.href = new URL('./agent.css', import.meta.url).href;
        // Never shown without its styles: the grid beneath would be neither hidden nor moved.
        const styled = new Promise((resolve, reject) => {
            css.onload = resolve;
            css.onerror = reject;
        });
        document.head.append(css);
        Promise.all([import('./agent-view.js'), styled]).then(([m]) => {
            agentView = new m.AgentView({
                host: {
                    resource: () => frame.resourceId,
                    link: documentLink,
                    open: openDocumentLink,
                    copy: putText,
                    machine: agentMachine,
                    focusTerminal: () => focusGrid(),
                    grid: (node) => el.contains(node) || hv.contains(node),
                    bare: (px) => {
                        const b = term.buffer.active;
                        const n = Math.ceil(px / (el.clientHeight / term.rows));
                        for (let y = Math.max(0, term.rows - n); y < term.rows; y++) {
                            const line = b.getLine(b.viewportY + y);
                            for (let x = 0; x < term.cols; x++) if ((line?.getCell(x)?.getChars() ?? '').trim() !== '') return false;
                        }
                        return true;
                    },
                    leaveTerminal: () => {
                        if (menuOpen()) closeMenu();
                        closeHistory(false);
                        if (!findBar.hidden) findShut(false);
                    },
                    laid: () => {
                        keybar.update();
                        layPane();
                    },
                    tell: (state, layout, session) => frame.post({ v: 1, t: 'agent', state, layout, ...(session === null ? {} : { session }) }),
                    mark: (s) => tellAgentStatus(s),
                    files: agentFiles,
                },
            });
            agentView.look(look);
            if (agentPush !== null) agentView.push(agentPush);
            agentView.panes(agentPanes);
            if (agentOpens !== null) agentView.open(agentOpens);
            firstMessage();
            // The stream may have ended, or become another's, meanwhile.
            if (stream?.agent === true) agentView.connect(stream.swsp);
        }).catch(() => {
            agentLoading = false;
            css.remove();
        });
    }

    // The question about the Claude Code plugin (agent-ask.js), loaded where an engine offers it.
    let agentAsk = null;
    let askLoading = false;
    function askKeys() { return agentAsk?.keys === true; }
    function offerAsk() {
        if (agentAsk !== null) {
            agentAsk.connect(stream.swsp);
            return;
        }
        if (askLoading) return;
        askLoading = true;
        import('./agent-ask.js').then(({ AgentAsk }) => {
            agentAsk = new AgentAsk({ host: {
                resource: () => frame.resourceId,
                offer: (on) => frame.post({ v: 1, t: 'agent_setup', on }),
                closed: () => keysIn(),
                gone: () => agentStart?.answered(),
            } });
            agentAsk.look(look.theme);
            // The stream may have ended, or become another's, meanwhile.
            if (stream?.agentSetup === true) agentAsk.connect(stream.swsp);
            agentStart?.step();
        }).catch(() => { askLoading = false; });
    }

    // A new session the dashboard asked for in this terminal (agent-start.js), null for none.
    let agentStart = null;
    let promptLine = null;
    let startOver = false;
    let startShow = null;
    // Words in an input method, and not in the terminal yet.
    let composing = false;
    let composedSoon = 0;
    term.textarea?.addEventListener('compositionstart', () => {
        clearTimeout(composedSoon);
        composing = true;
        agentStart?.step();
    });
    // After xterm has sent them, which it does in a turn of its own.
    const composed = () => {
        clearTimeout(composedSoon);
        composedSoon = setTimeout(() => {
            composing = false;
            agentStart?.step();
        }, 0);
    };
    term.textarea?.addEventListener('compositionend', composed);
    term.textarea?.addEventListener('blur', composed);
    function firstMessage() {
        if (agentStart === null) agentView?.begin(null);
        else agentView?.begin({ text: agentStart.text, sends: () => agentStart?.sends === true, taken: () => agentStart?.end() });
    }
    function startAgent(agent, what, text, again) {
        import('./agent-start.js').then((m) => {
            if (startOver || agentStart?.begun === true) return;
            agentStart?.drop();
            promptLine ??= new m.PromptLine();
            startShow ??= m.startStrip({
                start: () => {
                    agentStart?.press();
                    keysIn();
                },
                copy: () => {
                    if (agentStart !== null) writeNow(agentStart.text);
                    keysIn();
                },
                dismiss: () => {
                    agentStart?.end();
                    keysIn();
                },
            });
            agentStart = new m.AgentStart({ agent, name: agentNames(agent).short, what, text, again, touched: personTyped, host: {
                opened: () => stream !== null && stream.opened && !kept,
                asks: () => stream?.agentSetup === true,
                ask: () => agentAsk,
                agent: () => stream?.agent === true,
                prompt: () => m.atPrompt(term, drawing === null),
                changed: () => promptLine.changed(term, drawing === null),
                held: () => composing || dictation?.holding === true,
                full: () => term.buffer.active.type !== 'normal',
                type: (line) => send(TAG_STDIN, new TextEncoder().encode(line)),
                show: startShow,
                told: (is) => {
                    frame.post({ v: 1, t: 'agent_started', is });
                    if (is !== 'done') return;
                    agentStart = null;
                    startOver = true;
                    firstMessage();
                },
            } });
            firstMessage();
        }).catch(() => {});
    }

    // The machine's live agent sessions (agent-sessions.js), told to the dashboard over this
    // terminal's connection while it asks, so that it needs none of its own to the machine.
    let sessions = null;
    let sessionsOn = null;
    let sessionsWanted = [false];
    let sessionsLoading = false;
    function askSessions(on, panes) {
        sessionsWanted = [on, panes];
        if (sessions !== null) {
            sessions.want(on, panes);
            return;
        }
        if (!on || sessionsLoading) return;
        sessionsLoading = true;
        import('./agent-sessions.js').then(({ SessionsStream }) => {
            sessions = new SessionsStream({ resource: () => frame.resourceId, post: (m) => frame.post(m) });
            // What was asked for, and connected, meanwhile.
            sessions.want(...sessionsWanted);
            if (sessionsOn !== null) sessions.connect(sessionsOn);
        }).catch(() => {
            sessionsLoading = false;
            frame.post({ v: 1, t: 'sessions', s: 'cannot' });
        });
    }

    // What the terminal's programs want opened (open-stream.js), for the dashboard to ask about.
    let opens = null;
    let opensLoading = false;
    function takeOpens() {
        if (opens !== null) {
            opens.connect(stream.swsp);
            return;
        }
        if (opensLoading) return;
        opensLoading = true;
        import('./open-stream.js').then(({ OpenStream }) => {
            opens = new OpenStream({ resource: () => frame.resourceId, post: (m) => frame.post(m) });
            // The stream may have ended, or become another's, meanwhile.
            if (stream?.opens === true) opens.connect(stream.swsp);
        }).catch(() => {
            opensLoading = false;
        });
    }

    // The engine's notices (who joined a shared terminal, program copy paused): a line of their
    // own, where no note a program can cause replaces it, and not in the grid, where a program
    // could print one. A name is a box of its own, isolated in direction, so nothing in a name
    // reads as the words around it. The words are always whole: only a name is cut, and where
    // the line does not fit with each name still readable, the notice is said without names.
    // One shows at a time, for its whole time; of those that come meanwhile the latest waits its
    // turn and the others are dropped.
    const noticeLine = document.createElement('div');
    noticeLine.className = 'lem-notice';
    noticeLine.setAttribute('role', 'status');
    noticeLine.hidden = true;
    document.body.append(noticeLine);
    let noticeAt = -Infinity;
    let noticeNext = null;
    let noticeTimer = 0;
    const drawNotice = (parts) => {
        noticeLine.replaceChildren(...parts.map((p) => {
            const piece = document.createElement(p.name ? 'bdi' : 'span');
            piece.className = p.name ? 'lem-notice-name' : 'lem-notice-words';
            piece.textContent = p.t;
            return piece;
        }));
        // A short name is not cut to make room for a long one, and a long one keeps a readable start.
        for (const n of noticeLine.querySelectorAll('.lem-notice-name')) n.style.minWidth = `${Math.min(n.scrollWidth, NOTICE.nameMin)}px`;
        return noticeLine.scrollWidth <= noticeLine.clientWidth;
    };
    const showNotice = (items) => {
        const wait = noticeDelay(noticeAt, performance.now());
        if (wait > 0) {
            if (noticeNext === null) {
                setTimeout(() => {
                    const p = noticeNext;
                    noticeNext = null;
                    if (p.length > 0) showNotice(p);
                }, wait);
            }
            noticeNext = items;
            return;
        }
        noticeAt = performance.now();
        // Shown first: a hidden line has no width to fit to.
        noticeLine.hidden = false;
        if (!drawNotice(noticeParts(items)) && !drawNotice(noticeSummary(items))) drawNotice(NOTICE_SHORT);
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => { noticeLine.hidden = true; }, NOTICE.showFor);
    };
    // A notice that waited is of the attachment it came on.
    const dropNotice = () => {
        if (noticeNext !== null) noticeNext = [];
    };

    // Set as xterm reaches a snapshot's begin and cleared as it reaches its end: what a snapshot
    // holds is the terminal's past, so its title and program state are told once, at the end,
    // and it copies nothing. The grid is hidden meanwhile: no half-drawn screen shows.
    let drawing = null;
    const snapshotBegin = (parsed) => {
        term.write('', () => {
            drawing = { title: '', status: 'none' };
            el.classList.add('lem-loading');
        });
        term.write(SNAPSHOT_RESET, parsed);
    };
    // Called at every end of a stream too, whatever the stream was, and before a new session's
    // first bytes: nothing of a snapshot's state outlives it, and a sequence left open by one
    // stream is never finished by the next.
    const snapshotEnd = (whole, parsed) => {
        term.write(SNAPSHOT_END, () => {
            const d = drawing;
            drawing = null;
            el.classList.remove('lem-loading');
            parsed?.();
            if (d === null || !whole) return;
            tellTitle(d.title);
            tellStatus(d.status);
        });
    };

    let lastInput = -Infinity;
    const inputAt = (e) => {
        if (e.isTrusted) lastInput = performance.now();
    };
    for (const type of ['keydown', 'pointerdown', 'pointerup', 'touchend']) {
        window.addEventListener(type, inputAt, { capture: true, passive: true });
    }
    let copyAllowed = false;
    let dCopyAllowed = false;
    let dCopyOff = false;
    let copyOff = false;
    let copyPaused = false;
    // Stale once a later write came while asking, so Allow never writes a text other than the one
    // that asked.
    let copyPending = null;
    let lastAsk = -Infinity;
    let askAt = null;
    const COPIED = 'Copied by a program in this terminal';
    // Said once and kept up while it repeats: a noisy program cannot make it flicker or be read out
    // again and again.
    const keepSaying = (text) => {
        if (!note.hidden && note.textContent === text) {
            clearTimeout(noteTimer);
            noteTimer = setTimeout(() => { note.hidden = true; }, 4000);
        } else {
            say(text);
        }
    };
    const copiedNote = () => keepSaying(COPIED);
    const PAUSED = 'A program tried to copy: Program copy is off.';
    // Safari, and Firefox once its activation lapses, refuse a write outside a gesture: the tap on
    // Copy writes it.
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
    // The target is text, never markup.
    const linkOffer = document.createElement('div');
    linkOffer.className = 'lem-copy-offer lem-link-offer';
    linkOffer.setAttribute('role', 'dialog');
    linkOffer.setAttribute('aria-label', 'Open link');
    linkOffer.hidden = true;
    const linkLine = document.createElement('span');
    const linkTarget = document.createElement('span');
    linkTarget.className = 'lem-link-target';
    linkLine.append('Open ', linkTarget, '?');
    const linkOpen = document.createElement('button');
    linkOpen.type = 'button';
    linkOpen.textContent = 'Open';
    const linkCancel = document.createElement('button');
    linkCancel.type = 'button';
    linkCancel.className = 'lem-quiet';
    linkCancel.textContent = 'Cancel';
    const linkButtons = document.createElement('span');
    linkButtons.append(linkCancel, linkOpen);
    linkOffer.append(linkLine, linkButtons);
    document.body.append(linkOffer);
    let linkHref = null;
    let linkTimer = 0;
    const hideLink = () => {
        linkHref = null;
        linkOffer.hidden = true;
        clearTimeout(linkTimer);
    };
    let linkAt = 0;
    const offerLink = (href) => {
        linkHref = href;
        linkTarget.textContent = href;
        linkOffer.hidden = false;
        // A long address scrolls in the line: its start, the host, is what is seen first.
        linkLine.scrollTop = 0;
        linkAt = performance.now();
        clearTimeout(linkTimer);
        linkTimer = setTimeout(() => {
            const had = linkOffer.contains(document.activeElement);
            hideLink();
            if (had && viewerOpen()) viewerKeys();
        }, 15000);
    };
    linkOpen.addEventListener('click', () => {
        // The second press of a double click on a link under the question is no answer to it.
        if (performance.now() - linkAt < LINK_ANSWER_MS) return;
        const href = linkHref;
        hideLink();
        if (href !== null) window.open(href, '_blank', 'noopener,noreferrer');
        if (viewerOpen()) viewerKeys();
    });
    linkCancel.addEventListener('click', () => {
        hideLink();
        if (viewerOpen()) viewerKeys();
    });
    linkOffer.addEventListener('keydown', (e) => {
        // The Enter that asked, still held, is no answer.
        if (e.key === 'Enter' && e.repeat) e.preventDefault();
        if (e.key !== 'Escape' || !viewerOpen()) return;
        e.preventDefault();
        e.stopPropagation();
        hideLink();
        viewerKeys();
    });

    const findBar = document.createElement('div');
    findBar.className = 'lem-find';
    findBar.setAttribute('role', 'search');
    findBar.hidden = true;
    const findInput = document.createElement('input');
    findInput.type = 'text';
    findInput.placeholder = 'Find';
    findInput.setAttribute('aria-label', 'Find in terminal');
    for (const [k, v] of Object.entries({ autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search' })) {
        findInput.setAttribute(k, v);
    }
    const findCount = document.createElement('span');
    findCount.className = 'lem-find-count';
    findCount.setAttribute('aria-live', 'polite');
    const findButton = (label, aria) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.setAttribute('aria-label', aria);
        b.addEventListener('mousedown', (e) => e.preventDefault());
        return b;
    };
    const findPrev = findButton('↑', 'Previous match');
    const findNext = findButton('↓', 'Next match');
    const findClose = findButton('×', 'Close find');
    const findHint = document.createElement('div');
    findHint.className = 'lem-find-hint';
    findHint.textContent = 'Searches what is on screen. Scrolling back to the history closes find.';
    findBar.append(findInput, findCount, findPrev, findNext, findClose, findHint);
    document.body.append(findBar);
    const findOpts = { decorations: FIND.decorations };
    const findShow = (r) => {
        findCount.textContent = findInput.value === '' ? '' : findCountText(r.resultIndex, r.resultCount);
    };
    searcher?.onDidChangeResults(findShow);
    // With the rows drawn, find is the machine's (term-rows.js); else xterm.js's search addon.
    const finder = () => (rowsView?.on ? rowsView.searcher : searcher);
    const findGo = (back) => {
        const q = findInput.value;
        if (q === '') {
            finder()?.clearDecorations();
            findCount.textContent = '';
            return;
        }
        if (back) finder()?.findPrevious(q, findOpts);
        else finder()?.findNext(q, findOpts);
    };
    const findOpen = (text = '') => {
        if (searcher === null) return;
        // The history view would cover the matches.
        closeHistory(false);
        findBar.hidden = false;
        findHint.hidden = snapshot() || rowsView?.on || term.buffer.active.type !== 'alternate';
        if (text !== '') findInput.value = text;
        findInput.focus();
        findInput.select();
        if (findInput.value !== '') findGo(false);
    };
    const findShut = (focus = true) => {
        if (findBar.hidden) return;
        if (document.activeElement === findInput) findInput.blur();
        findBar.hidden = true;
        finder()?.clearDecorations();
        findCount.textContent = '';
        if (focus) term.focus();
    };
    findInput.addEventListener('input', () => {
        if (findInput.value === '') findGo(false);
        else finder()?.findNext(findInput.value, { ...findOpts, incremental: true });
    });
    findInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            findGo(e.shiftKey);
        } else if (e.key === 'Escape') {
            e.preventDefault();
            findShut();
        }
    });
    findPrev.addEventListener('click', () => findGo(true));
    findNext.addEventListener('click', () => findGo(false));
    findClose.addEventListener('click', findShut);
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
    let lastWrite = -Infinity;
    let writeTimer = 0;
    let writeNext = null;
    const programWrite = (text) => {
        copyPending = null;
        writeNext = text;
        if (writeTimer !== 0) return;
        const wait = lastWrite + PROGRAM_COPY.every - performance.now();
        // Checked again as a held write goes: still allowed, focused and shown.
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
    // An Off then On inside PROGRAM_COPY.every releases nothing.
    const dropWrite = () => {
        if (writeTimer !== 0) clearTimeout(writeTimer);
        writeTimer = 0;
        writeNext = null;
    };
    // A read ('?') is never answered. Always handled (true), so xterm does nothing more with it.
    term.parser.registerOscHandler(52, (data) => {
        if (viewMode || drawing !== null) return true;
        const r = programCopy(data);
        if (r.kind === 'query' || r.kind === 'invalid') return true;
        const now = performance.now();
        if (!document.hasFocus() || document.visibilityState !== 'visible' || now - lastInput > PROGRAM_COPY.window) return true;
        if (r.kind === 'big') {
            say('A program tried to copy more than 100 KB: nothing was copied.');
            return true;
        }
        if (!copyAllowed) {
            if (copyPaused) {
                keepSaying(PAUSED);
                return true;
            }
            // The question is the dashboard's, in its own chrome: this frame can ask, never answer.
            if (copyPending === null || now - copyPending.at > PROGRAM_COPY.offerFor) copyPending = { text: r.text, at: now, stale: false };
            else copyPending.stale = true;
            if (now - lastAsk >= PROGRAM_COPY.askEvery) {
                lastAsk = now;
                askAt = now;
                frame.post({ v: 1, t: 'copy_ask' });
            }
            return true;
        }
        programWrite(r.text);
        return true;
    });

    // One scroll in flight, and at most one an animation frame: each is a tmux call on the engine.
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
        if (histRoute() === 'tmux') {
            if (canScroll === null || kept) return;
            if (!canScroll) {
                if (!viewMode && stream !== null && note.hidden) say('Scrolling back here needs Lem Engine v0.1.4 or newer: run the Lem installer again on this machine, then reopen this terminal.');
                return;
            }
            tmuxLines += steps;
            flushTmux();
            return;
        }
        // A program on the rows' alternate screen that reads no mouse: the drag is its cursor keys,
        // a key a row, as a wheel there is.
        if (rowsView?.on && term.modes.mouseTrackingMode === 'none' && term.buffer.active.type === 'alternate') {
            rowsView.dragKeys(steps);
            return;
        }
        // Not a wheel event: xterm 6 scrolls a wheel line by its own sensitivity, several rows.
        if (term.modes.mouseTrackingMode === 'none') {
            term.scrollLines(-steps);
            return;
        }
        // At the screen, from which it reaches xterm's listener on its element.
        // With the rows drawn, at the rows: the cell under the finger is the rows' cell.
        const screen = rowsView?.on ? rowsView.r.root : term.element.querySelector('.xterm-screen') ?? term.element;
        for (let i = 0; i < Math.abs(steps); i++) {
            screen.dispatchEvent(new WheelEvent('wheel', {
                deltaY: steps > 0 ? -1 : 1, deltaMode: WheelEvent.DOM_DELTA_LINE,
                clientX: x, clientY: y, bubbles: true, cancelable: true,
            }));
        }
    };
    let glide = 0;
    const stopGlide = () => {
        cancelAnimationFrame(glide);
        glide = 0;
    };
    // Typed input while tmux shows its history returns it to the live screen first, as xterm's
    // scrollOnUserInput would.
    function live() {
        if (scrolledBack === 0 && tmuxLines === 0) return;
        clearTimeout(scrollWait);
        scrollWait = 0;
        tmuxLines = 0;
        scrolledBack = 0;
        stopGlide();
        send(TAG_SCROLL, scrollPayload(0));
    }
    let carry = 0;
    // The grid as drawn: the rows where they draw it (their cell is whole device pixels, and may
    // be a little smaller than xterm.js's), else xterm.js's screen.
    const gridEl = () => (rowsView?.on ? rowsView.r.root : term.element?.querySelector('.xterm-screen'));
    const rowHeight = () => {
        const screen = gridEl();
        return screen && term.rows > 0 ? screen.clientHeight / term.rows : 0;
    };
    // A row as drawn, scaled or not: what a finger travels over.
    const drawnRow = () => rowHeight() * gridScale;
    const travel = (dy, x, y) => {
        const r = dragSteps(carry, dy, drawnRow());
        carry = r.carry;
        step(r.steps, x, y);
    };
    const startGlide = (v, x, y, to = travel) => {
        let last = performance.now();
        const frame = (now) => {
            const r = momentum(v, Math.max(0, now - last));
            last = now;
            v = r.v;
            to(r.dy, x, y);
            glide = Math.abs(v) >= MOMENTUM.min ? requestAnimationFrame(frame) : 0;
        };
        glide = requestAnimationFrame(frame);
    };

    let sel = null;
    // Copy copies nothing if the program has since drawn other text into those cells.
    let selText = '';
    let barOn = false;
    const screenBox = () => gridEl().getBoundingClientRect();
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
    const findSelButton = document.createElement('button');
    findSelButton.type = 'button';
    findSelButton.textContent = 'Find';
    const pasteField = document.createElement('textarea');
    pasteField.className = 'lem-paste';
    pasteField.rows = 1;
    pasteField.placeholder = 'Paste';
    pasteField.setAttribute('aria-label', 'Paste');
    // The fields only take a paste or a key for the shell: no suggestions, corrections or Writing
    // Tools.
    const FIELD_ATTRS = { autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', writingsuggestions: 'false' };
    for (const [k, v] of Object.entries(FIELD_ATTRS)) {
        pasteField.setAttribute(k, v);
    }
    bar.append(copyButton, findSelButton, pasteField);
    const handles = [0, 1].map(() => {
        const h = document.createElement('div');
        h.className = 'lem-handle';
        h.hidden = true;
        return h;
    });
    document.body.append(bar, ...handles);
    const pasteLayer = document.createElement('textarea');
    pasteLayer.className = 'lem-paste-layer';
    pasteLayer.tabIndex = -1;
    pasteLayer.inputMode = 'none';
    pasteLayer.setAttribute('aria-label', 'Paste');
    for (const [k, v] of Object.entries(FIELD_ATTRS)) {
        pasteLayer.setAttribute(k, v);
    }
    term.element.querySelector('.xterm-screen').append(pasteLayer);
    const layerShown = () => getComputedStyle(pasteLayer).display !== 'none';
    // A tap stays xterm's: the field takes no focus, and the event bubbles on.
    pasteLayer.addEventListener('mousedown', (e) => e.preventDefault());
    const select = (a, b) => {
        sel = before(b, a) ? [b, a] : [a, b];
        const r = selectRange(sel[0], sel[1], term.cols);
        term.select(r.col, r.row, r.length);
        selText = term.getSelection();
    };
    let menu = null;
    const hideSel = () => {
        sel = null;
        barOn = false;
        bar.hidden = true;
        for (const h of handles) h.hidden = true;
        const m = menu;
        menu = null;
        pasteField.value = '';
        pasteLayer.value = '';
        if (m !== null && document.activeElement === pasteField) {
            if (m.refocus) term.focus();
            else pasteField.blur();
        }
        if (document.activeElement === pasteLayer) {
            if (pasteLayer.inputMode === 'text') term.focus();
            else pasteLayer.blur();
        }
    };
    const menuOpen = () => sel !== null || menu !== null || document.activeElement === pasteLayer;
    const placeBar = (x, y) => {
        copyButton.hidden = true;
        findSelButton.hidden = true;
        barOn = true;
        bar.hidden = false;
        const bw = bar.offsetWidth;
        const bh = bar.offsetHeight;
        const ch = drawnRow();
        const above = y - ch / 2 - bh - 8;
        bar.style.left = `${Math.max(4, Math.min(innerWidth - bw - 4, x - bw / 2))}px`;
        bar.style.top = `${Math.max(4, above >= 4 ? above : Math.min(y + ch / 2 + 8, document.body.clientHeight - bh - 4))}px`;
    };
    const openMenu = (x, y) => {
        if (viewMode) {
            if (sel !== null) showSel();
            return;
        }
        if (sel !== null) showSel();
        else placeBar(x, y);
        if (bar.hidden) return;
        const refocus = menu !== null ? menu.refocus : document.activeElement === term.textarea;
        menu = { refocus };
        pasteField.inputMode = refocus ? 'text' : 'none';
        pasteField.value = '';
        pasteField.focus({ preventScroll: true });
    };
    const closeMenu = () => {
        term.clearSelection();
        hideSel();
    };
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
        const shown = selectionButtons({ find: searcher !== null });
        copyButton.hidden = !shown.copy;
        findSelButton.hidden = !shown.find;
        barOn = withBar;
        bar.hidden = !withBar || (handles[0].hidden && handles[1].hidden);
        if (bar.hidden) return;
        const bw = bar.offsetWidth;
        const bh = bar.offsetHeight;
        const above = r.top + (s[1] - top) * ch - bh - 8;
        const below = r.top + (e[1] - top + 1) * ch + 32;
        const mid = r.left + (s[1] === e[1] ? (s[0] + e[0] + 1) / 2 : term.cols / 2) * cw;
        bar.style.left = `${Math.max(4, Math.min(innerWidth - bw - 4, mid - bw / 2))}px`;
        bar.style.top = `${Math.max(4, above >= 4 ? above : Math.min(below, document.body.clientHeight - bh - 4))}px`;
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
    bar.addEventListener('mousedown', (e) => {
        if (e.target !== pasteField) e.preventDefault();
    });
    copyButton.addEventListener('click', () => {
        if (term.getSelection() !== selText) say('The text there changed: select it again');
        else if (copySelection()) say('Copied');
        closeMenu();
    });
    findSelButton.addEventListener('click', () => {
        const text = term.getSelection().split('\n')[0].trim().slice(0, 200);
        closeMenu();
        findOpen(text);
    });
    // The close is on window, ahead of the stale guard on document, which may stop the event there.
    window.addEventListener('paste', (e) => {
        if (e.target === pasteField || e.target === pasteLayer) closeMenu();
    }, true);
    pasteField.addEventListener('paste', pasteIn);
    for (const field of [pasteField, pasteLayer]) field.addEventListener('keydown', (e) => {
        if (e.isComposing || MODIFIERS.includes(e.key)) return;
        // Android's IME keys (229, Unidentified): the text comes after, and the field must keep the
        // focus until
        // then or the first character is lost.
        if (e.keyCode === 229 || e.key === 'Unidentified') return;
        const k = clipboardKey(e, { mac, selection: sel !== null && term.hasSelection() });
        if (k === 'copy') {
            e.preventDefault();
            if (sel !== null && term.getSelection() === selText) copySelection();
            closeMenu();
            return;
        }
        if (k === 'paste' || e.metaKey || (e.shiftKey && e.key === 'Insert')) return;
        if (e.key !== 'Escape' && keybar.key(e)) {
            closeMenu();
            term.focus();
            return;
        }
        e.preventDefault();
        const bytes = e.key === 'Escape' ? null : viewKeyBytes(e, term.modes.applicationCursorKeysMode, mac);
        closeMenu();
        if (bytes === null) return;
        term.focus();
        term.input(bytes);
    });
    const pasteText = (text) => {
        if (viewMode) return;
        if (swallowing() || (hist?.state === 'open' && stale())) {
            closeHistory(false);
            return;
        }
        term.paste(cleanPaste(text));
    };
    const fieldText = (text) => {
        closeMenu();
        if (typeof text !== 'string' || text === '') return;
        if (insertAsPaste(text)) {
            pasteText(text);
            return;
        }
        term.focus();
        term.input(text);
    };
    for (const field of [pasteField, pasteLayer]) field.addEventListener('beforeinput', (e) => {
        if (e.isComposing || e.inputType === 'insertCompositionText') return;
        if (e.cancelable) e.preventDefault();
        if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') return;
        const t = e.inputType;
        if (t === 'insertText' || t === 'insertReplacementText') {
            fieldText(e.data ?? e.dataTransfer?.getData('text/plain'));
            return;
        }
        const bytes = t === 'insertLineBreak' || t === 'insertParagraph' ? '\r'
            : t === 'deleteContentBackward' ? '\x7f' : null;
        closeMenu();
        if (bytes === null) return;
        term.focus();
        term.input(bytes);
    });
    for (const field of [pasteField, pasteLayer]) {
        field.addEventListener('compositionend', (e) => {
            field.value = '';
            fieldText(e.data);
        });
        field.addEventListener('input', (e) => {
            if (!e.isComposing) field.value = '';
        });
    }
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
            select(fixed, cellAt(t.clientX, t.clientY - drawnRow()));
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
    const startSelect = (g) => {
        clearTimeout(g.timer);
        stopGlide();
        const p = cellAt(g.x0, g.y0);
        const c = term.buffer.active.getLine(p[1])?.getCell(p[0]);
        if (c === undefined || (c.getWidth() !== 0 && c.getChars().trim() === '')) {
            g.kind = viewMode ? 'blank' : layerShown() ? 'native' : 'menu';
            if (sel !== null) {
                term.clearSelection();
                hideSel();
            }
            return;
        }
        // Hidden so the platform's long press finds no field (shown again as the finger lifts).
        pasteLayer.style.visibility = 'hidden';
        g.kind = 'select';
        g.word = wordCells(p);
        select(g.word[0], g.word[1]);
        showSel(false);
    };

    let canHistory = false;
    let hist = null;
    let histClicked = false;
    let histSkipUntil = 0;
    const HIST_PAGE = 500;
    const hv = document.createElement('div');
    hv.className = 'lem-history';
    hv.hidden = true;
    hv.setAttribute('role', 'region');
    hv.setAttribute('aria-label', 'Terminal history');
    const hvLines = document.createElement('div');
    hvLines.className = 'lem-history-lines';
    const hvEdge = document.createElement('div');
    hvEdge.className = 'lem-history-edge';
    hvLines.append(hvEdge);
    hv.append(hvLines);
    const liveButton = document.createElement('button');
    liveButton.type = 'button';
    liveButton.className = 'lem-live';
    liveButton.textContent = 'Live';
    liveButton.hidden = true;
    document.body.append(hv, liveButton);
    const useHistory = () => canHistory && !kept && stream !== null && performance.now() >= histSkipUntil;
    // Where a drag or a wheel goes: the history ('tmux') or the program. tmux keeps its shell on
    // the alternate screen; on a stream of frames the shell's history is the primary screen's,
    // and a program on the alternate screen has none.
    const histRoute = () => (stream?.frames ? (term.modes.mouseTrackingMode === 'none' && term.buffer.active.type === 'normal' ? 'tmux' : 'wheel')
        : dragRoute(term.modes.mouseTrackingMode, term.buffer.active.type, snapshot()));
    // On a stream of frames the rows ask the machine in their own form (term-rows.js).
    const histSend = (op, snap, from, lines) => (stream?.frames && rowsView?.on ? rowsView.historyAsk(op, snap, from, lines)
        : send(TAG_HISTORY, historyRequest(op, snap, from, lines).subarray(1)));
    // The grid's box and type, so its last rows are the screen's and nothing moves as it opens.
    const layoutHistory = () => {
        const r = screenBox();
        Object.assign(hv.style, {
            left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`,
            fontFamily: term.options.fontFamily, fontSize: `${term.options.fontSize}px`, lineHeight: `${rowHeight()}px`,
        });
        hv.style.setProperty('--lem-row', `${rowHeight()}px`);
        hv.style.setProperty('--lem-cell', `${term.cols > 0 ? r.width / term.cols : 0}px`);
    };
    // Text only (textContent), styled by SGR.
    const decoder = new TextDecoder();
    const renderLines = (text) => {
        const frag = document.createDocumentFragment();
        for (const runs of historyLines(decoder.decode(text))) {
            const line = document.createElement('div');
            line.className = 'lem-hl';
            for (const r of runs) {
                const css = sgrStyle(r.sgr);
                const plain = Object.keys(css).length === 0;
                const put = (t, wide) => {
                    if (plain && !wide) {
                        line.append(t);
                        return;
                    }
                    const e = document.createElement('span');
                    Object.assign(e.style, css);
                    if (wide) e.className = 'lem-w';
                    e.textContent = t;
                    line.append(e);
                };
                let narrow = '';
                for (const ch of r.text) {
                    if (!wideChar(ch.codePointAt(0))) {
                        narrow += ch;
                        continue;
                    }
                    if (narrow !== '') put(narrow, false);
                    narrow = '';
                    put(ch, true);
                }
                if (narrow !== '') put(narrow, false);
            }
            frag.append(line);
        }
        return frag;
    };
    const edgeText = () => {
        hvEdge.textContent = hist.gone ? 'Older lines are no longer held here: go live, then scroll back again'
            : hist.from < hist.total ? 'Loading…'
                : hist.cut ? 'Start of the history kept here' : 'Start of history';
    };
    // Sign-free: column-reverse scrollTop runs negative in some engines.
    const atBottom = () => hvLines.getBoundingClientRect().bottom <= hv.getBoundingClientRect().bottom + 1;
    const aheadCheck = () => {
        if (hist === null || hist.state !== 'open' || hist.asked || hist.gone || hist.from >= hist.total) return;
        const above = hv.getBoundingClientRect().top - hvEdge.getBoundingClientRect().bottom;
        if (above > 3 * hv.clientHeight) return;
        hist.asked = true;
        histSend(HISTORY.page, hist.snap, hist.from, HIST_PAGE);
    };
    hv.addEventListener('scroll', aheadCheck, { passive: true });
    // The engine answers every open once and its snapshot is the last capture it answered, so only
    // the last
    // answer to arrive is the open now. Never reset, so a late answer is never taken for a newer
    // open's.
    let histOpens = 0;
    let histWait = 0;
    hv.addEventListener('pointerdown', () => { histClicked = true; });
    const openHistory = (pending) => {
        if (menuOpen()) closeMenu();
        histClicked = false;
        const h = { state: 'opening', snap: 0, total: 0, from: 0, asked: true, pending, over: 0, cut: false, gone: false, newer: false, find: false };
        hist = h;
        histOpens++;
        histSend(HISTORY.open, 0, 0, Math.min(HISTORY.maxPage, Math.max(100, 3 * term.rows)));
        clearTimeout(histWait);
        histWait = setTimeout(() => {
            if (hist === h && h.state === 'opening') historyFallback();
        }, HISTORY.openWait);
    };
    function closeHistory(findBack = true) {
        histClicked = false;
        if (hist === null) return false;
        const back = findBack && hist.find === true;
        if (hist.snap !== 0) histSend(HISTORY.close, hist.snap, 0, 0);
        hist = null;
        clearTimeout(histWait);
        stopGlide();
        if (viewSelection() !== null) getSelection().removeAllRanges();
        hv.hidden = true;
        liveButton.hidden = true;
        liveButton.classList.remove('lem-new');
        liveButton.removeAttribute('aria-label');
        hvLines.replaceChildren(hvEdge);
        // Not from a wheel over a pane without the keys: find's field would take them.
        if (back && document.hasFocus()) findOpen();
        return back;
    }
    const historyFallback = () => {
        const p = hist.pending;
        hist = null;
        clearTimeout(histWait);
        histSkipUntil = performance.now() + 1000;
        if (p > 0) travel(p, 0, 0);
    };
    function onHistory(a) {
        const older = a.op === HISTORY.open && --histOpens > 0;
        if (histOpens < 0) histOpens = 0;
        if (hist === null) {
            if (a.op === HISTORY.open && a.snap !== 0) histSend(HISTORY.close, a.snap, 0, 0);
            return;
        }
        if (older) return; // the next open replaces it
        hist.asked = false;
        if (a.op === HISTORY.open) {
            if (hist.state !== 'opening') return;
            if (a.flags & (HISTORY.alt | HISTORY.unavailable)) {
                historyFallback();
                return;
            }
            Object.assign(hist, { state: 'open', snap: a.snap, total: a.total, from: a.count, cut: (a.flags & HISTORY.cut) !== 0 });
            if (!findBar.hidden) {
                hist.find = true;
                findShut(false);
            }
            hvLines.replaceChildren(hvEdge, renderLines(a.text));
            layoutHistory();
            hv.hidden = false;
            liveButton.hidden = false;
            hv.scrollTop = 0;
            hv.scrollTop -= hist.pending;
            hist.pending = 0;
            edgeText();
            aheadCheck();
            if (hist.newer) newOutput();
            return;
        }
        if (hist.state !== 'open') return;
        if (a.flags & HISTORY.gone) {
            hist.gone = true;
        } else if (a.snap === hist.snap && a.from === hist.from) {
            hvEdge.after(renderLines(a.text));
            hist.from += a.count;
        }
        edgeText();
        aheadCheck();
    }
    // A key while the view is stale only goes live: it is not sent to a screen the owner has not
    // seen.
    const stale = () => liveButton.classList.contains('lem-new');
    // Input that follows the key that went live without a keydown of its own (an IME's commit, a
    // phone
    // keyboard's word) is dropped too, until the key is up or its composition has ended.
    let swallowUntil = 0;
    let swallowComp = false;
    const swallowing = () => swallowComp || performance.now() < swallowUntil;
    const newOutput = () => {
        if (hist?.state === 'opening') hist.newer = true;
        if (hist?.state !== 'open' || stale()) return;
        if (atBottom() && viewSelection() === null) {
            closeHistory();
            return;
        }
        liveButton.classList.add('lem-new');
        liveButton.setAttribute('aria-label', 'Live: new output');
    };
    const histTravel = (dy, finger, x, y) => {
        if (hist === null) {
            if (!useHistory()) {
                if (canHistory) histSkipUntil = performance.now() + 1000;
                travel(dy, x, y);
            } else if (dy > 0) {
                openHistory(dy);
            }
            return;
        }
        if (hist.state === 'opening') {
            hist.pending = Math.max(0, hist.pending + dy);
            return;
        }
        if (dy < 0 && atBottom()) {
            if (!finger) {
                stopGlide();
                return;
            }
            hist.over -= dy;
            if (hist.over > 72) closeHistory();
            return;
        }
        hist.over = 0;
        hv.scrollTop -= dy;
    };
    let hvTouch = null;
    hv.addEventListener('touchstart', (e) => {
        stopGlide();
        hvTouch = e.touches.length === 1 && atBottom() ? e.touches[0].clientY : null;
    }, { passive: true });
    hv.addEventListener('touchmove', (e) => {
        if (hvTouch === null) return;
        if (!atBottom()) hvTouch = null;
        else if (hvTouch - e.touches[0].clientY > 72) {
            hvTouch = null;
            closeHistory();
        }
    }, { passive: true });
    const wheelPx = (e) => e.deltaY * (e.deltaMode === 1 ? rowHeight() : e.deltaMode === 2 ? el.clientHeight : 1);
    let wheelOver = 0;
    let wheelAt = 0;
    // The rest of the wheel that closed the view is its own: xterm would send it on as cursor keys
    // into the shell's history.
    let wheelSpentUntil = 0;
    hv.addEventListener('wheel', (e) => {
        if (e.deltaY <= 0 || !atBottom()) {
            wheelOver = 0;
            return;
        }
        const now = performance.now();
        if (now - wheelAt > 400) wheelOver = 0;
        wheelAt = now;
        wheelOver += wheelPx(e);
        if (wheelOver > 3 * rowHeight()) {
            closeHistory();
            wheelSpentUntil = now + 400;
        }
    }, { passive: true });
    el.addEventListener('wheel', (e) => {
        if (hist === null && e.deltaY > 0 && performance.now() < wheelSpentUntil) {
            wheelSpentUntil = performance.now() + 400;
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        if (hist === null && (e.deltaY >= 0 || !useHistory()
            || histRoute() !== 'tmux')) {
            if (hist === null && canHistory && performance.now() < histSkipUntil) histSkipUntil = performance.now() + 1000;
            return;
        }
        e.preventDefault();
        e.stopPropagation();
        histTravel(-wheelPx(e), false, e.clientX, e.clientY);
    }, { capture: true, passive: false });
    // The wheel turned over this frame while another has the keys: the dashboard's cover took it.
    // Turned again here, at the same point, for whatever takes one there: the scrollback, the
    // history view, or the program, as its own mouse report. It arms no key.
    function turnWheel(m) {
        const at = document.elementFromPoint(m.x, m.y);
        if (agentView?.owns(at)) {
            agentView.wheel((m.up === true ? -1 : 1) * m.dy / 100 * (m.unit === 1 ? 16 : m.unit === 2 ? innerHeight : 1), at);
            return;
        }
        if (at === null || (!el.contains(at) && !hv.contains(at))) return;
        const x = m.left === true ? -1 : 1;
        const y = m.up === true ? -1 : 1;
        const e = new WheelEvent('wheel', {
            bubbles: true, cancelable: true, composed: true, view: window,
            clientX: m.x, clientY: m.y, deltaX: x * m.dx / 100, deltaY: y * m.dy / 100, deltaMode: m.unit,
            shiftKey: m.shift === true, altKey: m.alt === true,
        });
        // xterm.js counts by these where the browser has them, and a made event's differ: Firefox
        // takes none from the init.
        if (m.wy !== undefined) {
            Object.defineProperty(e, 'wheelDeltaX', { value: -x * (m.wx ?? 0) });
            Object.defineProperty(e, 'wheelDeltaY', { value: -y * m.wy });
        }
        const taken = !at.dispatchEvent(e);
        // A made event scrolls nothing by itself.
        if (!taken && hv.contains(at)) hv.scrollTop += wheelPx(e);
    }
    // A finger on this frame while it has no keys: the dashboard's cover took it. It scrolls what is
    // under it as one here would, and is never a press.
    let covered = null;
    function coverTouch(m) {
        const dx = m.left === true ? -m.dx : m.dx;
        const dy = m.up === true ? -m.dy : m.dy;
        if (m.phase === 'start') {
            stopGlide();
            carry = 0;
            const at = document.elementFromPoint(m.x, m.y);
            const inAgent = agentView?.owns(at) === true;
            covered = inAgent || (at !== null && (el.contains(at) || hv.contains(at)))
                ? { inAgent, at, dy: 0, samples: [[m.at, 0]], scroll: null } : null;
            return;
        }
        if (covered === null) return;
        const c = covered;
        const [x, y] = [m.x + dx, m.y + dy];
        if (m.phase !== 'move') {
            covered = null;
            const v = m.phase === 'end' && c.scroll !== null ? releaseVelocity(c.samples, m.at) : 0;
            if (Math.abs(v) >= MOMENTUM.start) startGlide(v, x, y, (d, gx, gy) => c.scroll(d, false, gx, gy));
            return;
        }
        if (c.scroll === null) {
            const axis = gestureAxis(dx, dy);
            if (axis === null) return;
            if (axis === 'x') {
                covered = null;
                return;
            }
            c.scroll = c.inAgent ? (d) => agentTravel(d, c.at)
                : hist !== null || (useHistory() && histRoute() === 'tmux') ? histTravel
                    : (d, _finger, tx, ty) => travel(d, tx, ty);
        }
        c.samples.push([m.at, dy]);
        if (c.samples.length > 32) c.samples.shift();
        c.scroll(dy - c.dy, true, x, y);
        c.dy = dy;
    }
    // By whole pixels, the rest carried: WebKit drops a part of one.
    function agentTravel(dy, at) {
        const r = dragSteps(carry, -dy, 1);
        carry = r.carry;
        agentView?.wheel(r.steps, at);
    }
    liveButton.addEventListener('mousedown', (e) => e.preventDefault());
    liveButton.addEventListener('click', () => {
        if (!closeHistory() && !coarse()) term.focus();
    });
    function viewSelection() {
        const sel = getSelection();
        if (sel === null || sel.isCollapsed || !hv.contains(sel.anchorNode) || !hv.contains(sel.focusNode)) return null;
        return sel.toString();
    }
    document.addEventListener('keydown', (e) => {
        if (hist === null || MODIFIERS.includes(e.key)) return;
        // A key at nobody (the body, the view not clicked) is nobody's: what was typed for find
        // must not reach the shell.
        if (findBar.contains(e.target) || agentView?.owns(e.target) || holdsKeys() || askKeys()) return;
        if (e.target !== term.textarea && !hv.contains(e.target) && !histClicked) return;
        const mine = e.target !== term.textarea;
        const sel = viewSelection();
        if (mine && clipboardKey(e, { mac, selection: sel !== null }) === 'copy') {
            e.preventDefault();
            if (sel !== null) copyText(sel);
            return;
        }
        if (viewMode) return;
        if (hist.state === 'open' && stale()) {
            e.preventDefault();
            e.stopImmediatePropagation();
            closeHistory(false);
            term.focus();
            swallowUntil = performance.now() + 1000;
            return;
        }
        if (!mine) return;
        const bytes = viewKeyBytes(e, term.modes.applicationCursorKeysMode, mac);
        closeHistory(false);
        term.focus();
        if (bytes === null) return;
        e.preventDefault();
        term.input(bytes);
    }, true);
    document.addEventListener('keyup', (e) => {
        if (!swallowComp && !e.isComposing && e.keyCode !== 229) swallowUntil = 0;
    }, true);
    term.textarea?.addEventListener('compositionstart', () => {
        if (performance.now() < swallowUntil) swallowComp = true;
    });
    // xterm sends a composition's text just after compositionend.
    const compositionDone = () => {
        if (swallowComp) setTimeout(() => { swallowComp = false; swallowUntil = 0; }, 50);
    };
    term.textarea?.addEventListener('compositionend', compositionDone);
    term.textarea?.addEventListener('blur', compositionDone);
    // A paste while the view is stale goes live and no further, whatever it is aimed at.
    document.addEventListener('paste', (e) => {
        if (findBar.contains(e.target) || viewer.contains(e.target) || filesPanel.contains(e.target) || agentView?.owns(e.target) || holdsKeys() || askKeys()) return;
        if (viewMode) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        if (hist === null && !swallowing()) return;
        if (swallowing() || (hist?.state === 'open' && stale())) {
            e.preventDefault();
            e.stopImmediatePropagation();
            closeHistory(false);
            term.focus();
            return;
        }
        if (el.contains(e.target) || e.target === pasteField) return;
        if (!hv.contains(e.target) && !histClicked) return;
        e.preventDefault();
        const text = e.clipboardData?.getData('text/plain');
        closeHistory(false);
        term.focus();
        if (typeof text === 'string') term.paste(cleanPaste(text));
    }, true);
    // xterm's own replies start with ESC and still go: a program waits for them, and keys that send
    // ESC were
    // judged at keydown.
    function swallowed(data) {
        if (data.charCodeAt(0) === 0x1b) return false;
        if (!swallowing() && !(hist?.state === 'open' && stale())) return false;
        closeHistory(false);
        return true;
    }
    term.onResize(() => {
        if (hist?.state === 'open') layoutHistory();
    });

    let gesture = null;
    const spread = (ts) => Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);
    const endPinch = () => {
        const size = term.options.fontSize;
        // Drawn at another window's size, the font is the layout's, not this window's: kept, it
        // would leave this window a font it never chose and ask for a grid to match.
        if (size !== gesture.s0 && ownFont === null) {
            chosen = size;
            try {
                localStorage.setItem(FONT_KEY, String(size));
            } catch (e) {
            }
        }
        refit();
    };
    // Capture, ahead of xterm's own touch handling. A touch's later events go to the node it
    // started on even
    // once xterm has redrawn it away, and from outside the document reach no ancestor, so that node
    // gets the
    // listeners too, and each event is handled once.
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
                if (menuOpen()) closeMenu();
                gesture = { kind: 'pinch', d0: spread(e.touches), s0: term.options.fontSize };
            }
            e.preventDefault();   // the page's zoom, and mouse events
            return;
        }
        if (gesture !== null) return;
        pressClickUntil = 0;
        const t = e.touches[0];
        carry = 0;
        if (document.activeElement !== pasteLayer) {
            const a = document.activeElement;
            const up = a === term.textarea || (a === pasteField && pasteField.inputMode === 'text');
            pasteLayer.value = '';
            pasteLayer.inputMode = up ? 'text' : 'none';
        }
        const g = {
            kind: 'pending', x0: t.clientX, y0: t.clientY, y: t.clientY, samples: [[eventTime(e.timeStamp, performance.now()), t.clientY]],
            hadSel: menuOpen(), timer: 0,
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
            gesture.history = hist !== null || (useHistory()
                && histRoute() === 'tmux');
            // A scroll would leave the selection naming other text.
            if (gesture.kind === 'drag' && menuOpen()) closeMenu();
        }
        if (gesture.kind !== 'drag') return;
        e.preventDefault();
        const dy = t.clientY - gesture.y;
        gesture.y = t.clientY;
        gesture.samples.push([eventTime(e.timeStamp, performance.now()), t.clientY]);
        if (gesture.samples.length > 32) gesture.samples.shift();
        if (gesture.history) histTravel(dy, true, t.clientX, t.clientY);
        else travel(dy, t.clientX, t.clientY);
    });
    const touchEnd = once((e) => {
        touchedAt = performance.now();
        if (e.touches.length === 0) pasteLayer.style.visibility = '';
        if (gesture === null) return;
        if (gesture.kind === 'pinch') {
            if (e.touches.length >= 2) return;
            endPinch();
            gesture = e.touches.length > 0 ? { kind: 'done' } : null;
            return;
        }
        if (e.touches.length > 0) return;
        clearTimeout(gesture.timer);
        if (gesture.kind === 'native'
            && blankPress({ layer: true, cancelled: e.type === 'touchcancel', focused: document.activeElement === pasteLayer }) === 'system') {
            // The touch end is left alone: cancelling it could cancel the platform's menu.
            pressClickUntil = performance.now() + 1000;
            gesture = null;
            return;
        }
        const pressed = ['select', 'menu', 'native', 'blank'].includes(gesture.kind);
        if (pressed || (gesture.kind === 'pending' && gesture.hadSel && e.type === 'touchend')) {
            if (e.cancelable) e.preventDefault();
            if (pressed && gesture.kind !== 'blank') openMenu(gesture.x0, gesture.y0);
            else if (!pressed) closeMenu();
            gesture = null;
            return;
        }
        if (gesture.kind === 'drag' && e.type === 'touchend') {
            const t = e.changedTouches[0];
            const v = releaseVelocity(gesture.samples, eventTime(e.timeStamp, performance.now()));
            if (Math.abs(v) >= MOMENTUM.start) {
                startGlide(v, t.clientX, t.clientY, gesture.history ? (dy, x, y) => histTravel(dy, false, x, y) : travel);
            }
        }
        if (gesture.kind === 'pending' && e.type === 'touchend') tapLink(e.changedTouches[0].clientX, e.changedTouches[0].clientY, e);
        gesture = null;
    });
    // Chromium makes a tap of a press shorter than its own long press: that click must not take the
    // focus from
    // the field or raise the keyboard.
    let pressClickUntil = 0;
    for (const type of ['mousedown', 'mouseup', 'click']) {
        el.addEventListener(type, (e) => {
            if (performance.now() >= pressClickUntil) return;
            e.preventDefault();
            e.stopPropagation();
        }, { capture: true });
    }
    el.addEventListener('touchmove', touchMove, { capture: true, passive: false });
    el.addEventListener('touchend', touchEnd, { capture: true });
    el.addEventListener('touchcancel', touchEnd, { capture: true });
    el.addEventListener('contextmenu', (e) => {
        if (gesture === null || !['pending', 'select', 'menu', 'native', 'blank'].includes(gesture.kind)) return;
        if (gesture.kind === 'pending') startSelect(gesture);
        if (gesture.kind !== 'native') e.preventDefault();
        e.stopPropagation();
    }, { capture: true });
    // Safari's own pinch events: the page's zoom, cancelled.
    for (const type of ['gesturestart', 'gesturechange']) el.addEventListener(type, (e) => e.preventDefault());

    let resizeWait = 0;
    let layNow = false;
    const pane = new ResizeObserver(() => {
        const layout = agentView?.layout ?? 'terminal';
        // Under a question the first step is laid out at once, and only those after it wait: a phone
        // turned has its size, and a dashboard from before `asking` holds no such pane.
        const first = layout === 'asking' && resizeWait === 0;
        clearTimeout(resizeWait);
        resizeWait = 0;
        if (!layNow && layout !== 'terminal') {
            resizeWait = setTimeout(layPane, RESIZE_SETTLE_MS);
            if (!first) return;
        }
        layNow = false;
        // Before this paint: in the next animation frame, a grown frame would first show its bare
        // background.
        refit();
        pickRenderer();
    });
    pane.observe(el);
    // Observed anew, an element is reported once it has a size: in a hidden pane, when that is shown.
    function layPane() {
        layNow = true;
        pane.unobserve(el);
        pane.observe(el);
    }
    pickRenderer();
    document.fonts?.ready.then(() => {
        autoWidth = -1;   // the cell may have changed: measure again
        refit();
    });
    el.addEventListener('click', () => term.focus());
    window.addEventListener('focus', () => {
        if (askKeys()) {
            agentAsk.focus();
        } else if (viewerOpen()) {
            if (!viewer.contains(document.activeElement)) viewerKeys();
        } else if (filesKeys()) {
            // The panel keeps the keys it had.
        } else if (agentKeys()) {
            agentView.focus();
        } else if (findBar.hidden) term.focus();
        else if (document.activeElement !== findInput) findInput.focus();
    });

    const keysElsewhere = () => !findBar.hidden || viewerOpen() || filesKeys() || agentKeys() || askKeys();
    // The grid was refused the focus, and the user has done nothing in this frame since.
    let refused = false;
    const focusGrid = gridFocuser({
        focusGrid: () => {
            term.focus();
            refused = document.activeElement === document.body;
        },
        hasFocus: () => document.hasFocus(),
        idle: () => refused,
        findOpen: keysElsewhere,
        now: () => performance.now(),
        setTimeout: (fn, ms, ...a) => setTimeout(fn, ms, ...a),
        clearTimeout: (t) => clearTimeout(t),
    });
    function keysIn() {
        if (askKeys()) agentAsk.focus();
        else if (viewerOpen()) viewerKeys();
        else if (filesKeys()) return;
        else if (agentKeys()) agentView.focus();
        else if (findBar.hidden) focusGrid();
        else findInput.focus();
    }
    for (const type of ['focusin', 'blur', 'pointerdown', 'mousedown', 'touchstart']) {
        window.addEventListener(type, (e) => {
            if (e.isTrusted) refused = false;
        }, { capture: true, passive: true });
    }
    window.addEventListener('keydown', (e) => {
        if (!refused || !e.isTrusted || keysElsewhere()) return;
        focusGrid();
        if (document.activeElement !== term.textarea) return;
        e.stopImmediatePropagation();
        if (!term.textarea.dispatchEvent(new KeyboardEvent('keydown', e))) e.preventDefault();
    }, true);

    tellKeys = (has) => frame.post({ v: 1, t: 'keys', has });
    tellFocusOut = () => frame.post({ v: 1, t: 'focus_out' });
    // at: of the press. Only Enter on the link itself gives its own: were every key a press, typing
    // would vouch for any link.
    tellLink = (event, local, at = pressedAt) => {
        const m = linkMessage(local, { trusted: event?.isTrusted, now: performance.now(), pressedAt: at });
        if (m !== null && !viewMode) frame.post(m);
    };

    const postView = (m) => {
        if (viewMode && m !== null) frame.post(m);
    };
    // Applied as xterm reaches it in the output, so the redraw after it is drawn at it. A size
    // applies only to
    // the stream it came on: one parsed after its stream ended must never resize the next
    // connection's grid,
    // which a control connection would send on.
    let sizeSeq = 0;
    // DATs other than sizes taken so far, and their count when each size came: a size followed
    // by none before the next is passed over, so a flood of sizes costs one resize.
    let dataSeq = 0;
    const dataAt = new Map();
    const isSize = (f) => {
        const b = new Uint8Array(f.payload);
        return b.byteLength > 0 && b[0] === TAG_SIZE;
    };
    const sizeHold = new SizeHold((g) => {
        if (stream === null || g.streamId !== stream.id) return false;
        streamData(g);
        return true;
    });
    const dropSize = () => sizeHold.drop();
    const applySize = (s, z, n) => {
        const at = dataAt.get(n);
        const next = dataAt.get(n + 1);
        dataAt.delete(n);
        if (stream !== s) return;
        // Each size that output follows, where xterm reaches it, laid out or not: the output
        // after it is drawn at it. Only the layout waits for the last.
        if ((viewMode || follows) && (next === undefined || next !== at) && (term.cols !== z.cols || term.rows !== z.rows)) term.resize(z.cols, z.rows);
        if (n !== sizeSeq) return;
        if (follows && !viewMode) {
            followed = z;
            refit();
            return;
        }
        if (!viewMode) return;
        if (viewSize !== null && viewSize.cols === z.cols && viewSize.rows === z.rows) return;
        viewSize = z;
        layoutView();
        postView(viewSizeMessage(s.cid, z));
    };
    const scrolledUp = () => {
        const b = term.buffer.active;
        return b.type === 'normal' && b.viewportY < b.baseY;
    };
    // A resync waits while the person is scrolled up, or has something selected: their place
    // and their selection stay. A selection holds it for HOLD.selectionMs at the most, and a key
    // typed ends the wait: what is typed is echoed at once.
    let lastKey = -Infinity;
    window.addEventListener('keydown', (e) => {
        if (e.isTrusted) lastKey = performance.now();
    }, { capture: true, passive: true });
    const keepsPlace = (s) => !kept && (scrolledUp() || (term.hasSelection() && lastKey < (s.heldAt || performance.now()) && (s.heldAt === 0 || performance.now() - s.heldAt < HOLD.selectionMs)));
    // What waits for a person scrolled up (HOLD) is credited a little at a time, and handed to
    // the stream again, already credited, once they are back at the bottom.
    const holdTick = (s) => {
        if (stream !== s || s.held === null) {
            clearInterval(s.holdTimer);
            return;
        }
        if (!keepsPlace(s)) {
            unhold(s);
            return;
        }
        // Whole bytes: a grant is a count of them, and the engine refuses one that is not.
        const n = Math.min(s.heldOwed, Math.floor(HOLD.rate * HOLD.tick / 1000));
        if (n > 0) {
            s.heldOwed -= n;
            s.swsp.onConsumed(s.id, n);
        }
    };
    const hold = (s) => {
        s.heldAt = performance.now();
        s.held = [];
        s.heldBytes = 0;
        s.heldOwed = 0;
        s.holdTimer = setInterval(() => holdTick(s), HOLD.tick);
    };
    const unhold = (s) => {
        clearInterval(s.holdTimer);
        s.heldAt = 0;
        const frames = s.held;
        s.held = null;
        if (s.heldOwed > 0) s.swsp.onConsumed(s.id, s.heldOwed);
        s.heldOwed = 0;
        for (const g of frames) {
            if (stream !== s) return;
            streamData(g, true);
        }
    };
    const holdFrame = (s, f) => {
        const v = new Uint8Array(f.payload);
        if (f.flags & FLAG_FIN) {
            unhold(s);
            streamData(f);
            return;
        }
        // A newer screen: whatever waited before it is past, but for the last size, which the
        // screen is drawn at.
        if (v.byteLength >= SNAPSHOT.head && v[0] === TAG_SNAPSHOT && v[1] === SNAPSHOT.begin) {
            s.held = s.held.filter(isSize).slice(-1);
            s.heldBytes = s.held.reduce((n, g) => n + g.payload.byteLength, 0);
        }
        s.held.push(f);
        s.heldBytes += v.byteLength;
        s.heldOwed += outputCredit(v).bytes;
        if (s.heldBytes > HOLD.max) unhold(s);
    };
    // A snapshot that replaces what is drawn, drawn at once inside synchronized output.
    const resyncDraw = (s, parts, parsed) => {
        let drawn = () => {};
        term.write('', () => {
            drawing = { title: '', status: 'none' };
            resyncing = true;
            drawn = keepDrawn(term);
        });
        term.write(SNAPSHOT_RESET + RESYNC.syncOn);
        for (const p of parts) term.write(p);
        // Off at the end, whatever the snapshot set: a program's own is not honoured.
        term.write(SNAPSHOT_END + RESYNC.syncOff, () => {
            resyncing = false;
            drawn();
            const d = drawing;
            drawing = null;
            parsed();
            screenCame(s);
            if (d === null) return;
            tellTitle(d.title);
            tellStatus(d.status);
        });
    };
    // The page's own words as a stream ends, where the person sees them: over the rows when
    // they are drawn, as xterm.js's screen is hidden under them.
    const ended = (text) => {
        term.write(text);
        rowsView?.note(text);
    };
    const streamData = (f, credited = false) => {
        if (stream.held !== null) {
            holdFrame(stream, f);
            return;
        }
        const view = new Uint8Array(f.payload);
        if (view.byteLength === 0 || view[0] !== TAG_SIZE) dataSeq++;
        const credit = outputCredit(view);
        const swsp = stream.swsp;
        // A snapshot's chunks are output too: drawn in arrival order, and counted once parsed.
        const piece = stream.snapshot ? snapshotStep(stream.loading, view) : null;
        if (piece === 'begin' && stream.drawn && !credited && keepsPlace(stream)) {
            hold(stream);
            holdFrame(stream, f);
            return;
        }
        const text = piece === null ? (credit.onParse ? view.subarray(1) : null)
            : piece === 'output' ? view.subarray(1) : piece === 'chunk' ? view.subarray(SNAPSHOT.head) : null;
        const parsed = credited ? () => {} : () => swsp.onConsumed(f.streamId, credit.bytes);
        if (stream.frames) rowsView.data(view);
        if (stream.frames ? view[0] === TAG_FRAMES : text !== null) tripOutput();
        if (piece === null ? text === null : !snapshotCredit(piece)) parsed();
        const g = stream.gather;
        if (piece === 'begin' && stream.drawn) {
            stream.loading = true;
            stream.gather = { parts: [], bytes: 0, frames: [f] };
            parsed();
            return;
        }
        // Scrolled up while it was gathered: it waits as one that came while scrolled up does,
        // already credited.
        const toHold = () => {
            stream.gather = null;
            stream.loading = false;
            hold(stream);
            stream.held = g.frames;
            for (const h of g.frames) stream.heldBytes += h.payload.byteLength;
        };
        if (piece === 'chunk' && g !== null) {
            outputCame(text.byteLength);
            g.parts.push(text);
            g.frames.push(f);
            g.bytes += text.byteLength;
            parsed();
            if (g.bytes > RESYNC.gatherMax && keepsPlace(stream) && !credited) {
                toHold();
            } else if (g.bytes > RESYNC.gatherMax) {
                // Too large to draw at once: drawn as it comes, as a first snapshot is.
                stream.gather = null;
                snapshotBegin(null);
                for (const p of g.parts) term.write(p);
            }
            return;
        }
        // What waited and is drawn now is drawn: past HOLD.max, scrolled up or not.
        if (piece === 'end' && g !== null && keepsPlace(stream) && !credited) {
            g.frames.push(f);
            toHold();
            stream.heldOwed += credit.bytes;
            return;
        }
        if (piece === 'end' && g !== null) {
            stream.gather = null;
            stream.loading = false;
            resyncDraw(stream, g.parts, parsed);
            return;
        }
        if (piece === 'begin') {
            stream.loading = true;
            snapshotBegin(parsed);
        }
        if (text !== null) {
            const n = text.byteLength;
            const s = stream;
            // A stream with no snapshot begins its screen with its first output. Cleared as xterm
            // reaches that, so no frame is drawn between the two.
            if (piece === null) {
                if (kept && !s.begun) term.write('', resetGrid);
                s.begun = true;
            }
            outputCame(n);
            // tmux's output, on a stream that has said it is no snapshot stream: its queries are
            // this frame's to answer.
            if (piece === null && stream.opened) parseWatch.answerable(text, stream);
            term.write(text, () => {
                out.parsed += n;
                parsed();
                if (piece === null) screenCame(s);
            });
            if (scrollWait !== 0) scrollAnswered();
            if (hist !== null) newOutput();
        }
        if (piece === 'end') {
            const s = stream;
            s.loading = false;
            s.drawn = true;
            snapshotEnd(true, () => {
                parsed();
                screenCame(s);
            });
        }
        if (piece === null && view.byteLength > 0 && view[0] === TAG_HISTORY) {
            const a = historyAnswer(view);
            if (a !== null) onHistory(a);
        }
        if (piece === 'other' && view[0] === TAG_NOTICE) {
            const items = noticeMessage(view);
            if (items !== null) showNotice(items);
        }
        const z = (viewMode || follows) && view.byteLength > 0 && view[0] === TAG_SIZE ? sizeMessage(view) : null;
        if (z !== null) {
            const s = stream;
            const n = ++sizeSeq;
            dataAt.set(n, dataSeq);
            sizeHold.sized();
            term.write(new Uint8Array(0), () => applySize(s, z, n));
        }
        if (f.flags & FLAG_FIN) {
            closeHistory();
            stream.swsp.dropCredit(f.streamId);
            if (viewMode) postView(streamEndMessage(stream.cid, stream.opened));
            snapshotEnd(false);
            dropKept();
            stream = null;
            lastScreen.ended();
            ended('\r\n[session ended]\r\n');
            dictationOver();
        }
    };
    // A later connection may be offered the other mode, so each undoes the other.
    const setView = (on) => {
        const was = viewMode;
        viewMode = on;
        viewSize = null;
        dropSize();
        hideLink();
        // Each resize reflows the scrollback.
        term.options.scrollback = on ? 1000 : 5000;
        const p = pausedCopy({ allow: dCopyAllowed, off: dCopyOff }, copyPaused);
        copyAllowed = on ? false : p.allow;
        copyOff = on ? true : p.off;
        copyPending = null;
        askAt = null;
        term.options.disableStdin = on;
        if (term.textarea) {
            term.textarea.readOnly = on;
            if (on) term.textarea.setAttribute('inputmode', 'none');
            else term.textarea.removeAttribute('inputmode');
        }
        pasteField.hidden = on;
        if (on && document.activeElement === pasteLayer) pasteLayer.blur();
        pasteLayer.hidden = on;
        document.body.classList.toggle('lem-view', on);
        keybar.update();
        if (!on) scaleGrid(1);
        if (was && !on) {
            term.options.fontSize = chosen ?? lookFont();
            autoWidth = -1;
        }
        refit();
    };
    // Every value through xterm.js's options or a style property, none into style text. The
    // machine is told the colours again, for the programs that ask it.
    const tellColours = () => {
        if (stream !== null && stream.colours === true) send(TAG_COLOURS, coloursPayload(look.colours));
    };
    const useLook = (l, settle) => {
        const was = look;
        look = l;
        agentView?.look(l);
        agentAsk?.look(l.theme);
        term.options.theme = l.theme;
        term.options.cursorStyle = l.cursorStyle;
        document.documentElement.style.backgroundColor = l.theme.background;
        document.body.style.backgroundColor = l.theme.background;
        document.body.classList.add('lem-looked');
        const { scheme, ...colours } = panelColours(l.theme);
        for (const [name, c] of Object.entries(colours)) filesPanel.style.setProperty(`--files-${name}`, c);
        filesPanel.style.colorScheme = scheme;
        filesPanel.style.setProperty('--files-font', l.fontFamily);
        filesPanel.style.setProperty('--files-size', `${Math.min(16, Math.max(12, l.size ?? FONT.desktop))}px`);
        if (String(was.colours) !== String(l.colours)) tellColours();
        if (settle && was.fontFamily === l.fontFamily && was.fontWeight === l.fontWeight && was.lineHeight === l.lineHeight
            && was.size === l.size && was.pad === l.pad) return;
        term.options.fontFamily = l.fontFamily;
        term.options.fontWeight = l.fontWeight;
        term.options.lineHeight = l.lineHeight;
        el.style.inset = `${l.pad}px`;
        edges.style.inset = `${-l.pad}px ${-l.pad}px calc(${-l.pad}px - var(--lem-overhang, 0px))`;
        clearTimeout(lookWait);
        lookWait = 0;
        const lay = () => {
            lookWait = 0;
            autoWidth = -1;
            refit();
            drawEdges();
        };
        if (settle) lookWait = setTimeout(lay, LOOK_SETTLE_MS);
        else lay();
    };
    const hooks = {
        // A wrong word only chooses between sending scrolls the engine may drop and showing a
        // note.
        onInit(init) {
            // A boolean true and nothing else turns it on; it applies from the next stream.
            if (init.rows === true && !rowsOn) {
                rowsOn = true;
                rowsLoad();
            }
            byVersion = typeof init.scroll === 'boolean' ? init.scroll : undefined;
            dCopyAllowed = init.copy === true;
            dCopyOff = init.copy_off === true;
            copyPaused = false;
            copyAllowed = dCopyAllowed;
            copyOff = dCopyOff;
            // Before anything is shown: the first frame is drawn in it.
            useLook(lookOf(init.look) ?? lookOf(PAGE_LOOK), false);
        },
        onLook(l) {
            const v = lookOf(l);
            if (v === null) return;
            // A size chosen in the settings goes before one pinched earlier; any other change
            // of look keeps the pinched one.
            if (v.size !== look.size && chosen !== null) {
                chosen = null;
                try {
                    localStorage.removeItem(FONT_KEY);
                } catch (e) {
                }
            }
            useLook(v, true);
        },
        onCopy(m) {
            const d = frame.viaTab ? tabCopy({ allow: dCopyAllowed, off: dCopyOff }, m, askAnswered(askAt, performance.now()))
                : { allow: m.allow === true, off: m.off === true };
            askAt = null;
            dCopyAllowed = d.allow;
            dCopyOff = d.off;
            copyPaused = m.paused === true;
            if (copyPaused || !d.allow) dropWrite();
            if (viewMode) return;
            const now = pausedCopy(d, copyPaused);
            copyAllowed = now.allow;
            // The engine reads the SYN once: Off takes effect at the next attachment.
            copyOff = now.off;
            const p = copyPending;
            copyPending = null;
            if (copyAllowed && p !== null && !p.stale && document.hasFocus() && performance.now() - p.at <= PROGRAM_COPY.offerFor) {
                programWrite(p.text);
            }
        },
        // The frame takes the keys itself: the dashboard's own iframe.focus() leaves them where
        // a sibling frame can
        // take them unseen (Chromium, WebKit).
        onFocus() {
            gate.give();
            window.focus();
            keysIn();
        },
        onPrepare(at = performance.now()) {
            trip.reconnect(at, tripSeen());
        },
        onOffer(at = performance.now()) {
            trip.reached('offer', at);
        },
        onWheel(msg) {
            turnWheel(msg);
        },
        onTouch(msg) {
            coverTouch(msg);
        },
        // The pane's menu asked for the files, the Agent view's panel or the terminal's own: the
        // frame takes the keys for it, as for onFocus.
        onFiles() {
            gate.give();
            window.focus();
            if (agentView?.showFiles() !== true) openFiles();
        },
        onAgentAsk() {
            gate.give();
            window.focus();
            if (stream?.agentSetup === true && agentAsk !== null) agentAsk.open();
            else say('The Agent view is not available here');
        },
        onAgentLayout(layout) { agentView?.turn(layout); },
        onAgentStart(agent, what, text, again) { startAgent(agent, what, text, again); },
        onAgentPush(sub) {
            agentPush = sub;
            agentView?.push(sub);
        },
        onAgentUnpush(endpoint) {
            if (agentPush?.endpoint === endpoint) agentPush = null;
            agentView?.unpush(endpoint);
        },
        onScreen(msg) {
            void parseWatch.checked.then(() => lastScreen.given(msg));
        },
        onScreenOff() {
            void parseWatch.checked.then(() => lastScreen.off());
        },
        onAgentPanes(panes) {
            agentPanes = panes;
            agentView?.panes(panes);
        },
        onAgentSession(key) {
            if (agentView === null) agentOpens = key;
            else agentView.open(key);
        },
        onSessionsAsk(on, panes) {
            askSessions(on, panes);
        },
        onOpenAnswer(id, state) {
            opens?.answer(id, state);
        },
        onOpenReturn(id, url) {
            opens?.giveBack(id, url);
        },
        onTimings(reset) {
            if (reset) trip.reset();
            trip.use(tripRenderer());
            return trip.figures();
        },
        onSession(session) {
            trip.reached('session', performance.now());
            lastSession = session;
            if (!parseWatch.done) {
                sessionWaits = session;
                return;
            }
            sessionWaits = null;
            // The rows' module still on its way (the setting came with init): the stream is
            // opened once it is here, or has failed, so that it asks for frames.
            if (rowsOn && rowsMod === null && rowsLoading !== null) {
                const here = rowsLoading;
                rowsLoading.then(() => {
                    if (lastSession === session && here === rowsLoading) {
                        rowsLoading = null;
                        frame.hooks.onSession(session);
                    }
                });
                return;
            }
            // Whatever the last stream was, this one opens at the window's own size, which a
            // hidden window cannot measure now.
            if (follows && ownSize !== null && (term.cols !== ownSize.cols || term.rows !== ownSize.rows)) term.resize(ownSize.cols, ownSize.rows);
            follows = false;
            followed = null;
            document.body.classList.remove('lem-follow');
            const view = sessionMode(session) === 'view';
            if (view !== viewMode) dropKept();
            setView(view);
            if (viewMode) {
                agentView?.close();
                dictation?.drop();
            }
            const swsp = session.swsp;
            // A view's permit is no owner's: nothing of the machine is asked for on it.
            sessionsOn = viewMode ? null : swsp;
            if (sessionsOn === null) sessions?.disconnect();
            else sessions?.connect(sessionsOn);
            const id = swsp.newStreamId();
            // A stream replaced with a snapshot half drawn would leave the grid hidden, whatever
            // the stream said it was.
            snapshotEnd(false);
            dropNotice();
            // cid from the dashboard's own offer, never the engine's.
            stream = { id, swsp, cid: session.cid, opened: false, snapshot: false, loading: false, drawn: kept, begun: false, gather: null, held: null, heldAt: 0, heldBytes: 0, heldOwed: 0, holdTimer: 0 };
            canScroll = null;
            closeHistory();
            canHistory = false;
            histSkipUntil = 0;
            clearTimeout(scrollWait);
            scrollWait = 0;
            cancelAnimationFrame(frameGate);
            frameGate = 0;
            tmuxLines = 0;
            scrolledBack = 0;
            // The window follows what the link and this page take (connection.js).
            swsp.openCredit(id, { adaptive: true });
            asked = { cols: term.cols, rows: term.rows };
            const sent = swsp.send(id, FLAG_SYN, JSON.stringify({
                type: 'terminal', resource: frame.resourceId, mode: viewMode ? 'view' : 'control',
                cols: term.cols, rows: term.rows,
                ...synCopyMember(copyAllowed, copyOff),
                ...(rowsOn && rowsMod !== null ? { frames: rowsMake().ask() } : {}),
                ...(viewMode ? {} : { follow: true }),
            }));
            if (!kept) resetGrid();
            gate.session();
            resendStatus();
            // Only where the keys already are: a reconnect that took them from a dashboard
            // button tripped the focus guard.
            if (document.hasFocus()) keysIn();
            // A SYN the open channel would not take: no stream will ever answer. The
            // connection ends, as for input that did not go.
            if (!sent && swsp.open) frame.onSendFailed(swsp.dc);
        },
        onStreamFrame(f) {
            if (files.owns(f.streamId)) {
                files.onFrame(f);
                return;
            }
            if (reads.owns(f.streamId)) {
                reads.onFrame(f);
                return;
            }
            if (lister.owns(f.streamId)) {
                lister.onFrame(f);
                return;
            }
            if (agentView?.stream.owns(f.streamId)) {
                agentView.stream.onFrame(f);
                return;
            }
            if (agentAsk?.stream.owns(f.streamId)) {
                agentAsk.stream.onFrame(f);
                return;
            }
            if (sessions?.owns(f.streamId)) {
                sessions.onFrame(f);
                return;
            }
            if (opens?.owns(f.streamId)) {
                opens.onFrame(f);
                return;
            }
            if (stream === null || f.streamId !== stream.id) return;
            stream.swsp.onArrived(f, false);
            folderSoon();
            if (f.flags & FLAG_SYN) {
                // What a stream is, its first reply says once: a later one that changed it
                // mid-snapshot would leave the grid hidden with nothing to end it.
                if (!stream.opened) {
                    // Frames where the engine offers them; xterm.js's own screen at once where not.
                    stream.frames = rowsMod !== null && rowsMod.synFrames(f.payload);
                    // A screen is kept only where the one that drew it draws the next.
                    if (stream.frames !== (rowsView?.on === true)) dropKept();
                    if (stream.frames) {
                        if (kept) resetGrid();
                        rowsMake().start(viewMode, rowsMod.synColours(f.payload));
                        refit();
                    } else rowsView?.stop();
                    pickRenderer();
                    stream.snapshot = synSnapshot(f.payload);
                    if (stream.snapshot && !kept) term.write(SNAPSHOT_COLOURS);
                    // An engine from before follow keeps sending this window's size: it is
                    // drawn at its own, as before.
                    follows = !viewMode && synFollow(f.payload);
                    if (follows) refit();
                    stream.files = !viewMode && synFiles(f.payload);
                    stream.read = !viewMode && synRead(f.payload);
                    stream.list = stream.read && synList(f.payload);
                    stream.agent = !viewMode && synAgent(f.payload);
                    if (stream.agent) openAgent();
                    else agentView?.close();
                    stream.folderChecked = stream.files && synFolderChecked(f.payload);
                    stream.filesRestart = !viewMode && synFilesRestart(f.payload);
                    stream.agentSetup = !viewMode && synAgentSetup(f.payload);
                    if (stream.agentSetup) offerAsk();
                    else agentAsk?.stop();
                    // A tab's own shell has no question to show.
                    stream.opens = !viewMode && !frame.viaTab && synOpen(f.payload);
                    if (stream.opens) takeOpens();
                    else opens?.close();
                }
                stream.opened = true;
                agentStart?.step();
                canScroll = viewMode || stream.snapshot ? false : touchScroll(synScroll(f.payload), byVersion);
                canHistory = stream.frames || (!stream.snapshot && synHistory(f.payload, viewMode));
                if (!viewMode && synCopy(f.payload)) frame.post({ v: 1, t: 'copy_supported' });
                // On a stream of frames the rows send it (term-rows.js).
                stream.colours = !viewMode && !stream.frames && synColours(f.payload);
                tellColours();
                if (viewMode) {
                    const z = synSize(f.payload);
                    if (z !== null) {
                        viewSize = z;
                        layoutView();
                        postView(viewSizeMessage(stream.cid, z));
                    }
                }
                return;
            }
            sizeHold.take(f, (viewMode || follows) && isSize(f));
        },
        // The engine's words go nowhere.
        onStreamReset(id, why, code) {
            if (files.owns(id)) {
                files.onReset(id, code);
                return;
            }
            if (reads.owns(id)) {
                reads.onReset(id, code);
                return;
            }
            if (lister.owns(id)) {
                lister.onReset(id, code);
                return;
            }
            if (agentView?.stream.owns(id)) {
                agentView.stream.onReset(id, code);
                return;
            }
            if (agentAsk?.stream.owns(id)) {
                agentAsk.stream.onReset(id, code);
                return;
            }
            if (sessions?.owns(id)) {
                sessions.onReset(id, code);
                return;
            }
            if (opens?.owns(id)) {
                opens.drop();
                return;
            }
            if (stream !== null && id === stream.id) {
                dropSize();
                closeHistory();
                if (viewMode) postView(streamEndMessage(stream.cid, stream.opened));
                snapshotEnd(false);
                dropKept();
                stream = null;
                lastScreen.ended();
                ended('\r\n[session ended]\r\n');
                dictationOver();
            }
        },
        onSessionEnd() {
            files.endAll();
            reads.endAll();
            lister.endAll();
            agentView?.disconnect();
            agentAsk?.disconnect();
            sessionsOn = null;
            sessions?.disconnect();
            opens?.drop();
            sessionWaits = null;
            dropSize();
            closeHistory();
            askAt = null;
            snapshotEnd(false);
            if (stream !== null && !kept) {
                ended('\r\n[disconnected]\r\n');
                keep(stream.drawn);
            }
            stream = null;
        },
    };
    void parseWatch.checked.then(() => {
        if (sessionWaits !== null) frame.hooks.onSession(sessionWaits);
    });
    // Nothing goes back to the program: no title report and no answer to an OSC 7501 query. A view
    // never sends a title.
    let lastTitle = '';
    let lastStatus = 'none';
    const postTitle = (s) => {
        if (!viewMode) frame.post({ v: 1, t: 'title', s });
    };
    const postStatus = (s) => frame.post({ v: 1, t: 'status', s });
    const sendTitle = latestSender(postTitle, SIGNALS.every);
    const sendStatus = latestSender(postStatus, SIGNALS.every);
    const tellTitle = (s) => {
        lastTitle = s;
        sendTitle(s);
    };
    // An agent's session knows its state better than anything its program prints: while it says
    // one, that is the terminal's.
    let programSaid = 'none';
    let agentSaid = 'none';
    const tellShown = () => {
        lastStatus = shownStatus(programSaid, agentSaid);
        sendStatus(lastStatus);
    };
    const tellStatus = (s) => {
        programSaid = s;
        tellShown();
    };
    tellAgentStatus = (s) => {
        agentSaid = s;
        tellShown();
    };
    // The program does not tell an OSC 7501 state again, so a new attachment resends the latest
    // once.
    resendStatus = () => {
        postTitle(lastTitle);
        postStatus(lastStatus);
    };
    term.onTitleChange((t) => {
        if (drawing !== null) drawing.title = titleText(t);
        else tellTitle(titleText(t));
    });
    term.parser.registerOscHandler(7501, (data) => {
        const s = programStatus(data);
        if (s === null) return true;
        if (drawing !== null) drawing.status = s;
        else tellStatus(s);
        return true;
    });
    // RIS ends every OSC 7501 record; xterm's own reset goes on (false), and would keep the
    // links of the screens it replaces.
    term.parser.registerEscHandler({ final: 'c' }, () => {
        dropMarkers(term);
        if (drawing !== null) drawing.status = 'none';
        else tellStatus('none');
        return false;
    });
    let lastBellPost = -Infinity;
    term.onBell(() => {
        const now = performance.now();
        if (now - lastBellPost < SIGNALS.bellEvery) return;
        lastBellPost = now;
        frame.post({ v: 1, t: 'bell' });
    });
    early.bind(hooks, () => document.hasFocus());
}

if (typeof window !== 'undefined') main();
