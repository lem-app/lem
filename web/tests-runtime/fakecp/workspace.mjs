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

// The CP's rules beyond the schema for the workspace document
// (internal/cp/workspace Check), for a state the schema already accepted.
// rule(state) is 0 when it passes, else the number of the rule that
// refuses it: version 1's rules are 1; version 2's are the CP's, in
// its order, so the fake refuses exactly what the CP refuses. The
// server checks this against protocol/vectors/wire/workspace-v2.json at
// startup (selfCheck).

function v1Rule(st) {
    const ids = new Set(st.tabs.map((t) => t.id));
    if (ids.size !== st.tabs.length) return 1;
    for (const pane of st.panes) if (pane !== '' && !ids.has(pane)) return 1;
    if (st.panes[0] !== '' && st.panes[0] === st.panes[1]) return 1;
    return st.layout !== 'single' || (st.panes[1] === '' && st.focus === 0) ? 0 : 1;
}

// One workspace's cells: rules 3 to 5, and rule 6's leaves into named.
function treeRule(cells, panes, named) {
    const kids = cells.map(() => 0);
    const sums = cells.map(() => 0);
    const path = [];
    let leaves = 0;
    let empty = 0;
    for (const [k, c] of cells.entries()) {
        if (c.split !== undefined && c.pane !== undefined) return 4;
        if (k === 0) {
            if (c.parent !== undefined || c.weight !== 10000) return 3;
        } else {
            const p = c.parent;
            if (p === undefined || p >= k || cells[p].split === undefined) return 3;
            while (path.length > 0 && path.at(-1) !== p) path.pop();
            if (path.length === 0) return 3;
            kids[p] += 1;
            sums[p] += c.weight;
            if (c.split !== undefined && c.split === cells[p].split) return 4;
        }
        path.push(k);
        if (c.split !== undefined) continue;
        leaves += 1;
        if (c.pane === undefined) {
            empty += 1;
            continue;
        }
        if (!panes.has(c.pane)) return 6;
        named.set(c.pane, (named.get(c.pane) ?? 0) + 1);
    }
    for (const [k, c] of cells.entries()) {
        if (c.split === undefined) continue;
        if (kids[k] < 2 || kids[k] > 8 || sums[k] !== 10000) return 4;
    }
    return leaves > 8 || empty > 1 ? 5 : 0;
}

function v2Rule(st) {
    const n = st.workspaces.length;
    const wsIds = new Set(st.workspaces.map((w) => w.id));
    if (wsIds.size !== n) return 1;
    const panes = new Set(st.panes.map((p) => p.id));
    if (panes.size !== st.panes.length) return 1;
    if (st.panes.some((p) => wsIds.has(p.id))) return 1;
    const starts = [];
    for (const [i, c] of st.cells.entries()) {
        if (c.workspace < starts.length - 1 || c.workspace > starts.length) return 2;
        if (c.workspace === starts.length) starts.push(i);
    }
    if (starts.length !== n) return 2;
    const named = new Map();
    for (const [w, s] of starts.entries()) {
        const r = treeRule(st.cells.slice(s, starts[w + 1] ?? st.cells.length), panes, named);
        if (r !== 0) return r;
    }
    for (const p of st.panes) if (named.get(p.id) !== 1) return 6;
    const resources = new Set();
    const shares = new Set();
    for (const p of st.panes) {
        if (p.kind === 'terminal' || p.share_id !== undefined) {
            const k = `${p.kind}\n${p.machine_id}\n${p.ref}`;
            if (resources.has(k)) return 7;
            resources.add(k);
        }
        if (p.share_id !== undefined) {
            if (shares.has(p.share_id)) return 7;
            shares.add(p.share_id);
        }
    }
    return 0;
}

/** 0 when the state passes the CP's rules, else the rule that refuses it. */
export function workspaceRule(st) {
    return st.v === 2 ? v2Rule(st) : v1Rule(st);
}

/** Throws unless workspaceRule agrees with every case of the shared vectors. */
export function selfCheck(vectors) {
    const wrong = vectors.cases
        .map((c) => ({ c, got: workspaceRule(JSON.parse(c.json)) }))
        .filter(({ c, got }) => got !== c.rule)
        .map(({ c, got }) => `${c.id}: rule ${got}, the CP's ${c.rule}`);
    if (vectors.cases.length === 0 || wrong.length > 0) {
        throw new Error(`the fake CP's workspace check disagrees with protocol/vectors/wire/workspace-v2.json:\n  ${wrong.join('\n  ')}`);
    }
}
