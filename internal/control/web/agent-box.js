// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The message box of the Agent view. It knows nothing of the terminal or the connection: what it
// wants done goes through act, and what it shows comes through update.
//
// The page that mounts it sets --lem-agent-fg and --lem-agent-bg to its two colours (and may set
// --lem-agent-ring, --lem-agent-font, --lem-agent-size, --lem-agent-lift and --lem-agent-line),
// and keeps this one element for as long as the terminal is open: another layout moves the element
// and never makes a second. typed tells that page each change of the draft, to keep for a reload.

import { UNKNOWN_AGENT, agentNames } from './agent-names.js';
import { LAST_PATH, plain, unquote } from './paths.js';

// One action is one line of at most 256 KiB to the engine, its id and quoting included.
const MAX_ACTION = 256 * 1024 - 512;
const MAX_LISTED = 200;
// Shorter than this, what is being sent is not shown: a row that comes and goes is a flicker.
const SENDING_AFTER = 400;
// Send and Stop stand elsewhere while the agent asks: a press meant for the one is not the other's.
const MOVED = 500;
// From here the field is as tall as it gets, so it is not measured at every key.
const MEASURE_UP_TO = 20000;

// [label, label where there is little room] of the modes known, to show one in words. What can be
// chosen is only ever the session's own list.
const MODES = Object.freeze({
    'claude-code': {
        default: ['Ask before edits', 'Ask'], acceptEdits: ['Accept edits', 'Edits'], plan: ['Plan', 'Plan'], auto: ['Auto', 'Auto'],
        dontAsk: ['Don’t ask', 'Don’t ask'], bypassPermissions: ['Bypass permissions', 'Bypass'],
    },
});
// The codes that say for sure it did not happen.
const WHY = (agent) => ({
    failed: 'Not sent',
    gone: 'Not sent: the conversation has ended',
    busy: 'Not sent: the session is busy',
    stopped: `Not sent. ${agent} takes messages again once something is typed in the terminal`,
    invalid: 'Not sent: the session refused it',
    unsupported: 'Not sent: the session does not take this',
});
const REFUSALS = Object.keys(WHY(''));

// Of a first message, which the terminal itself has to take.
const FIRST = (agent) => ({
    ...WHY(agent),
    invalid: 'Not sent: there is unsent text in the terminal',
    unsupported: 'Not sent: send the first message in the terminal',
});
const UNKNOWN = 'May not have been sent';

// The most a run of them can be: MAX_FILES paths of 4 KiB, each written at most four times as long.
const PATHS_TAIL = 16 * (4 * 4096 + 3);

// A message as the session has it: its words, and the absolute paths that end it, at most max of
// them and each one that keep takes. The plugin writes the files that went with a message so.
export function endPaths(text, keep = () => true, max = MAX_FILES) {
    const cut = Math.max(0, text.length - PATHS_TAIL);
    let words = text.slice(cut).trimEnd();
    const paths = [];
    while (paths.length < max) {
        const m = LAST_PATH.exec(words);
        if (m === null) break;
        const path = unquote(m[1]);
        if (!path.startsWith('/') || !keep(path)) break;
        paths.unshift(path);
        words = words.slice(0, m.index).trimEnd();
    }
    return { words: text.slice(0, cut) + words, paths };
}

// A picture Lem put in its paste folder, by the name it gives one: "paste-" and when it came.
export const isPasted = (path) => /^\/(?:[^/]+\/)*\.lem\/pasted\/paste-\d{8}-\d{6}(?:-\d{1,3})?\.[a-z0-9]{1,8}$/.test(path);

// Whether the session's copy of a message is one this page sent with these words and these paths.
export function isSent(words, paths, copy) {
    if (paths.length === 0) return asTaken(words) === asTaken(copy);
    const end = endPaths(asTaken(copy), () => true, paths.length);
    return end.paths.length === paths.length && end.paths.every((p, i) => p === paths[i]) && asTaken(end.words) === asTaken(words);
}

// A user message as it is shown: its words, and the files that end it. sent: the files this page
// sent it with, { name, path, file, into } each, or null. Without them, a page that did not send
// it, or sent it before a reload, knows only the pictures in Lem's paste folder, and by their
// paths; any other path stays in the words.
export function shownMessage(text, sent) {
    if (sent !== null && sent.length > 0) {
        const end = endPaths(text, () => true, sent.length);
        if (end.paths.length === sent.length && end.paths.every((p, i) => p === sent[i].path)) return { words: end.words, files: sent };
    }
    const end = endPaths(text, isPasted);
    return { words: end.words, files: end.paths.map((path) => ({ name: path.slice(path.lastIndexOf('/') + 1), path, file: null, into: 'paste' })) };
}

// A message as the session has it: the engine takes the other control characters out.
export const asTaken = (s) => s.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();

// Without the blank lines around it; the first line keeps its indent, as pasted code needs it.
export function messageText(value) {
    return value.replace(/^\s*\n/, '').trimEnd();
}

// Where a message names ref, as a word of its own; -1 for nowhere.
function refAt(text, ref) {
    let at = text.lastIndexOf(ref);
    while (at >= 0 && !(/(^|\s)$/.test(text.slice(0, at)) && /^(?!-?\d)/.test(text.slice(at + ref.length)))) at = at === 0 ? -1 : text.lastIndexOf(ref, at - 1);
    return at;
}
export const refersTo = (text, ref) => refAt(text, ref) >= 0;
export const endsInRef = (text, ref) => refAt(text, ref) >= 0 && text.slice(refAt(text, ref) + ref.length).trim() === '';

// A message with the reference `now` in the place of `was`, or on a line of its own at the end where
// it has no `was`; '' for none.
export function withRef(text, was, now) {
    const at = was === null ? -1 : refAt(text, was);
    if (at < 0) return now === '' ? text : `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${now} `;
    const [before, after] = [text.slice(0, at), text.slice(at + was.length)];
    if (now !== '') return before + now + after;
    const rest = after.replace(/^ /, '');
    return (rest === '' || rest.startsWith('\n') ? before.replace(/\n$/, '') : before) + rest;
}

const bare = (name) => (name.startsWith('/') ? name.slice(1) : name);

