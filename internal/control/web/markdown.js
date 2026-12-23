// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A fixed set of Markdown, as DOM nodes. The text is hostile: a file of any project, or what a
// coding agent wrote after reading one.
// - Nodes are made with createElement and createTextNode from the tags named here; no markup is
//   ever parsed by the browser, so HTML in the text is text.
// - No element that loads anything is made: a picture is its description and address, as text.
// - A link has no href, so the browser cannot follow it. The caller's link() says which
//   addresses may be one, and its open() is told of a press. Any other address is text.
// - Characters that reorder or hide text show as U+FFFD.
// - Time is linear in the text, and MD bounds its size, its depth and the nodes made.
// Not in the set, shown as the text they are: HTML, reference links, footnotes.

// chars, nodes: of one document, past which the rest is left out (cut says so). line: characters
// of one line, then an ellipsis. depth: lists and quotes in each other. inline: emphasis and links
// in each other. brackets: "[" still open at once. address: characters shown of one.
export const MD = Object.freeze({ chars: 1 << 20, nodes: 50000, line: 20000, depth: 8, inline: 8, brackets: 32, address: 200 });

const HIDDEN = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/g;
// Emoji and some scripts need the joiners; in code they only make two names look like one.
const JOINERS = /[\u200c\u200d]/g;
const codeText = (s) => s.replace(JOINERS, '\ufffd');

function cleanLine(l) {
    if (l.endsWith('\r')) l = l.slice(0, -1);
    if (l.length > MD.line) l = `${l.slice(0, MD.line)}\u2026`;
    return l.replace(HIDDEN, '\ufffd');
}

// --- Inline: a string to a list of strings and {t, kids, d}, d how deep it goes. ---

