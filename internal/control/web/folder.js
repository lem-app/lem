// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the two places that show a folder of the machine say of it: the terminal's Files panel
// (term.js) and the tree beside the conversation (agent-files.js). A listing is listDoc's (term.js).

// Folders first, then by name as a person reads it: "f2" before "f10".
const NAME_ORDER = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
export function sortedEntries(entries) {
    return [...entries].sort((a, b) => (a.kind === 'dir') !== (b.kind === 'dir') ? (a.kind === 'dir' ? -1 : 1) : NAME_ORDER.compare(a.name, b.name));
}

export const seenEntries = (entries, hidden) => entries.filter((e) => hidden || !e.name.startsWith('.'));

// The folder above path, null at the root.
export function parentOf(path) {
    if (path === '/' || !path.startsWith('/')) return null;
    const at = path.replace(/\/+$/, '').lastIndexOf('/');
    return at <= 0 ? '/' : path.slice(0, at);
}

export function childOf(dir, name) {
    return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

export function homeShort(folder, home) {
    if (folder === home) return '~';
    return home !== '/' && folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
}

// Why no more of a listing is in sight, '' where all of it is. seen, shown: how many of its entries
// are left without the hidden ones, and of those after a filter.
export function folderNote({ entries, more, unnamed }, seen, shown = seen) {
    const notes = [];
    if (entries.length === 0) notes.push('Empty folder');
    else if (seen === 0) notes.push('Only hidden files');
    else if (shown === 0) notes.push('Nothing matches');
    if (more) notes.push(`Showing the first ${entries.length.toLocaleString('en-US')}: use the terminal for the rest`);
    if (unnamed > 0) notes.push(`${unnamed} ${unnamed === 1 ? 'name' : 'names'} cannot be shown`);
    return notes.join('. ');
}

// What an entry that is neither a file nor a folder is: a link is not followed.
export const otherKind = (e) => (e.kind === 'link' ? 'link' : 'not a file');
