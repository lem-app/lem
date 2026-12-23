// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Draws a file of the machine into an element: text, Markdown, a table, an SVG picture, JSON. The
// file is hostile, its name too. The caller has the bytes already; nothing here asks the machine
// for any, and a link in the file only tells the caller.

// viewMax the engine's: past it a file is not shown. A file is shown maxLines at a time, each
// line at most lineMax characters, so no file can hold the pane up. Over touchMax a download is
// not made on a phone or tablet, which would hold it all in memory. What has come of a read is
// put into a Blob every fold bytes, which the browser may keep out of the page's memory.
export const READ = Object.freeze({
    viewMax: 5 * 1024 * 1024, maxLines: 20000, lineMax: 10000, touchMax: 200 * 1024 * 1024, fold: 8 * 1024 * 1024,
});

export function sizeText(n) {
    if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    if (n >= 1024 * 1024) return `${Math.round(n / (1024 * 1024))} MB`;
    return `${Math.max(1, Math.round(n / 1024))} KB`;
}

export function byteSize(n) {
    return n < 1024 ? `${n} bytes` : sizeText(n);
}

// Pictures not drawn. HTML and SVG are text, and SVG is also drawn, as a picture alone.
const PICTURE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif|heic|heif|tiff?)$/i;

// What the viewer shows of a file: its lines around line, or a line that says what it is.
// bytes is null when the engine sent none, the file being over READ.viewMax.
export function viewOf(path, size, bytes, line = 0) {
    if (PICTURE_EXT.test(path)) return { kind: 'picture', text: `${byteSize(size)}, picture` };
    if (bytes === null) return { kind: 'large', text: `${byteSize(size)}, too large to show` };
    let text = null;
    if (!bytes.includes(0)) {
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (e) {
        }
    }
    if (text === null) return { kind: 'binary', text: `${byteSize(size)}, binary` };
    return { kind: 'text', ...shownLines(text, line) };
}

// Files with a second view: Markdown drawn as a document, SVG as a picture, CSV and TSV as a
// table, JSON indented.
const MARKDOWN_EXT = /\.(?:md|markdown)$/i;
const SVG_EXT = /\.svg$/i;
const TABLE_EXT = /\.[ct]sv$/i;
const JSON_EXT = /\.json$/i;
// Whether a file is one to be seen drawn, and not first of all as its text.
export const drawnByName = (path) => MARKDOWN_EXT.test(path) || SVG_EXT.test(path) || TABLE_EXT.test(path);

// How much of a file its table holds, so that none can hold the pane up; the source has the rest.
// cells is over all rows, cellMax the characters of one.
export const TABLE = Object.freeze({ rows: 2000, cols: 100, cells: 20000, cellMax: 500 });

// The start of a CSV or TSV file (tabs) as { rows, more, wide }: each row its cells as text, more
// when rows are left out, wide when columns are. A quoted cell may hold the separator, new lines
// and a doubled quote. null for an empty file and one with a quote never closed, which is no table.
export function parseTable(text, tabs = false) {
    const sep = (tabs ? '\t' : commaOf(text)).charCodeAt(0);
    const rows = [];
    let wide = false;
    let count = 0;
    let at = 0;
    let cell = '';
    const add = (from, to) => { cell += text.slice(from, Math.min(to, from + TABLE.cellMax + 1 - cell.length)); };
    while (at < text.length && rows.length < TABLE.rows && count < TABLE.cells) {
        const row = [];
        for (let more = true; more; at++) {
            cell = '';
            if (text[at] === '"') {
                for (let from = at + 1; ;) {
                    const end = text.indexOf('"', from);
                    if (end === -1) return null;
                    const doubled = text[end + 1] === '"';
                    add(from, doubled ? end + 1 : end);
                    at = end + 1;
                    if (!doubled) break;
                    from = end + 2;
                }
            }
            const from = at;
            let c = -1;
            while (at < text.length && (c = text.charCodeAt(at)) !== sep && c !== 10) at++;
            more = at < text.length && c === sep;
            add(from, !more && at > from && text[at - 1] === '\r' ? at - 1 : at);
            if (row.length === TABLE.cols) {
                wide = true;
                continue;
            }
            if (cell.length > TABLE.cellMax) cell = `${cell.slice(0, TABLE.cellMax)}\u2026`;
            row.push(cell.replaceAll('\r\n', '\n').replace(HIDDEN, '\ufffd'));
        }
        rows.push(row);
        count += row.length;
    }
    return rows.length === 0 ? null : { rows, more: at < text.length, wide };
}