const SPECIAL = /[\\`*_~[\]!<&\n]|\bhttps?:\/\//gi;
const BARE = /https?:\/\/[^\s<>"`\\[\]\u3001-\u303f\uff00-\uff65]+/iy;
const ANGLE = /<(https?:\/\/[^\s<>]*)>/iy;
const ENTITY = /&(amp|lt|gt|quot|nbsp|#39);/y;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: '\u00a0', '#39': "'" };
const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const isSpace = (c) => c === undefined || /\s/.test(c);
const isPunct = (c) => c !== undefined && /[\p{P}\p{S}]/u.test(c);

const at = (re, s, i) => {
    re.lastIndex = i;
    return re.exec(s);
};

function flat(kids) {
    let s = '';
    for (const k of kids) s += typeof k === 'string' ? k : k.t === 'br' ? ' ' : k.s ?? flat(k.kids);
    return s;
}

function wrap(t, kids, more) {
    let d = 1;
    for (const k of kids) if (typeof k !== 'string' && k.d >= d) d = k.d + 1;
    if (d > MD.inline) return { t, kids: [flat(kids)], d: 1, ...more };
    return { t, kids, d, ...more };
}

// A bare address ends before the punctuation of the sentence it is in.
function bareEnd(u) {
    let open = 0;
    for (const c of u) open += c === '(' ? 1 : c === ')' ? -1 : 0;
    let n = u.length;
    for (; n > 0; n--) {
        const c = u[n - 1];
        if (c === ')' && open < 0) open++;
        else if (!'?!.,:;*_~\''.includes(c)) break;
    }
    return u.slice(0, n);
}

// "(address "title")" at i: {to, end}, or null. Every scan stops at the character that would
// start the next one, so many unfinished links cost no more than one.
function target(s, i) {
    const space = () => { while (s[p] === ' ' || s[p] === '\n' || s[p] === '\t') p++; };
    let p = i + 1;
    let to = '';
    space();
    if (s[p] === '<') {
        for (p++; s[p] !== '>'; p++) {
            if (p >= s.length || s[p] === '<' || s[p] === '\n') return null;
            to += s[p];
        }
        p++;
    } else {
        for (let open = 0; p < s.length && !isSpace(s[p]); p++) {
            if (s[p] === '(' && ++open > 1) return null;
            if (s[p] === ')' && --open < 0) break;
            if (s[p] === '\\' && p + 1 < s.length && ASCII_PUNCT.test(s[p + 1])) p++;
            to += s[p];
        }
    }
    const before = p;
    space();
    if (p > before && (s[p] === '"' || s[p] === "'")) {
        p = s.indexOf(s[p], p + 1) + 1;
        if (p === 0) return null;
        space();
    }
    return s[p] === ')' ? { to, end: p + 1 } : null;
}

function inline(s) {
    // What is read so far. A run of * _ or ~~ that may open is {mark, n}; an open bracket is
    // {mark}. Marks nothing closed become text.
    const st = [];
    let buf = '';
    const openers = { '*': [], _: [], '~': [] };
    const brackets = [];
    let runs = null;
    const flush = () => {
        if (buf !== '') st.push(buf);
        buf = '';
    };
    const settle = (items) => items.map((k) => (k.mark === undefined ? k : k.n === undefined ? k.mark : k.mark.repeat(k.n)));
    const takeAbove = (i) => {
        for (const list of Object.values(openers)) while (list.length > 0 && list[list.length - 1] > i) list.pop();
        return settle(st.splice(i + 1));
    };
    // The run of n ch closes what it can; returns how many are left. Never across an open bracket.
    const close = (ch, n, both) => {
        const list = openers[ch];
        const whole = n;
        while (n > 0 && list.length > 0) {
            const i = list[list.length - 1];
            if (brackets.length > 0 && i < brackets[brackets.length - 1]) break;
            const o = st[i];
            if ((both || o.both) && (o.whole + whole) % 3 === 0 && whole % 3 !== 0) break;
            const use = n >= 2 && o.n >= 2 ? 2 : 1;
            const el = wrap(ch === '~' ? 'del' : use === 2 ? 'strong' : 'em', takeAbove(i));
            n -= use;
            o.n -= use;
            if (o.n === 0) {
                list.pop();
                st[i] = el;
            } else {
                st.push(el);
            }
        }
        return n;
    };
    let p = 0;
    while (p < s.length) {
        const m = at(SPECIAL, s, p);
        if (m === null) break;
        buf += s.slice(p, m.index);
        p = m.index;
        const c = s[p];
        if (m[0].length > 1) {
            const to = bareEnd(at(BARE, s, p)?.[0] ?? m[0]);
            flush();
            st.push({ t: 'link', to, bare: true, kids: [to], d: 1 });
            p += to.length;
        } else if (c === '\\') {
            const n = s[p + 1];
            if (n === '\n') {
                flush();
                st.push({ t: 'br', d: 1 });
                p += 2;
            } else if (n !== undefined && ASCII_PUNCT.test(n)) {
                buf += n;
                p += 2;
            } else {
                buf += c;
                p++;
            }
        } else if (c === '\n') {
            if (s[p - 1] === ' ' && s[p - 2] === ' ') {
                flush();
                st.push({ t: 'br', d: 1 });
            } else {
                buf += ' ';
            }
            p++;
        } else if (c === '`') {
            // Where the runs of each length start, found once.
            if (runs === null) {
                runs = new Map();
                for (const r of s.matchAll(/`+/g)) {
                    const n = r[0].length;
                    if (!runs.has(n)) runs.set(n, { starts: [], next: 0 });
                    runs.get(n).starts.push(r.index);
                }
            }
            let n = 1;
            while (s[p + n] === '`') n++;
            const r = runs.get(n);
            while (r !== undefined && r.starts[r.next] < p + n) r.next++;
            const end = r?.starts[r.next];
            if (end === undefined) {
                buf += '`'.repeat(n);
                p += n;
            } else {
                let code = s.slice(p + n, end).replace(/\n/g, ' ');
                if (code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1);
                flush();
                st.push({ t: 'code', s: codeText(code), d: 1 });
                p = end + n;
            }
        } else if (c === '*' || c === '_' || c === '~') {
            let n = 1;
            while (s[p + n] === c) n++;
            const b = s[p - 1];
            const a = s[p + n];
            const left = !isSpace(a) && (!isPunct(a) || isSpace(b) || isPunct(b));
            const right = !isSpace(b) && (!isPunct(b) || isSpace(a) || isPunct(a));
            const opens = left && (c !== '_' || !right || isPunct(b));
            const closes = right && (c !== '_' || !left || isPunct(a));
            p += n;
            flush();
            if (c === '~' && n !== 2) {
                buf = c.repeat(n);
                continue;
            }
            const rest = closes ? close(c, n, opens) : n;
            if (rest > 0 && opens) {
                openers[c].push(st.length);
                st.push({ mark: c, n: rest, whole: n, both: closes });
            } else {
                buf = c.repeat(rest);
            }
        } else if (c === '[' || (c === '!' && s[p + 1] === '[')) {
            flush();
            if (brackets.length === MD.brackets) brackets.shift();
            brackets.push(st.length);
            st.push({ mark: c === '[' ? '[' : '![' });
            p += c === '[' ? 1 : 2;
        } else if (c === ']') {
            const i = brackets.pop();
            const to = i !== undefined && s[p + 1] === '(' ? target(s, p + 1) : null;
            if (to === null) {
                buf += c;
                p++;
                continue;
            }
            flush();
            const image = st[i].mark === '![';
            const kids = takeAbove(i);
            st[i] = image ? { t: 'image', s: pictureText(flat(kids), to.to), d: 1 } : wrap('link', kids, { to: to.to });
            p = to.end;
        } else if (c === '<' && at(ANGLE, s, p) !== null) {
            const to = at(ANGLE, s, p)[1];
            flush();
            st.push({ t: 'link', to, bare: true, kids: [to], d: 1 });
            p += to.length + 2;
        } else if (c === '&' && at(ENTITY, s, p) !== null) {
            const e = at(ENTITY, s, p);
            buf += ENTITIES[e[1]];
            p += e[0].length;
        } else {
            buf += c;
            p++;
        }
    }
    buf += s.slice(p);
    flush();
    return settle(st);
}

const shortAddress = (to) => (to.length > MD.address ? `${to.slice(0, MD.address)}\u2026` : to);
const pictureText = (alt, to) => (alt.trim() === '' ? shortAddress(to) : `${alt} (${shortAddress(to)})`);

// --- Blocks: lines to [{t, at, …}], at the line it starts on. Whether a block starts on a line
// depends on that line and the next alone, which is what lets append() settle what is before. ---

const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const UNDERLINE = /^ {0,3}(={3,}|-{3,})[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^([-+*]|(\d{1,9})([.)]))([ \t]+|$)/;
const TASK = /^\[([ xX])\][ \t]+/;

const blank = (l) => l.trim() === '';

function indentOf(l) {
    let w = 0;
    for (const c of l) {
        if (c === ' ') w++;
        else if (c === '\t') w += 4 - (w % 4);
        else break;
    }
    return w;
}

// l without its first n columns of white space.
function strip(l, n) {
    let w = 0;
    let i = 0;
    for (; w < n && (l[i] === ' ' || l[i] === '\t'); i++) w += l[i] === ' ' ? 1 : 4 - (w % 4);
    return ' '.repeat(Math.max(0, w - n)) + l.slice(i);
}

function fenceOf(l) {
    const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(l);
    if (m === null || (m[2][0] === '`' && m[3].includes('`'))) return null;
    return { indent: m[1].length, ch: m[2][0], n: m[2].length };
}

function fenceEnds(l, f) {
    const t = l.trim();
    return indentOf(l) < 4 && t.length >= f.n && t === f.ch.repeat(t.length);
}

function itemOf(l) {
    const base = indentOf(l);
    if (base > 3 || RULE.test(l)) return null;
    const rest = l.trimStart();
    const m = ITEM.exec(rest);
    if (m === null) return null;
    const gap = indentOf(m[4]);
    const text = rest.slice(m[0].length);
    // Past four columns the rest is code in the item.
    const offset = base + m[1].length + (text === '' || gap > 4 ? 1 : gap);
    return {
        kind: m[3] ?? m[1], start: m[2] === undefined ? null : Number(m[2]), base, offset,
        text: gap > 4 && text !== '' ? ' '.repeat(gap - 1) + text : text,
    };
}

function cellsOf(l) {
    let t = l.trim();
    if (t.startsWith('|')) t = t.slice(1);
    const out = [];
    let from = 0;
    for (let i = 0; i < t.length; i++) {
        if (t[i] === '\\') i++;
        else if (t[i] === '|') {
            out.push(t.slice(from, i));
            from = i + 1;
        }
    }
    if (from < t.length || out.length === 0) out.push(t.slice(from));
    return out.map((c) => c.trim().replaceAll('\\|', '|'));
}

// The sides a table's columns are set to, if one starts at i.
function tableAt(L, i) {
    if (i + 1 >= L.length || !L[i].includes('|') || indentOf(L[i]) > 3) return null;
    if (!L[i + 1].includes('-') || !/^[\s|:-]+$/.test(L[i + 1])) return null;
    const under = cellsOf(L[i + 1]);
    if (!under.every((c) => /^:?-+:?$/.test(c)) || cellsOf(L[i]).length !== under.length) return null;
    return under.map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : ''));
}

// What ends a paragraph or a table without a blank line. A number other than 1 does not:
// "in\n2026. Then".
function interrupts(l) {
    const item = itemOf(l);
    return HEADING.test(l) || RULE.test(l) || QUOTE.test(l) || fenceOf(l) !== null ||
        (item !== null && item.text !== '' && (item.start === null || item.start === 1));
}

function listAt(L, from, first, depth, top) {
    const list = { t: 'list', at: from, start: first.start, loose: false, items: [] };
    let i = from;
    let next = first;
    while (next !== null) {
        const { base, offset, kind } = next;
        // Two columns are enough under "1. " as well: agents write it so.
        const need = base + 2;
        const start = i;
        const lines = [];
        let fence = null;
        // Whether a line that is not indented may still go on the paragraph before it.
        let goesOn = false;
        const take = (l) => {
            const t = l.trimStart();
            const was = fence;
            if (fence === null) fence = fenceOf(t);
            else if (fenceEnds(t, fence)) fence = null;
            goesOn = t !== '' && was === null && fence === null && !HEADING.test(t);
            lines.push(l);
        };
        take(next.text);
        next = null;
        for (i++; i < L.length; i++) {
            const l = L[i];
            if (blank(l)) {
                take('');
                continue;
            }
            if (indentOf(l) >= need) {
                take(strip(l, offset));
                continue;
            }
            const item = itemOf(l);
            if (item !== null && item.kind === kind) {
                next = item;
                if (lines[lines.length - 1] === '' && lines.length > 1) list.loose = true;
                break;
            }
            if (!goesOn || interrupts(l) || tableAt(L, i) !== null) break;
            take(l.trimStart());
        }
        const task = TASK.exec(lines[0]);
        if (task !== null) lines[0] = lines[0].slice(task[0].length);
        const kids = blocks(lines, depth + 1, top + start);
        if (kids.filter((b) => b.t === 'p').length > 1) list.loose = true;
        list.items.push({ done: task === null ? null : task[1] !== ' ', kids });
    }
    return { list, i };
}

// top: the line of the document that L starts on.
function blocks(L, depth = 0, top = 0) {
    const out = [];
    let i = 0;
    while (i < L.length) {
        const l = L[i];
        const from = i;
        if (blank(l)) {
            i++;
            continue;
        }
        if (indentOf(l) > 3) {
            let end = i;
            for (; i < L.length && (blank(L[i]) || indentOf(L[i]) > 3); i++) if (!blank(L[i])) end = i + 1;
            out.push({ t: 'code', at: from, line: top + from, s: codeText(L.slice(from, end).map((c) => strip(c, 4)).join('\n')) });
            continue;
        }
        const fence = fenceOf(l);
        if (fence !== null) {
            const code = [];
            for (i++; i < L.length && !fenceEnds(L[i], fence); i++) code.push(strip(L[i], fence.indent));
            i++;
            out.push({ t: 'code', at: from, line: top + from + 1, s: codeText(code.join('\n')) });
            continue;
        }
        const head = HEADING.exec(l);
        if (head !== null) {
            let text = (head[2] ?? '').trim();
            let n = text.length;
            while (n > 0 && text[n - 1] === '#') n--;
            if (n === 0 || /\s/.test(text[n - 1])) text = text.slice(0, n).trimEnd();
            out.push({ t: 'h', at: from, n: head[1].length, kids: inline(text) });
            i++;
            continue;
        }
        if (RULE.test(l)) {
            out.push({ t: 'hr', at: from });
            i++;
            continue;
        }
        if (QUOTE.test(l) && depth < MD.depth) {
            const lines = [];
            for (; i < L.length && QUOTE.test(L[i]); i++) lines.push(L[i].replace(QUOTE, ''));
            out.push({ t: 'quote', at: from, kids: blocks(lines, depth + 1, top + from) });
            continue;
        }
        const item = depth < MD.depth ? itemOf(l) : null;
        if (item !== null) {
            const r = listAt(L, i, item, depth, top);
            i = r.i;
            out.push(r.list);
            continue;
        }
        const sides = tableAt(L, i);
        if (sides !== null) {
            const row = (r) => cellsOf(r).slice(0, sides.length).map(inline);
            const table = { t: 'table', at: from, sides, head: row(l), rows: [] };
            for (i += 2; i < L.length && L[i].includes('|') && !interrupts(L[i]); i++) table.rows.push(row(L[i]));
            out.push(table);
            continue;
        }
        const text = [l.trimStart()];
        let under = null;
        for (i++; i < L.length && !blank(L[i]); i++) {
            under = UNDERLINE.exec(L[i]);
            if (under !== null || interrupts(L[i]) || tableAt(L, i) !== null) break;
            text.push(L[i].trimStart());
        }
        const kids = inline(text.join('\n').trimEnd());
        if (under !== null) i++;
        out.push(under === null ? { t: 'p', at: from, kids } : { t: 'h', at: from, n: under[1][0] === '=' ? 1 : 2, kids });
    }
    return out;
}

// A code block as it was written: the end of each line shown is the end of a line of raw, cleaned.
function sourceOf(b, raw) {
    return b.s.split('\n').map((shown, i) => {
        const line = (raw[b.line + i] ?? '').replace(/\r$/, '');
        const words = shown.trimStart();
        return shown.slice(0, shown.length - words.length) + line.slice(cleanLine(line).length - words.length);
    }).join('\n');
}

// The blocks of text, for tests.
export const parse = (text) => blocks(text.split('\n').map(cleanLine));

// --- Nodes. ---

const INLINE_TAGS = { em: 'em', strong: 'strong', del: 'del' };

// Its direction is its text's. Only once it is filled: a browser looks through all of it again for
// each node added to one that has this set, which takes seconds for a few thousand.
const directed = (e) => e.setAttribute('dir', 'auto');

class Builder {
    constructor({ doc, link, open, code, paths, nodes }) {
        this.doc = doc;
        this.link = link;
        this.open = open;
        this.code = code;
        this.paths = paths;
        this.raw = [];
        this.left = nodes;
        this.cut = false;
    }

    // Null once the document has all the nodes it may have.
    el(parent, tag, cls) {
        if (this.left <= 0) {
            this.cut = true;
            return null;
        }
        this.left--;
        const e = this.doc.createElement(tag);
        if (cls) e.className = cls;
        parent.appendChild(e);
        return e;
    }

    text(parent, s) {
        if (s === '') return;
        if (this.left <= 0) {
            this.cut = true;
            return;
        }
        this.left--;
        parent.appendChild(this.doc.createTextNode(s));
    }

    // A press on it, or Enter, and nothing else happens.
    pressed(parent, cls, open) {
        const a = this.el(parent, 'a', cls);
        if (a === null) return null;
        a.setAttribute('role', 'link');
        a.setAttribute('tabindex', '0');
        a.addEventListener('click', open);
        a.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' || e.repeat) return;
            // Or the same press would also answer a question open() puts the keys in.
            e.preventDefault();
            open(e);
        });
        return a;
    }

    // Text with the paths in it to press.
    words(parent, s, inLink) {
        let from = 0;
        for (const p of inLink || this.paths === null ? [] : this.paths.find(s)) {
            this.text(parent, s.slice(from, p.start));
            const a = this.pressed(parent, 'lem-md-path', () => this.paths.open(p));
            if (a === null) return;
            this.text(a, s.slice(p.start, p.end));
            from = p.end;
        }
        this.text(parent, s.slice(from));
    }

    inline(parent, kids, inLink = false) {
        let s = '';
        for (const k of kids) {
            if (this.cut) return;
            if (typeof k === 'string') {
                s += k;
                continue;
            }
            this.words(parent, s, inLink);
            s = '';
            if (k.t === 'br') this.el(parent, 'br');
            else if (k.t === 'code' || k.t === 'image') {
                const e = this.el(parent, k.t === 'code' ? 'code' : 'span', k.t === 'code' ? '' : 'lem-md-image');
                if (e !== null && k.t === 'code') this.words(e, k.s, inLink);
                else if (e !== null) this.text(e, k.s);
            } else if (k.t === 'link') this.address(parent, k, inLink);
            else {
                const e = this.el(parent, INLINE_TAGS[k.t]);
                if (e !== null) this.inline(e, k.kids, inLink);
            }
        }
        this.words(parent, s, inLink);
    }

    address(parent, k, inLink) {
        const href = inLink ? null : this.link(k.to);
        if (typeof href !== 'string') {
            this.inline(parent, k.kids, inLink);
            // Where it would have gone; a place in the document itself is no news.
            if (!k.bare && k.to !== '' && !k.to.startsWith('#')) this.text(parent, ` (${shortAddress(k.to)})`);
            return;
        }
        const a = this.pressed(parent, 'lem-md-link', (e) => this.open(href, e));
        if (a === null) return;
        a.setAttribute('title', href);
        if (flat(k.kids).trim() === '') this.text(a, shortAddress(href));
        else this.inline(a, k.kids, true);
    }

    prose(parent, tag, kids) {
        const e = this.el(parent, tag);
        if (e === null) return;
        this.inline(e, kids);
        directed(e);
    }

    block(parent, b) {
        if (b.t === 'p') this.prose(parent, 'p', b.kids);
        else if (b.t === 'h') this.prose(parent, `h${b.n}`, b.kids);
        else if (b.t === 'hr') this.el(parent, 'hr');
        else if (b.t === 'code') {
            const box = this.code === null ? parent : this.el(parent, 'div', 'lem-md-code');
            const pre = box === null ? null : this.el(box, 'pre');
            const code = pre === null ? null : this.el(pre, 'code');
            if (code === null) return;
            this.text(code, b.s);
            const { raw } = this;
            this.code?.(box, () => sourceOf(b, raw));
        } else if (b.t === 'quote') {
            const q = this.el(parent, 'blockquote');
            if (q !== null) this.blocks(q, b.kids);
        } else if (b.t === 'list') this.list(parent, b);
        else this.table(parent, b);
    }

    blocks(parent, list) {
        for (const b of list) {
            if (this.cut) return;
            this.block(parent, b);
        }
    }

    list(parent, b) {
        const ol = this.el(parent, b.start === null ? 'ul' : 'ol');
        if (ol === null) return;
        if (b.start !== null && b.start !== 1) ol.setAttribute('start', String(b.start));
        for (const item of b.items) {
            const li = this.el(ol, 'li', item.done === null ? '' : 'lem-md-task');
            if (li === null) return;
            this.item(li, item, b.loose);
            directed(li);
            if (this.cut) return;
        }
    }

    item(li, item, loose) {
        if (item.done !== null) {
            const box = this.el(li, 'span', 'lem-md-box');
            if (box === null) return;
            box.setAttribute('role', 'img');
            box.setAttribute('aria-label', item.done ? 'Done' : 'Not done');
            this.text(box, item.done ? '\u2611' : '\u2610');
        }
        for (const k of item.kids) {
            if (this.cut) return;
            if (k.t === 'p' && !loose) this.inline(li, k.kids);
            else this.block(li, k);
        }
    }

    table(parent, b) {
        // Scrolls by itself, so a wide one does not widen the page.
        const box = this.el(parent, 'div', 'lem-md-table');
        const table = box === null ? null : this.el(box, 'table');
        if (table === null) return;
        const row = (part, tag, cells) => {
            const tr = this.el(part, 'tr');
            for (let i = 0; tr !== null && i < cells.length && !this.cut; i++) {
                const c = this.el(tr, tag, b.sides[i] === '' ? '' : `lem-md-${b.sides[i]}`);
                if (c === null) return;
                this.inline(c, cells[i]);
                directed(c);
            }
        };
        const head = this.el(table, 'thead');
        if (head !== null) row(head, 'th', b.head);
        if (b.rows.length === 0) return;
        const body = this.el(table, 'tbody');
        for (const r of b.rows) {
            if (body === null || this.cut) return;
            row(body, 'td', r);
        }
    }
}

