// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A change an agent made, as rows and counts, and what the conversation and its panel both draw
// with. Everything drawn is hostile text (agent-view.js).

export const HIDDEN = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/g;
export const shownText = (s) => s.replace(/\r\n/g, '\n').replace(HIDDEN, '\ufffd');

export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const member = (input, ...names) => {
    for (const n of names) if (isObject(input) && typeof input[n] === 'string' && input[n] !== '') return input[n];
    return '';
};
export const shortPath = (path, cwd) => (cwd !== '' && cwd !== '/' && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path);

export const CHANGES = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
export const pathOf = (input) => member(input, 'file_path', 'notebook_path', 'path');
// A path that was cut off on its way is ''.
export const fileOf = (item) => pathOf(item.input) || (item.cut ? '' : item);

// A change as rows [mark, text], mark '+', '-', ' ' or '@' between its pieces. The patch the tool
// gave, or, until there is one, what it was asked to put in place of what.
export function diffRows({ name, input, patch }) {
    if (patch !== null && patch !== undefined) {
        return patch.flatMap((h, i) => [...(i > 0 ? [['@', '']] : []),
            ...h.lines.map((l) => (l[0] === '+' || l[0] === '-' ? [l[0], l.slice(1)] : [' ', l.slice(1)]))]);
    }
    if (!isObject(input)) return [];
    const lines = (s) => (s === '' ? [] : (s.endsWith('\n') ? s.slice(0, -1) : s).split('\n'));
    if (name === 'Write') return lines(member(input, 'content')).map((l) => ['+', l]);
    const swap = (e) => {
        const a = lines(member(e, 'old_string'));
        const b = lines(member(e, 'new_string', 'new_source'));
        let head = 0;
        while (head < a.length && head < b.length && a[head] === b[head]) head++;
        let tail = 0;
        while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
        return [...a.slice(0, head).map((l) => [' ', l]), ...a.slice(head, a.length - tail).map((l) => ['-', l]),
            ...b.slice(head, b.length - tail).map((l) => ['+', l]), ...a.slice(a.length - tail).map((l) => [' ', l])];
    };
    const edits = Array.isArray(input.edits) ? input.edits.filter(isObject) : [input];
    return edits.flatMap((e, i) => [...(i > 0 ? [['@', '']] : []), ...swap(e)]);
}

// The line of the file each row of diffRows stands on: in the file as the change left it, or as it
// was for a line taken out. null where nothing says.
export function diffLines(item) {
    const { name, patch } = item;
    if (patch === null || patch === undefined) return diffRows(item).map((_, i) => (name === 'Write' ? i + 1 : null));
    return patch.flatMap((h, i) => {
        const at = { old: h.oldStart, new: h.newStart };
        return [...(i > 0 ? [null] : []), ...h.lines.map((l) => {
            // "\ No newline at end of file" is no line of it.
            if (l[0] === '\\') return null;
            const line = l[0] === '-' ? at.old : at.new;
            if (l[0] !== '+') at.old++;
            if (l[0] !== '-') at.new++;
            return (l[0] === '-' ? h.oldStart : h.newStart) > 0 ? line : null;
        })];
    });
}

export function diffCounts(rows) {
    let added = 0;
    let removed = 0;
    for (const [m] of rows) {
        if (m === '+') added++;
        else if (m === '-') removed++;
    }
    return { added, removed };
}

// How much a call changed: what is known of it, where a part was cut off on its way.
export function changeCounts(item) {
    return item.patch === null && (item.cut || item.resultCut) ? { added: 0, removed: 0 } : diffCounts(diffRows(item));
}

export const CUT = 'Shortened here. The terminal has all of it.';

export function make(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}
export function button(cls, text, press) {
    const b = make('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', press);
    return b;
}

// Makes els the children of parent, in order. One that is in its place is not touched: it would lose
// the keys.
export function arrange(parent, els) {
    // First what goes: before it, all that stays would be moved.
    const stays = new Set(els);
    for (const el of [...parent.childNodes]) if (!stays.has(el)) el.remove();
    let at = parent.firstChild;
    for (const el of els) {
        if (el === at) at = at.nextSibling;
        else parent.insertBefore(el, at);
    }
}

export function countsInto(el, { added, removed }) {
    if (added > 0) el.append(make('span', 'lem-agent-added', `+${added}`));
    if (removed > 0) el.append(make('span', 'lem-agent-removed', `−${removed}`));
}

// How many lines, and that there are more where a part was cut off on its way.
export function linesInto(el, { cut, added, removed }) {
    if (cut && added + removed > 0) el.append(make('span', 'lem-agent-panel-least', 'at least'));
    countsInto(el, { added, removed });
}
