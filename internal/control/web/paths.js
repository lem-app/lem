// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A path written into text and read out of it again: for a shell (term.js), in a message of the
// agent's session (agent-box.js), and in one the user writes (agent-panel.js). And a name or a
// line of somebody else's, made safe for the words around it.

// One word as a shell reads it: as it is, or in single quotes, with a quote, a backslash or a !
// outside them behind a backslash: fish reads \' inside single quotes as a quote, so a name with one
// could end them, and csh reads a ! there.
const BARE = '[A-Za-z0-9_@%+=:,./-]+';
const IS_BARE = new RegExp(`^${BARE}$`);
export const LAST_PATH = new RegExp(String.raw`(?:^|\s)(${BARE}|'(?:[^'\\!]|'\\['\\!]')*')$`);

export const quoted = (p) => `'${p.replace(/['\\!]/g, (c) => `'\\${c}'`)}'`;
export const quotePath = (p) => (IS_BARE.test(p) ? p : quoted(p));
export const unquote = (w) => (w.startsWith("'") ? w.slice(1, -1).replace(/'\\(.)'/g, '$1') : w);

// One line of somebody else's text, without what would reorder the words around it.
export function plain(text, max = 300) {
    return text.slice(0, max).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim();
}

// path without its . and .. steps, from folder where it is relative to that.
export function fullPath(path, folder) {
    const full = folder === '' || /^(?:\/|~(?:\/|$))/.test(path) ? path : `${folder}/${path}`;
    if (!full.startsWith('/')) return full;
    const steps = [];
    for (const s of full.split('/')) {
        if (s === '..') steps.pop();
        else if (s !== '' && s !== '.') steps.push(s);
    }
    return `/${steps.join('/')}`;
}

// path as it is named from folder. ./ goes before a relative one that could be read as more than a
// name: an option (-rf), an assignment (PATH=x), =ls, or at the head of a message a command.
export function nameFrom(path, folder) {
    const base = folder === '/' ? '/' : `${folder}/`;
    const inside = Boolean(folder) && path.startsWith(base) && path !== base;
    if (path.startsWith('/') && !inside) return path;
    const rel = inside ? path.slice(base.length) : path;
    return /^[\p{L}\p{N}_.]/u.test(rel) && !rel.includes('=') ? rel : `./${rel}`;
}