// What parts a CSV file's cells: a semicolon where its first line has one and no comma, as
// spreadsheets write it where the comma is in the numbers.
function commaOf(text) {
    const nl = text.indexOf('\n');
    const first = (nl === -1 ? text : text.slice(0, nl)).replace(/"[^"]*"/g, '');
    return !first.includes(',') && first.includes(';') ? ';' : ',';
}

// JSON with a line for each value, or null where it is not JSON or would be over READ.viewMax.
// Only white space outside strings changes: numbers, escapes, repeated keys and their order stay
// as the file has them.
export function prettyJson(text) {
    try {
        JSON.parse(text);
        return indentJson(text);
    } catch (e) {
        // Not JSON, or nested or long past what the browser reads.
        return null;
    }
}

function indentJson(text) {
    const out = [];
    let size = 0;
    let depth = 0;
    const put = (s) => {
        out.push(s);
        size += s.length;
    };
    const line = () => put(`\n${'  '.repeat(Math.min(depth, 50))}`);
    const TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s"{}[\],:]+/g;
    let before = '';
    for (let m; (m = TOKEN.exec(text)) !== null;) {
        const t = m[0];
        const opened = before === '{' || before === '[';
        if (t === '}' || t === ']') {
            depth--;
            if (!opened) line();
        } else if (opened) line();
        put(t === ':' ? ': ' : t);
        if (t === '{' || t === '[') depth++;
        else if (t === ',') line();
        if (size > READ.viewMax) return null;
        before = t;
    }
    return out.join('');
}

// A file's lines as they are stored: a control character, or one that reorders or hides text,
// shows as U+FFFD, so nothing in the file can make it read as other code than it is.
const HIDDEN = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;
// At most max of them, from first (counted from 1): the start of the file, or around line when
// it is further. total is how many the file has.
export function shownLines(text, line = 0, max = READ.maxLines) {
    let total = 0;
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) total++;
    if (text === '' || !text.endsWith('\n')) total++;
    let first = line > max ? line - Math.floor(max / 2) : 1;
    first = Math.max(1, Math.min(first, total - max + 1));
    let at = 0;
    for (let n = 1; n < first; n++) at = text.indexOf('\n', at) + 1;
    const lines = [];
    while (lines.length < max && lines.length < total - first + 1) {
        const nl = text.indexOf('\n', at);
        let l = text.slice(at, nl === -1 ? text.length : nl);
        if (l.endsWith('\r')) l = l.slice(0, -1);
        if (l.length > READ.lineMax) l = `${l.slice(0, READ.lineMax)}\u2026`;
        lines.push(l.replace(HIDDEN, '\ufffd'));
        at = nl + 1;
    }
    return { lines, first, total };
}

// The name a downloaded file is saved under: the last step of its path.
export function downloadName(path) {
    const name = path.slice(path.lastIndexOf('/') + 1).replace(HIDDEN, '');
    return name === '' ? 'file' : name;
}

// What drawing the file takes, asked for with the first document, not with every terminal. Without
// it, the source.
export async function viewParts({ path, bytes }) {
    const svg = SVG_EXT.test(path) && bytes !== null ? await import('./svg.js').catch(() => null) : null;
    const md = MARKDOWN_EXT.test(path) && bytes !== null ? await import('./markdown.js').catch(() => null) : null;
    return { svg, md };
}