// A document that may grow. link(address) gives the address to open, or null for one that may not
// be a link; open(href, event) is told of a press or Enter on one, and nothing else happens.
// code(el, source) is given the element round each code block, and source() the code as written.
// paths, where given: find(text) gives the paths in it as { start, end }, in order, and open(path)
// is told of a press on one.
//   el            the element to put in the page, a div.lem-md
//   append(text)  adds text to the end. A block that nothing after it can change is never made
//                 again; only the last one or two are. Each call reads those again, so text that
//                 comes in small pieces is best added once a frame.
//   cut           true once the document was longer than MD allows and its end was left out
export function markdown({ link = () => null, open = () => {}, code = null, paths = null, doc = document, nodes = MD.nodes } = {}) {
    const el = doc.createElement('div');
    el.className = 'lem-md';
    const b = new Builder({ doc, link, open, code, paths, nodes });
    let tail = '';
    let taken = 0;
    // Of el's children, and of the nodes left, those of the settled blocks.
    let settled = 0;
    let left = nodes;
    let cut = false;
    return {
        el,
        get cut() { return cut; },
        append(text) {
            if (cut || text === '') return;
            const room = MD.chars - taken;
            const over = text.length > room;
            if (over) text = text.slice(0, room);
            taken += text.length;
            tail += text;
            const raw = tail.split('\n');
            const list = blocks(raw.map(cleanLine));
            // The last block whose first two lines are both whole: what is before it stays.
            let keep = list.length - 1;
            while (keep > 0 && list[keep].at + 1 >= raw.length - 1) keep--;
            while (el.childNodes.length > settled) el.removeChild(el.lastChild);
            b.left = left;
            b.raw = raw;
            for (let i = 0; i < list.length && !b.cut; i++) {
                if (i === keep) left = b.left;
                b.block(el, list[i]);
            }
            if (keep > 0) {
                settled += keep;
                tail = raw.slice(list[keep].at).join('\n');
            }
            cut = b.cut || over;
        },
    };
}