// A name with a space, a control or an invisible character could not be told from another.
export function cleanCommands(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const c of list) {
        if (c === null || typeof c !== 'object' || typeof c.name !== 'string') continue;
        const name = bare(c.name);
        if (name.length > 128 || !/^[^\s/\p{C}][^\s\p{C}]*$/u.test(name) || seen.has(name)) continue;
        seen.add(name);
        out.push({ name, send: c.name, description: typeof c.description === 'string' ? plain(c.description) : '' });
    }
    return out;
}

// The command name being written, when the caret is in it; else null. A selection counts by its
// end: the browser's undo of a pick leaves the name selected.
export function slashToken(value, caret) {
    if (!value.startsWith('/')) return null;
    const end = value.search(/\s/);
    const token = end < 0 ? value : value.slice(0, end);
    return caret >= 1 && caret <= token.length ? token.slice(1) : null;
}

export function filterCommands(commands, token) {
    const t = token.toLowerCase();
    const rank = (c) => {
        const n = c.name.toLowerCase();
        if (n === t) return 0;
        if (n.startsWith(t)) return 1;
        if (n.split(/[:_-]/).some((part) => part.startsWith(t))) return 2;
        if (n.includes(t)) return 3;
        return 4;
    };
    return commands.map((c) => [rank(c), c]).filter(([r]) => r < 4).sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}

// What a message becomes. `queue` while the session is idle starts a turn as `send` does, so it is
// used whatever this page believes: a page that is a moment behind would else push the message
// into a turn that has just begun. files are the paths of what goes with it: never a command.
export function messageAction(text, can, commands, files = []) {
    if (files.length > 0) {
        if (!can.has('attach')) return null;
        const to = can.has('queue') ? 'queue' : can.has('send') ? 'send' : null;
        return to === null ? null : { do: to, text, files };
    }
    if (can.has('command')) {
        const m = /^\/(\S+)(?:\s+([^]*))?$/.exec(text);
        const c = m === null ? undefined : commands.find((x) => x.name === m[1]);
        if (c !== undefined) return m[2] ? { do: 'command', name: c.send, args: m[2] } : { do: 'command', name: c.send };
    }
    if (can.has('queue')) return { do: 'queue', text };
    if (can.has('send')) return { do: 'send', text };
    return null;
}

// At most this many files go with one message, as the engine takes.
export const MAX_FILES = 16;

// Where a file goes on the machine: a picture to Lem's paste folder, like one pasted in the
// terminal, anything else to the terminal's folder, like one dropped there.
export const fileInto = (file) => (typeof file?.type === 'string' && file.type.startsWith('image/') ? 'paste' : 'here');

// The files a paste carries. Files copied carry their names as text too, and go as files; a
// picture copied with text, as from a spreadsheet, is pasted as the text.
export function pastedFiles(cd) {
    if (!cd) return [];
    const files = Array.from(cd.items ?? []).filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter((f) => f !== null);
    if (files.some((f) => !f.type.startsWith('image/'))) return files;
    const text = cd.getData('text/plain');
    return typeof text === 'string' && text !== '' ? [] : files;
}

// A picture drawn small into a canvas of px by px. The frame loads no image by address, and needs
// none: the bytes are the user's own, decoded here, at the size shown however large the picture.
// Not an SVG: a drawing of shapes is no picture of its own to show, and Firefox would draw it.
// Whether there is one to draw.
export function drawPicture(c, file) {
    if (!(file instanceof Blob) || !file.type.startsWith('image/') || file.type === 'image/svg+xml' || typeof createImageBitmap !== 'function') return false;
    createImageBitmap(file, { resizeWidth: c.width, resizeHeight: c.height, resizeQuality: 'medium' }).then((img) => {
        c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height);
        img.close();
    }, () => {
        c.hidden = true;
    });
    return true;
}

export const tooLong = (action) => new TextEncoder().encode(JSON.stringify(action)).length > MAX_ACTION;

// 'send', 'line' (the browser writes the new line) or 'none'. Safari ends a composition before the
// Enter that ended it, which then says so only by its key code.
export function enterMeans(e, coarse) {
    if (e.isComposing || e.keyCode === 229) return 'line';
    if (e.ctrlKey || e.metaKey) return e.repeat ? 'none' : 'send';
    if (e.shiftKey || e.altKey || coarse) return 'line';
    return e.repeat ? 'none' : 'send';
}

// An answer of no known form leaves open whether it happened.
export function outcomeOf(o) {
    if (o !== null && typeof o === 'object') {
        if (o.ok === true) return { ok: true, code: '' };
        if (o.ok === false && REFUSALS.includes(o.code)) return { ok: false, code: o.code };
    }
    return { ok: false, code: 'unknown' };
}

export function contextPercent(context) {
    const { used, max } = context ?? {};
    if (!Number.isFinite(used) || !Number.isFinite(max) || used < 0 || max <= 0) return null;
    return Math.min(100, Math.round((used / max) * 100));
}

// [family, label]: "claude-opus-5-5" is Opus 5.5; any other name is shown as it came.
export function modelName(model) {
    const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?(?:\[\w+\])?$/.exec(model);
    if (m === null) return [model, plain(model, 60)];
    return [m[1], `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] === undefined ? '' : `.${m[3]}`}`];
}

// given: the session's { models, modes }, each of { name, label }. [value, label, short label] of
// every choice, which is the session's now, and whether there is any to make.
export function choices(kind, agent, current, given) {
    const known = kind === 'mode' && Object.hasOwn(MODES, agent) ? MODES[agent] : {};
    const words = (v, label) => (Object.hasOwn(known, v) ? known[v] : [label, label]);
    const named = given?.[kind === 'model' ? 'models' : 'modes'];
    // A label that is only the name, as Claude gives its modes, reads better in words known for it.
    const list = (Array.isArray(named) ? named : []).filter((c) => typeof c?.name === 'string' && typeof c.label === 'string')
        .slice(0, MAX_LISTED).map((c) => {
            const label = plain(c.label, 60);
            const [full, short] = words(c.name, label);
            return [c.name, c.label === c.name ? full : label, short];
        });
    const offered = list.length > 0;
    if (typeof current !== 'string' || current === '') return { list, at: -1, offered };
    const [value, label] = kind === 'model' && agent === 'claude-code' ? modelName(current) : [current, plain(current, 60)];
    let at = list.findIndex(([v]) => v === current);
    if (at < 0) at = list.findIndex(([v]) => v === value);
    if (at < 0) return { list: [[current, ...words(current, label)], ...list], at: 0, offered };
    if (kind === 'model' && current !== list[at][0]) list[at] = [value, label, label];
    return { list, at, offered };
}