// Draws in el, in place of what is there. link(uri) says which address in a document may be a link,
// and open(href, event) is told of a press on one (markdown.js).
export function createFileView(el, { link, open }) {
    const plain = (text) => {
        const p = document.createElement('p');
        p.className = 'lem-viewer-plain';
        p.textContent = text;
        el.replaceChildren(p);
    };
    const count = (n) => n.toLocaleString('en-US');
    // What of the file is shown, where that is not all: under it, or first.
    const sayPart = (text, first = false) => {
        const part = document.createElement('p');
        part.className = 'lem-viewer-plain lem-viewer-part';
        part.textContent = text;
        if (first) el.prepend(part);
        else el.append(part);
    };
    // The lines drawn, by their numbers: at(y) the one at that height of the window, over(mark, from,
    // to) lays mark over them.
    const showLines = ({ lines, first, total }, line) => {
        const code = document.createElement('div');
        code.className = 'lem-viewer-code';
        const nums = document.createElement('pre');
        nums.className = 'lem-viewer-nums';
        nums.setAttribute('aria-hidden', 'true');
        nums.textContent = lines.map((_, i) => first + i).join('\n');
        const text = document.createElement('pre');
        text.className = 'lem-viewer-text';
        text.textContent = lines.join('\n');
        code.append(nums, text);
        el.replaceChildren(code);
        if (lines.length < total) sayPart(`Showing lines ${count(first)} to ${count(first + lines.length - 1)} of ${count(total)}`);
        const last = first + lines.length - 1;
        // By all of them: what one is short of its height is a line, some thousands on.
        const box = () => {
            const { top, height } = nums.getBoundingClientRect();
            const { paddingTop, paddingBottom } = getComputedStyle(nums);
            const above = parseFloat(paddingTop);
            return { top: top + above, row: (height - above - parseFloat(paddingBottom)) / lines.length };
        };
        const over = (mark, from, to = from) => {
            const { row } = box();
            mark.style.top = `${(from - first) * row}px`;
            mark.style.height = `${(to - from + 1) * row}px`;
        };
        if (line >= first && line <= last) {
            const mark = document.createElement('div');
            mark.className = 'lem-viewer-mark';
            over(mark, line);
            code.append(mark);
            el.scrollTop = Math.max(0, (line - first) * box().row - el.clientHeight / 3);
        }
        const at = (y) => {
            const { top, row } = box();
            return Math.max(first, Math.min(last, first + Math.floor((y - top) / row)));
        };
        return { el: code, first, last, text: (n) => lines[n - first], at, over };
    };
    const showMarkdown = (markdown, text) => {
        const md = markdown({ link, open });
        md.append(text);
        el.replaceChildren(md.el);
        if (md.cut) sayPart('Showing the start of the file');
    };
    // Only ever an <img>, in which the browser runs no script, follows no link and fetches nothing
    // the file names; as markup it would be part of this page. Opened as a page by the address of
    // its bytes, it would run as one of this origin: the address ends before the picture is on the
    // page, so there is never one to open.
    const showSvg = (text, name) => {
        plain('Opening\u2026');
        const waiting = el.firstChild;
        const img = document.createElement('img');
        img.className = 'lem-viewer-picture';
        img.alt = name;
        // The encoding it was read in, whatever the file says its own is.
        const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml;charset=utf-8' }));
        const done = (show) => {
            URL.revokeObjectURL(url);
            if (waiting.isConnected) show();
        };
        img.addEventListener('load', () => done(() => el.replaceChildren(img)));
        img.addEventListener('error', () => done(() => plain('This picture cannot be drawn')));
        img.src = url;
    };
    // The first row stays in view as the column names.
    const showTable = ({ rows, more, wide }) => {
        const table = document.createElement('table');
        table.className = 'lem-viewer-table';
        const head = table.createTHead();
        const body = table.createTBody();
        for (const [i, cells] of rows.entries()) {
            const tr = (i === 0 ? head : body).insertRow();
            for (const text of cells) {
                const cell = document.createElement(i === 0 ? 'th' : 'td');
                cell.textContent = text;
                tr.append(cell);
            }
        }
        el.replaceChildren(table);
        const parts = [];
        if (more) parts.push(`${count(rows.length)} rows`);
        if (wide) parts.push(`${count(TABLE.cols)} columns`);
        if (parts.length > 0) sayPart(`Showing the first ${parts.join(' and ')}`);
    };
    // What draws file ({path, size, bytes}, bytes null when the engine sent none), with parts from
    // viewParts: source, at line, which gives what showLines does for a text, and rendered, null for a file with one view. first is the one to
    // open.
    const views = ({ path, size, bytes }, line, { svg, md }) => {
        const shown = viewOf(path, size, bytes, line);
        if (shown.kind !== 'text') return { kind: shown.kind, source: () => plain(shown.text), rendered: null, first: 'source' };
        const text = new TextDecoder().decode(bytes);
        const pretty = JSON_EXT.test(path) ? prettyJson(text) : null;
        const table = TABLE_EXT.test(path) ? parseTable(text, /\.tsv$/i.test(path)) : null;
        // The copy svg.js made of the file, never the file: what is drawn is what was judged.
        const picture = svg?.judge(text).text ?? null;
        let rendered = null;
        if (md !== null) rendered = () => showMarkdown(md.markdown, text);
        else if (picture !== null) rendered = () => showSvg(picture, downloadName(path));
        else if (table !== null) rendered = () => showTable(table);
        else if (pretty !== null) rendered = () => { showLines(shownLines(pretty), 0); };
        const source = () => {
            const drawn = showLines(shown, line);
            if (svg !== null && picture === null && !(line > 0)) sayPart('Not drawn: only simple SVG pictures are', true);
            return drawn;
        };
        // JSON opens as it is stored, and a line that was asked for is a line of the source.
        return { kind: shown.kind, source, rendered, first: rendered === null || pretty !== null || line > 0 ? 'source' : 'rendered' };
    };
    return { plain, views };
}