const CSS = `
.lem-box {
    --fg: var(--lem-agent-fg, CanvasText); --bg: var(--lem-agent-bg, Canvas);
    --soft: color-mix(in srgb, var(--fg) 90%, var(--bg)); --line: var(--lem-agent-line, color-mix(in srgb, var(--fg) 24%, var(--bg)));
    --lift: var(--lem-agent-lift, color-mix(in srgb, var(--fg) 7%, var(--bg))); --press: color-mix(in srgb, var(--fg) 15%, var(--bg));
    container-type: inline-size; box-sizing: border-box; width: 100%; padding: 8px; color: var(--fg);
    padding-bottom: max(8px, env(safe-area-inset-bottom));
    font: var(--lem-agent-size, 14px)/1.43 var(--lem-agent-font, -apple-system, system-ui, sans-serif); touch-action: manipulation;
}
.lem-box * { box-sizing: border-box; }
.lem-box[hidden], .lem-box [hidden] { display: none !important; }
.lem-box button {
    flex: none; min-width: 32px; height: 32px; margin: 0; padding: 0 10px; border: 0; border-radius: 8px;
    font: inherit; color: var(--fg); background: none; cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.lem-box button:hover { background: var(--press); }
.lem-box button:focus-visible, .lem-box-pick:focus-within { outline: 2px solid var(--lem-agent-ring, #4c9aff); outline-offset: 1px; }
.lem-box-rows { list-style: none; margin: 0; padding: 0 4px; max-height: 30vh; max-height: 30dvh; overflow: auto; overscroll-behavior: contain; }
.lem-box-row { display: flex; align-items: center; gap: 8px; min-height: 28px; }
.lem-box-state { flex: none; }
.lem-box-text { flex: 1 1 0; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; unicode-bidi: isolate; }
.lem-box-row[data-state="asks"] { flex-wrap: wrap; gap: 0 4px; padding-bottom: 4px; }
.lem-box-row[data-state="asks"] .lem-box-text { flex: 1 0 100%; }
.lem-box-row[data-state="asks"] .lem-box-state { flex: 1 1 auto; }
.lem-box-note { padding: 0 4px 6px; }
.lem-box-frame { position: relative; border: 1px solid var(--line); border-radius: 14px; background: var(--lift); }
.lem-box-frame:focus-within { border-color: var(--soft); }
.lem-box-field {
    display: block; width: 100%; max-height: 40vh; max-height: min(40dvh, 15rem); margin: 0; padding: 10px 12px 4px;
    border: 0; outline: none; resize: none; overflow: auto; overscroll-behavior: contain;
    font: calc(var(--lem-agent-size, 14px) + 1px)/1.47 var(--lem-agent-font, -apple-system, system-ui, sans-serif);
    color: var(--fg); caret-color: var(--fg); background: none; -webkit-appearance: none; appearance: none;
}
.lem-box-field::placeholder { color: var(--soft); opacity: 1; }
.lem-box-bar { display: flex; align-items: center; gap: 4px; min-width: 0; padding: 4px 6px 6px; }
.lem-box-pick, .lem-box-fact {
    position: relative; display: flex; align-items: center; gap: 4px; flex: 0 1 auto; min-width: 0; height: 32px;
    padding: 0 6px; border-radius: 8px; white-space: nowrap;
}
.lem-box-pick:hover { background: var(--press); }
.lem-box-pick > span, .lem-box-fact > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; unicode-bidi: isolate; }
.lem-box-pick svg { flex: none; }
.lem-box-pick select {
    position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; border: 0; opacity: 0; cursor: pointer;
    font: 16px -apple-system, system-ui, sans-serif;
}
.lem-box-pick option { color: CanvasText; background: Canvas; }
.lem-box-short { display: none; }
.lem-box-context { flex: none; font-variant-numeric: tabular-nums; }
.lem-box-gap { flex: 1 1 0; }
/* While the agent asks: the field and Stop in a line, the field a little taller for words. */
.lem-box-asked .lem-box-frame { display: flex; flex-wrap: wrap; align-items: flex-end; }
.lem-box-asked .lem-box-files { flex: 0 0 100%; }
.lem-box-asked .lem-box-field { flex: 1 1 0; min-width: 0; max-height: calc(4.41em + 28px); padding: 9px 0 9px 12px; }
.lem-box-asked .lem-box-bar { flex: none; padding: 4px 6px; }
.lem-box-asked :is(.lem-box-pick, .lem-box-fact, .lem-box-gap) { display: none; }
.lem-box button.lem-box-send, .lem-box button.lem-box-stop { display: grid; place-items: center; width: 32px; padding: 0; border-radius: 50%; }
.lem-box button.lem-box-send { color: var(--bg); background: var(--fg); }
.lem-box button.lem-box-send[aria-disabled="true"] { color: var(--soft); background: var(--press); cursor: default; }
.lem-box button.lem-box-stop { border: 1px solid var(--line); }
.lem-box-list {
    position: absolute; left: -1px; right: -1px; bottom: calc(100% + 6px); z-index: 2; overflow: auto;
    overscroll-behavior: contain; padding: 4px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
}
.lem-box-item {
    display: flex; align-items: center; gap: 12px; min-height: 32px; padding: 0 8px; border-radius: 8px;
    cursor: pointer; white-space: nowrap;
}
.lem-box-item[aria-selected="true"] { background: var(--press); }
.lem-box-item span { overflow: hidden; text-overflow: ellipsis; unicode-bidi: isolate; }
.lem-box-item span:first-child { flex: 0 0 auto; max-width: 60%; }
.lem-box-item span:last-child { flex: 1 1 0; min-width: 0; }
.lem-box-files { display: flex; gap: 8px; padding: 8px 8px 0; overflow-x: auto; overscroll-behavior: contain; }
.lem-box-file {
    position: relative; display: flex; align-items: center; gap: 6px; flex: none; max-width: 200px; height: 48px;
    padding: 0 2px 0 4px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg);
}
.lem-box-file canvas { flex: none; width: 40px; height: 40px; border-radius: 6px; }
.lem-box-file-text { display: flex; flex-direction: column; min-width: 0; font-size: 12px; line-height: 16px; }
.lem-box-file-text span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; unicode-bidi: isolate; }
.lem-box-file-text span + span { color: var(--soft); }
.lem-box-file[data-state="sending"] canvas { opacity: 0.5; }
.lem-box button.lem-box-x { min-width: 28px; height: 28px; padding: 0; border-radius: 50%; display: grid; place-items: center; }
.lem-box button.lem-box-add { display: grid; place-items: center; width: 32px; padding: 0; border-radius: 50%; }
.lem-box-pickfile { display: none; }
.lem-box-said { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@container (max-width: 480px) {
    .lem-box-full { display: none; }
    .lem-box-short { display: inline; }
    .lem-box-row[data-state="asks"] .lem-box-state { flex-basis: 100%; }
    .lem-box-more { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
}
@media (pointer: coarse) {
    .lem-box button { min-width: 44px; height: 44px; }
    .lem-box button.lem-box-send, .lem-box button.lem-box-stop, .lem-box button.lem-box-add { width: 44px; }
    .lem-box button.lem-box-x { min-width: 44px; height: 44px; }
    .lem-box-pick, .lem-box-fact { height: 44px; }
    .lem-box-pick { min-width: 44px; }
    .lem-box-item { min-height: 44px; }
    /* iOS zooms into a focused field set any smaller than 16 px. */
    .lem-box-field { font-size: max(16px, calc(var(--lem-agent-size, 14px) + 1px)); }
    .lem-box-asked .lem-box-field { padding-top: 14px; padding-bottom: 14px; }
}
`;

let sheet = null;
function addStyles() {
    if (sheet === null) {
        sheet = new CSSStyleSheet();
        sheet.replaceSync(CSS);
    }
    if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}

function make(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}

function icon(size, d, fill) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const path = document.createElementNS(ns, 'path');
    const set = (e, o) => { for (const [k, v] of Object.entries(o)) e.setAttribute(k, v); };
    set(svg, { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true' });
    set(path, fill ? { d, fill: 'currentColor' }
        : { d, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    svg.append(path);
    return svg;
}

function button(label, onClick) {
    const b = make('button', '', label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
}

let boxes = 0;

// act(action, sent, files) resolves to the action's outcome; sent is told the id it went out with,
// which the session's queue names it by; files are what went with it, { name, path, file, into }.
// dropped(id) is told of a row let go of that is not in the conversation.
// files, where the page may send them: { can() whether it may now, to() where one added now goes,
// send(file, into, to, progress) resolving to the file's path on the machine or rejecting with
// { code }, why(code, name, done)
// the words for a failure, dropped(dataTransfer) the { files, folders } of a drop }.
// wrote() is told of each change of what the box holds while the agent asks (update's asked): the
// box is then one line that sends nothing, and its words go with an answer given above it.
// typed(raw) is told what the field holds, at each change of it.
export function createBox({ act, dropped = () => {}, wrote = () => {}, typed = () => {}, files: uploads = null }) {
    addStyles();
    const uid = `lem-box-${++boxes}`;
    let can = new Set();
    let state = {};
    let commands = [];
    let given = null;
    let session = null;
    let composing = false;
    // What was sent in mid-composition, until that composition ends or the next begins.
    let sentComposing = null;
    let stopping = false;
    let gone = false;
    let asked = false;
    let movedAt = -Infinity;
    // The list: what it shows, for which beginning, the command chosen and its place (-1: the
    // session no longer has it), and whether Esc closed it for this message.
    let shown = [];
    let listed = null;
    let choice;
    let at = 0;
    let dismissed = false;
    const outbox = new Set();
    let queued = [];
    let queueKey = '[]';
    let epoch = null;
    // The files that go with the next message, in order: each { file, name, into, state ('sending',
    // 'sent' or 'failed'), path, why, node }.
    let attached = [];

    const root = make('div', 'lem-box');
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', 'Message');
    const rows = make('ul', 'lem-box-rows');
    rows.setAttribute('aria-label', 'Waiting');
    const note = make('div', 'lem-box-note');
    const said = make('div', 'lem-box-said');
    // Always there: what a reader is to say is missed in an element that comes with its text.
    said.setAttribute('role', 'status');
    const frame = make('div', 'lem-box-frame');
    const list = make('div', 'lem-box-list');
    list.id = `${uid}-list`;
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Commands');
    list.hidden = true;
    const field = make('textarea', 'lem-box-field');
    field.rows = 1;
    field.spellcheck = true;
    field.setAttribute('autocapitalize', 'sentences');
    field.setAttribute('enterkeyhint', 'enter');
    field.setAttribute('aria-autocomplete', 'list');
    field.setAttribute('aria-controls', list.id);
    const bar = make('div', 'lem-box-bar');
    const model = picker('model', 'Model');
    const mode = picker('mode', 'Mode');
    const context = make('span', 'lem-box-fact lem-box-context');
    const percent = make('span');
    context.append(percent, make('span', 'lem-box-more', 'context'));
    const settled = (press) => () => { if (performance.now() - movedAt >= MOVED) press(); };
    const stop = button('', settled(interrupt));
    stop.className = 'lem-box-stop';
    stop.setAttribute('aria-label', 'Stop');
    stop.append(icon(12, 'M3 2h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z', true));
    const send = button('', settled(submit));
    send.className = 'lem-box-send';
    send.append(icon(16, 'M8 13V3M3.5 7.5 8 3l4.5 4.5', false));
    // The browser's own chooser, made at the press and gone once it answered: the box holds no
    // field of the browser's but its own. No accept list: a phone then offers its photos, its
    // camera and its files.
    let pickFile = null;
    const add = button('', () => {
        pickFile?.remove();
        const pick = make('input', 'lem-box-pickfile');
        pick.type = 'file';
        pick.multiple = true;
        pick.tabIndex = -1;
        pick.setAttribute('aria-hidden', 'true');
        pick.addEventListener('change', () => {
            pick.remove();
            if (pickFile !== pick) return;
            attach(Array.from(pick.files ?? []));
            back();
        });
        pick.addEventListener('cancel', () => pick.remove());
        pickFile = pick;
        root.append(pick);
        pick.click();
    });
    add.className = 'lem-box-add';
    add.setAttribute('aria-label', 'Attach');
    add.append(icon(16, 'M8 3v10M3 8h10', false));
    const shelf = make('div', 'lem-box-files');
    shelf.setAttribute('role', 'list');
    shelf.setAttribute('aria-label', 'Files');
    bar.append(add, ...model.parts, ...mode.parts, context, make('span', 'lem-box-gap'), stop, send);
    frame.append(list, shelf, field, bar);
    root.append(rows, note, said, frame);

    const coarse = () => matchMedia('(pointer: coarse)').matches;
    const agent = () => (typeof session?.agent === 'string' ? session.agent : '');
    const writable = () => can.has('send') || can.has('queue');
    const attachable = () => writable() && can.has('attach') && uploads !== null && uploads.can() === true;
    const busy = () => state.status === 'busy' || state.status === 'waiting';

    function tell(text) {
        note.textContent = text;
        said.textContent = text;
        note.hidden = text === '';
    }

    function ask(action, sent, files = []) {
        let p;
        try {
            p = Promise.resolve(act(action, sent, files));
        } catch (e) {
            p = Promise.reject(e);
        }
        return p.then(outcomeOf, () => outcomeOf(null));
    }

    // The frame keeps its height meanwhile: were it shorter for a moment, a conversation above,
    // read at its end, would be scrolled away from it.
    function grow() {
        // Not laid out, it would measure as nothing; render and the observer come back to it.
        if (field.offsetWidth === 0) return;
        if (field.value.length > MEASURE_UP_TO) {
            field.style.height = '100vh';
            return;
        }
        const top = field.scrollTop;
        frame.style.minHeight = `${frame.offsetHeight}px`;
        field.style.height = 'auto';
        field.style.height = `${field.scrollHeight}px`;
        frame.style.minHeight = '';
        field.scrollTop = top;
    }

    function changed() {
        render();
        grow();
        listUpdate();
        typed(field.value);
    }

    // Chromium drops a composition whose field is written to, and never says that it ended.
    function setField(value) {
        composing = false;
        field.value = value;
        dismissed = false;
        changed();
    }

    function focus() {
        field.focus({ preventScroll: true });
    }

    // What is written leaves the field at once, so the next message can be started, and is held in
    // the outbox until the session has it.
    const empty = () => asTaken(field.value) === '' && attached.length === 0;

    function submit() {
        if (asked) return;
        const raw = field.value;
        const text = messageText(raw);
        if (empty()) return;
        if (attached.some((a) => a.state === 'sending')) {
            tell('Sending the files first');
            return;
        }
        if (attached.some((a) => a.state === 'failed')) {
            tell('Remove the files that were not sent, or send them again');
            return;
        }
        const action = messageAction(text, can, commands, attached.map((a) => a.path));
        if (action === null) {
            tell(attached.length > 0 ? 'The session takes no files now' : 'The session takes no messages now');
            return;
        }
        if (tooLong(action)) {
            tell('Too long to send');
            return;
        }
        tell('');
        sentComposing = composing ? text : null;
        const files = takeFiles();
        setField('');
        post(raw, action, files);
    }

    function post(text, action, files = []) {
        const entry = { text, files, node: make('li', 'lem-box-row'), timer: 0, again: null, id: null, queued: false, epoch, lost: false, came: false };
        outbox.add(entry);
        entry.node.hidden = true;
        entry.node.append(make('span', 'lem-box-state', 'Sending'), make('span', 'lem-box-text', rowText(entry)));
        rows.append(entry.node);
        entry.timer = setTimeout(() => {
            entry.node.hidden = entry.queued;
            render();
        }, SENDING_AFTER);
        render();
        void ask(action, (id) => { entry.id = id; }, files.map(({ name, path, file, into }) => ({ name, path, file, into }))).then((o) => {
            clearTimeout(entry.timer);
            if (gone || !outbox.has(entry)) return;
            if (o.code === 'unknown' && waits(entry)) {
                entry.lost = true;
                return;
            }
            const why = o.code === 'unknown' ? UNKNOWN : (session?.id === 'home' ? FIRST : WHY)(agentNames(agent()).short)[o.code];
            if (o.ok || (o.code === 'unknown' && entry.came)) drop(entry, true);
            else if (o.code !== 'unknown' && field.value === '' && !composing && attached.length === 0 && !asked) {
                drop(entry);
                putFiles(entry.files);
                setField(text);
                tell(why);
            } else choose(entry, why);
        });
    }

    // landed: it is in the conversation. Any other row let go of is told to the page.
    function drop(entry, landed = false) {
        if (!landed && entry.id !== null) dropped(entry.id);
        outbox.delete(entry);
        entry.node.remove();
        render();
    }

    // A message sent from a Lem page is in the conversation. That alone says that one whose answer
    // was lost has come; one that still has its answer ahead takes the words first, so that they
    // never stand for another with the same ones.
    function came(text) {
        const same = [...outbox].filter((x) => !x.came && isSent(messageText(x.text), x.files.map((a) => a.path), text));
        const entry = same.find((x) => x.again === null && !x.lost) ?? same.find((x) => x.again === null || x.unsure);
        if (entry === undefined) return;
        if (entry.again === null) entry.came = true;
        else {
            if (said.textContent === UNKNOWN) said.textContent = '';
            drop(entry, true);
        }
    }

    // Nothing is sent again but by the user's press.
    function choose(entry, why) {
        entry.unsure = why === UNKNOWN;
        entry.again = button('Send again', () => {
            if (!outbox.has(entry)) return;
            const action = messageAction(messageText(entry.text), can, commands, entry.files.map((a) => a.path));
            if (action === null) return;
            drop(entry);
            back();
            post(entry.text, action, entry.files);
        });
        const edit = button('Edit', () => {
            drop(entry);
            putFiles(entry.files);
            setField(field.value === '' ? entry.text : `${entry.text}\n\n${field.value}`);
            focus();
        });
        const forget = button('Dismiss', () => {
            drop(entry);
            back();
        });
        const label = make('span', 'lem-box-state', why);
        said.textContent = why;
        entry.node.dataset.state = 'asks';
        entry.node.replaceChildren(make('span', 'lem-box-text', rowText(entry)), label, entry.again, edit, forget);
        entry.node.hidden = false;
        render();
        rows.scrollTop = entry.node.offsetTop - rows.offsetTop;
    }

    // The pressed button is gone: the keys go to the field and not to the page. On a phone that
    // would bring the keyboard up.
    function back() {
        if (!coarse()) focus();
    }

    // What a row of the outbox says of a message: its words, or the files it is.
    function rowText(entry) {
        const words = plain(entry.text);
        if (words !== '' || entry.files.length === 0) return words;
        return entry.files.length === 1 ? plain(entry.files[0].name) : `${entry.files.length} files`;
    }

    // Each file goes to the machine at once, one after another, and the message names it once it
    // is there. A failure keeps it in the shelf, to send again or remove; the draft is never touched.
    // Where it goes is settled as it is added: another session may be shown by the time it is sent.
    function attach(list, to = uploads?.to()) {
        if (!attachable()) {
            if (list.length > 0) tell('The session takes no files now');
            return;
        }
        for (const file of list) {
            if (attached.length >= MAX_FILES) {
                tell(`At most ${MAX_FILES} files go with a message`);
                break;
            }
            const a = { file, name: typeof file.name === 'string' && file.name !== '' ? file.name : 'Picture', into: fileInto(file), to, state: 'sending', path: null, why: '', done: 0, node: null, stop: null };
            attached.push(a);
            draw(a);
            upload(a);
        }
        render();
    }

    let sending = Promise.resolve();
    function upload(a) {
        a.state = 'sending';
        a.done = 0;
        draw(a);
        sending = sending.then(async () => {
            if (!attached.includes(a)) return;
            a.stop = new AbortController();
            try {
                a.path = await uploads.send(a.file, a.into, a.to, (p) => {
                    a.done = p;
                    draw(a);
                }, a.stop.signal);
                a.state = typeof a.path === 'string' ? 'sent' : 'failed';
            } catch (e) {
                if (!attached.includes(a)) return;
                a.state = 'failed';
                a.why = uploads.why?.(e?.code, a.name, a.done) ?? 'Not sent';
            }
            if (gone || !attached.includes(a)) return;
            draw(a);
            render();
        });
    }

    function draw(a) {
        if (a.node === null) {
            a.node = make('div', 'lem-box-file');
            a.node.setAttribute('role', 'listitem');
            const words = make('span', 'lem-box-file-text');
            a.words = [make('span', '', plain(a.name, 120)), make('span')];
            words.append(...a.words);
            a.again = button('Send again', () => upload(a));
            const x = button('', () => {
                unattach(a);
                back();
            });
            x.className = 'lem-box-x';
            x.setAttribute('aria-label', `Remove ${plain(a.name, 120)}`);
            x.append(icon(12, 'M4 4l8 8M12 4l-8 8', false));
            a.node.append(thumb(a), words, a.again, x);
        }
        a.node.dataset.state = a.state;
        a.again.hidden = a.state !== 'failed';
        const now = a.state === 'sending' ? `Sending ${Math.floor(a.done * 100)}%` : a.state === 'failed' ? a.why || 'Not sent' : '';
        if (a.words[1].textContent !== now) a.words[1].textContent = now;
        if (!shelf.contains(a.node)) shelf.append(a.node);
    }

    // A picture as a small drawing of itself.
    function thumb(a) {
        const c = make('canvas');
        c.setAttribute('aria-hidden', 'true');
        const px = Math.round(40 * Math.min(3, window.devicePixelRatio || 1));
        c.width = px;
        c.height = px;
        c.hidden = a.into !== 'paste' || !drawPicture(c, a.file);
        return c;
    }

    function unattach(a) {
        // One still on its way stops there, and the engine keeps nothing of it.
        if (a.state === 'sending') a.stop?.abort();
        attached = attached.filter((x) => x !== a);
        a.node?.remove();
        render();
    }

    // The shelf's files, which then go with a message.
    function takeFiles() {
        const files = attached;
        attached = [];
        for (const a of files) a.node?.remove();
        return files;
    }

    function putFiles(files) {
        for (const a of files) {
            attached.push(a);
            if (a.state === 'sending') upload(a);
            else draw(a);
        }
    }

    function interrupt() {
        if (stopping || !can.has('interrupt') || !busy()) return;
        stopping = true;
        void ask({ do: 'interrupt' }).then((o) => {
            stopping = false;
            if (gone) return;
            // gone: the turn had ended by itself.
            tell(o.ok || o.code === 'gone' ? '' : o.code === 'unknown' ? 'May not have stopped' : 'Not stopped');
        });
    }

    // The browser's own list under a label of ours: a phone's picker, its keys and its Esc come
    // with it, and the label can be short where there is little room.
    function picker(kind, label) {
        const pick = make('span', 'lem-box-pick');
        const fact = make('span', 'lem-box-fact');
        const [full, factFull] = [make('span', 'lem-box-full'), make('span', 'lem-box-full')];
        const [short, factShort] = [make('span', 'lem-box-short'), make('span', 'lem-box-short')];
        const select = make('select');
        select.setAttribute('aria-label', label);
        for (const e of [full, short]) e.setAttribute('aria-hidden', 'true');
        pick.append(full, short, icon(10, 'M3 6l5 5 5-5', false), select);
        fact.append(factFull, factShort);
        let drawn = '';
        // Chosen here and not yet in the session's state; asking until it is answered.
        let wanted = null;
        let asking = 0;
        select.addEventListener('change', () => {
            wanted = select.value;
            const mine = ++asking;
            draw();
            void ask({ do: 'set', [kind]: wanted }).then((o) => {
                if (gone || mine !== asking) return;
                asking = 0;
                if (!o.ok) wanted = null;
                tell(o.ok ? '' : o.code === 'unknown' ? `${label} may not have changed` : `${label} not changed`);
                draw();
            });
        });
        function draw() {
            const { list: all, at: current, offered: any } = choices(kind, agent(), state[kind], given);
            const mine = wanted === null ? -1 : all.findIndex(([v]) => v === wanted);
            const i = mine >= 0 ? mine : current;
            const offered = can.has('set') && any && all.length > 1;
            pick.hidden = !offered;
            fact.hidden = offered || i < 0;
            const [, name, small] = all[i] ?? ['', label, label];
            for (const [e, t] of [[full, name], [factFull, name], [short, small], [factShort, small]]) if (e.textContent !== t) e.textContent = t;
            // Left alone while nothing changed: an open list would close under the finger.
            const key = JSON.stringify(all);
            if (key !== drawn) {
                drawn = key;
                select.replaceChildren(...all.map(([v, t]) => {
                    const o = make('option', '', t);
                    o.value = v;
                    return o;
                }));
                select.selectedIndex = i;
            }
            if (select.selectedIndex !== i) select.selectedIndex = i;
        }
        return { parts: [pick, fact], draw, settled: () => { if (asking === 0) wanted = null; } };
    }

    function listUpdate() {
        if (!field.value.startsWith('/')) {
            dismissed = false;
            listed = null;
        }
        let token = can.has('command') && !asked && !dismissed && document.activeElement === field
            ? slashToken(field.value, field.selectionEnd) : null;
        if (token !== null) {
            const room = Math.min(320, frame.getBoundingClientRect().top - 12);
            list.style.maxHeight = `${Math.max(0, room)}px`;
            // Too little for one command: keys must not choose from a list nobody sees.
            if (room < 52) token = null;
        }
        const next = token === null ? [] : filterCommands(commands, token).slice(0, MAX_LISTED);
        // The session may send its commands at any time, between the look at the list and the press
        // of Enter: the choice stays on its command, and goes to no other by itself.
        if (token !== null && token !== listed) {
            listed = token;
            choice = undefined;
        }
        const same = next.length === shown.length && next.every((c, i) => c.name === shown[i].name && c.description === shown[i].description);
        shown = next;
        choice ??= shown[0]?.name;
        const was = at;
        at = shown.findIndex((c) => c.name === choice);
        if (same) {
            // Marking scrolls to the choice: with nothing changed, a list being read stays put.
            if (at !== was) mark();
            return;
        }
        list.replaceChildren(...shown.map((c, i) => {
            const item = make('div', 'lem-box-item');
            item.id = `${uid}-${i}`;
            item.setAttribute('role', 'option');
            item.append(make('span', '', `/${c.name}`), make('span', '', c.description));
            item.addEventListener('click', () => pickCommand(c));
            return item;
        }));
        list.hidden = shown.length === 0;
        said.textContent = list.hidden ? '' : `${shown.length} ${shown.length === 1 ? 'command' : 'commands'}`;
        mark();
    }

    function mark() {
        [...list.children].forEach((e, i) => e.setAttribute('aria-selected', String(i === at)));
        if (list.hidden || at < 0) field.removeAttribute('aria-activedescendant');
        else {
            field.setAttribute('aria-activedescendant', `${uid}-${at}`);
            list.children[at].scrollIntoView({ block: 'nearest' });
        }
    }

    // As typed, so the browser's undo takes it back; only what is missing where the name was begun,
    // so that after an undo the caret is where it was.
    function pickCommand(c) {
        const space = field.value.search(/\s/);
        const end = space < 0 ? field.value.length : space;
        const name = `/${c.name}`;
        const from = name.startsWith(field.value.slice(0, end)) ? end : 0;
        const text = `${name.slice(from)}${space < 0 ? ' ' : ''}`;
        focus();
        field.setSelectionRange(from, end);
        // In mid-composition the value is written instead: typed into, the composition would go on,
        // and take the next Enter for its own.
        if (composing) setField(`${name}${field.value.slice(end) || ' '}`);
        else if (text !== '' && !document.execCommand('insertText', false, text)) field.setRangeText(text, from, end, 'end');
        field.setSelectionRange(name.length + 1, name.length + 1);
        changed();
    }

    function onKey(e) {
        if (composing || e.isComposing || e.keyCode === 229) return;
        const open = !list.hidden;
        const alone = !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
        if (e.key === 'Escape') {
            e.preventDefault();
            if (open) {
                dismissed = true;
                listUpdate();
            } else if (!e.repeat && state.status === 'busy') interrupt();
        } else if (open && alone && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            at = e.key === 'ArrowDown' ? (at + 1) % shown.length : (at < 1 ? shown.length : at) - 1;
            choice = shown[at].name;
            mark();
        } else if (open && alone && (e.key === 'Tab' || (e.key === 'Enter' && field.value !== `/${shown[at]?.name}`))) {
            e.preventDefault();
            if (!e.repeat && at >= 0) pickCommand(shown[at]);
        } else if (e.key === 'Enter') {
            const means = enterMeans(e, coarse());
            if (means === 'line') return;
            e.preventDefault();
            if (means === 'send') submit();
        }
    }

    function render() {
        const held = field.value !== '' || attached.length > 0 || document.activeElement === field;
        // A field with a draft or the keys in it stays, whatever the session takes now: taken away
        // in mid-word, the rest of the word would go elsewhere.
        root.hidden = !held && !asked && outbox.size === 0 && !['send', 'queue', 'interrupt'].some((a) => can.has(a))
            && !(can.has('set') && given !== null);
        const wasHidden = field.hidden;
        field.hidden = !writable() && !held && !asked;
        if (wasHidden && !field.hidden) grow();
        // These two keep their place: another control moved into it would take a press meant for them.
        send.hidden = asked;
        send.style.visibility = writable() ? '' : 'hidden';
        // aria-disabled, not disabled: a disabled button drops the keys it has to the page.
        send.setAttribute('aria-disabled', String(empty()));
        add.hidden = !attachable() || asked;
        shelf.hidden = attached.length === 0;
        send.setAttribute('aria-label', busy() && can.has('queue') ? 'Queue' : 'Send');
        const stopHad = document.activeElement === stop;
        stop.hidden = !can.has('interrupt') || !busy();
        if (stopHad && stop.hidden) focus();
        for (const { again } of outbox) if (again !== null) again.style.visibility = writable() ? '' : 'hidden';
        rows.hidden = asked || [...rows.children].every((r) => r.hidden);
        const names = agentNames(agent());
        const name = names === UNKNOWN_AGENT ? 'Message' : `Message ${names.short}`;
        field.setAttribute('aria-label', name);
        field.placeholder = `${name}…`;
        model.draw();
        mode.draw();
        const used = contextPercent(state.context);
        context.hidden = used === null;
        percent.textContent = `${used}%`;
        if (asked) wrote();
    }

    // Whether the session itself says that it has this one waiting.
    function waits(entry) {
        return entry.id !== null && entry.epoch === epoch && Array.isArray(state.queue) && state.queue.some((x) => x?.id === entry.id);
    }

    function drawQueue() {
        const all = (Array.isArray(state.queue) ? state.queue : []).filter((x) => typeof x?.text === 'string');
        // One sent from here is shown as queued and no longer as on its way, for as long as it
        // waits: its answer comes only when its turn does.
        for (const entry of [...outbox]) {
            if (waits(entry)) {
                // The same words were another's.
                entry.came = false;
                if (entry.again !== null && !entry.unsure) continue;
                // It came, though the connection was lost before its answer.
                if (entry.again !== null) entry.lost = true;
                entry.again = null;
                entry.queued = true;
                entry.node.hidden = true;
            } else if (entry.lost) {
                entry.lost = false;
                // Out of the queue is taken or refused, and the answer that tells them apart is lost.
                if (entry.came) drop(entry, true);
                else choose(entry, UNKNOWN);
            }
        }
        const q = all.map((x) => plain(x.text));
        const key = JSON.stringify(q);
        if (key === queueKey) return;
        queueKey = key;
        for (const n of queued) n.remove();
        queued = q.map((text) => {
            const n = make('li', 'lem-box-row');
            n.append(make('span', 'lem-box-state', 'Queued'), make('span', 'lem-box-text', text));
            return n;
        });
        rows.prepend(...queued);
    }

    field.addEventListener('keydown', onKey);
    // Anywhere in the box: a paste lands on what has the keys, the field or one of its buttons.
    root.addEventListener('paste', (e) => {
        if (!attachable()) return;
        const files = pastedFiles(e.clipboardData);
        if (files.length === 0) return;
        e.preventDefault();
        attach(files);
    });
    field.addEventListener('input', () => {
        // What was told was of the message before.
        if (!note.hidden) tell('');
        changed();
    });
    field.addEventListener('compositionstart', () => {
        composing = true;
        sentComposing = null;
    });
    field.addEventListener('compositionend', (e) => {
        composing = false;
        // Some keyboards write the word they were on once more into the field emptied under them.
        if (sentComposing !== null && e.data !== '' && field.value === e.data && sentComposing.endsWith(e.data)) setField('');
        sentComposing = null;
    });
    for (const type of ['focus', 'blur']) {
        field.addEventListener(type, () => {
            listUpdate();
            render();
        });
    }
    for (const type of ['keyup', 'click']) field.addEventListener(type, listUpdate);
    // A press on a button or the list leaves the keys, and a phone's keyboard, where they are.
    root.addEventListener('mousedown', (e) => {
        if (e.target !== field && !(e.target instanceof HTMLSelectElement)) e.preventDefault();
    });
    // What is typed here is the box's alone: no bubbling listener further out, the terminal's or
    // an approval's, gets to see it. Capturing ones on the window or the document come first and
    // cannot be kept out from here: the page that mounts the box leaves its element out of those,
    // or a copy here would, for one, put the terminal's selection on the clipboard.
    for (const type of ['keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'change', 'paste', 'copy', 'cut',
        'compositionstart', 'compositionupdate', 'compositionend']) {
        root.addEventListener(type, (e) => e.stopPropagation());
    }
    let width = 0;
    const resized = new ResizeObserver(() => {
        if (root.clientWidth === width) return;
        width = root.clientWidth;
        if (width > 0) grow();
    });
    resized.observe(root);
    window.addEventListener('resize', listUpdate);

    tell('');
    render();

    return {
        element: root,
        // Each member counts whole; one left out stays as it was.
        update(next) {
            const turned = next.asked !== undefined && next.asked !== asked;
            if (turned) {
                asked = next.asked;
                movedAt = performance.now();
            }
            const had = document.activeElement;
            if (next.can !== undefined) can = new Set(Array.isArray(next.can) ? next.can : []);
            if (next.session !== undefined) session = next.session;
            if (next.choices !== undefined) given = next.choices;
            if (next.epoch !== undefined) epoch = next.epoch;
            if (next.commands !== undefined) commands = cleanCommands(next.commands);
            if (next.state !== undefined) {
                state = next.state !== null && typeof next.state === 'object' ? next.state : {};
                model.settled();
                mode.settled();
                drawQueue();
            }
            root.classList.toggle('lem-box-asked', asked);
            listUpdate();
            render();
            if (!turned) return;
            grow();
            // What had the keys may have gone from the box with the rest.
            if (had !== field && root.contains(had) && had.getClientRects().length === 0) back();
        },
        // Its words as they would go with an answer, '' for none.
        get words() { return asTaken(field.value); },
        get empty() { return empty(); },
        // Empties the field; put() takes back what this gives.
        take() {
            const raw = field.value;
            sentComposing = composing ? messageText(raw) : null;
            setField('');
            return raw;
        },
        put(raw) { setField(field.value === '' ? raw : `${raw}\n\n${field.value}`); },
        // The user goes to another session: what was not sent stays with this one, and nothing of it
        // can be sent there. enter() puts back the files, and the messages the session may have taken.
        leave() {
            pickFile = null;
            const back = [...outbox].filter((x) => x.again !== null && !x.unsure);
            const unsure = [...outbox].filter((x) => !back.includes(x) && !x.came && !waits(x));
            const files = [...back.flatMap((x) => x.files), ...takeFiles()];
            const draft = [...back.map((x) => x.text), field.value].filter((t) => t !== '').join('\n\n');
            for (const x of outbox) {
                clearTimeout(x.timer);
                drop(x, true);
            }
            for (const a of files) if (a.state === 'sending') a.stop?.abort();
            setField('');
            tell('');
            return { draft, files, unsure };
        },
        enter({ files, unsure }) {
            putFiles(files);
            for (const x of unsure) {
                outbox.add(x);
                rows.append(x.node);
                choose(x, UNKNOWN);
            }
            render();
        },
        // Its height for what it holds, now that it is on the page.
        fit: grow,
        // Lines of a file named in the message (withRef), for the panel they are picked in.
        refer(was, now) { setField(withRef(field.value, was, now)); },
        refers: (ref) => refersTo(field.value, ref),
        endsIn: (ref) => endsInRef(field.value, ref),
        get takes() { return writable(); },
        // A message written outside goes as one written here: what is not taken stays in the field.
        say(text) {
            setField(field.value === '' ? text : `${text}\n\n${field.value}`);
            submit();
        },
        came,
        focus,
        attach,
        // The files of a drop, for to where the page said where they go; a folder is said to be none.
        drop(dt, to) {
            const { files, folders } = uploads?.dropped?.(dt) ?? { files: [], folders: 0 };
            attach(files, to);
            if (folders > 0) tell('Only files can be dropped, not folders');
        },
        // Whether files may go with a message now: the owner's page, where the session takes them.
        get attachable() { return attachable(); },
        // Whether the user is at a message: a draft, or the keys in the field.
        get writing() { return field.value !== '' || attached.length > 0 || document.activeElement === field; },
        destroy() {
            gone = true;
            for (const entry of outbox) clearTimeout(entry.timer);
            resized.disconnect();
            window.removeEventListener('resize', listUpdate);
            root.remove();
        },
    };
}
