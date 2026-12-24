// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * Test fixtures for the workspaces model (runtime/layout): IDs of the forms
 * the wire takes, and seeded generators for the property tests: valid
 * layouts, random edits, and states the schema accepts but the control
 * plane's checks need not (what a hostile or buggy writer could store).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { validate } from '@lem/runtime/lem-wire.js';
import type { WorkspaceCellDoc, WorkspaceStateV2 } from '@/api/types';
import { SCHEMA } from '@/api/wire';
import {
  checkRule,
  encode,
  leaf,
  leaves as leavesOf,
  panesOf,
  split,
  type Item,
  type Layout,
  type PaneDoc,
  type TreeNode,
} from '@/runtime/layout/model';
import { normalise } from '@/runtime/layout/normalise';
import {
  bringPane,
  closeEmpty,
  closePane,
  closePaneIn,
  closeWorkspace,
  createWorkspace,
  evenSizes,
  fillEmpty,
  insertPane,
  keyOf,
  moveBeside,
  movePane,
  moveToEdge,
  moveWorkspace,
  openPane,
  renameWorkspace,
  resizeSplit,
  splitPane,
  swapPanes,
  type Edit,
  type Side,
} from '@/runtime/layout/ops';

const ULID = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ulid = (n: number): string => {
  let s = '';
  let x = n;
  for (let i = 0; i < 25; i++) {
    s = (ULID[x % 32] ?? '0') + s;
    x = Math.floor(x / 32);
  }
  return `0${s}`;
};

/** A machine ID of the minted form. */
export const machine = (n: number): string => `m_${ulid(n)}`;
export const terminal = (n: number): string => `trm_${ulid(n)}`;
export const app = (n: number): string => `app_${ulid(n)}`;
export const shareId = (n: number): string => `shr_${ulid(n)}`;
/** A pane's or workspace's ID (workspace_tab_id). */
export const pid = (n: number): string => `pane_${String(n).padStart(4, '0')}`;
export const wid = (n: number): string => `work_${String(n).padStart(4, '0')}`;

export const tpane = (n: number, m = 1, over: Partial<PaneDoc> = {}): PaneDoc =>
  ({ id: pid(n), machine_id: machine(m), kind: 'terminal', ref: terminal(n), ...over }) as PaneDoc;
export const apane = (n: number, ref = n, m = 1, over: Partial<PaneDoc> = {}): PaneDoc =>
  ({ id: pid(n), machine_id: machine(m), kind: 'app', ref: app(ref), ...over }) as PaneDoc;

/** One workspace per tree, IDs wid(0), wid(1), …; the panes: terminals named by the leaves. */
export function layoutOf(...roots: TreeNode[]): Layout {
  const ids = roots.flatMap((r) => paneIds(r));
  return {
    workspaces: roots.map((root, i): Item => ({ id: wid(i), root })),
    panes: ids.map((id) => tpane(Number(id.slice(5)))),
  };
}

function paneIds(n: TreeNode): string[] {
  return n.kind === 'leaf' ? (n.pane === null ? [] : [n.pane]) : n.children.flatMap(paneIds);
}

/** A leaf of pid(n). */
export const L = (n: number | null, weight?: number): TreeNode => leaf(n === null ? null : pid(n), weight);
export const row = (...c: TreeNode[]): TreeNode => split('row', c);
export const col = (...c: TreeNode[]): TreeNode => split('column', c);

/** Whether the wire's schema takes a version-2 state, as a GET answer. */
export function schemaTakes(state: WorkspaceStateV2): boolean {
  try {
    validate(SCHEMA, 'http', 'workspace.response', { user_id: 'u_1', revision: 1, state });
    return true;
  } catch {
    return false;
  }
}

/** Passes the control plane's checks and the schema. */
export function passes(l: Layout): boolean {
  const st = encode(l);
  return checkRule(st) === 0 && schemaTakes(st);
}

/** The shared vectors of workspace_state version 2. */
export function vectors(): { id: string; rule: number; note?: string; state: WorkspaceStateV2 }[] {
  const raw = JSON.parse(
    readFileSync(resolve(process.cwd(), '../../protocol/vectors/wire/workspace-v2.json'), 'utf8'),
  ) as { cases: { id: string; rule: number; note?: string; json: string }[] };
  return raw.cases.map((c) => ({ id: c.id, rule: c.rule, note: c.note, state: JSON.parse(c.json) }));
}

/** mulberry32: a seeded generator, so a failing case can be run again. */
export function rng(seed: number): {
  int: (n: number) => number;
  pick: <T>(xs: readonly T[]) => T;
  chance: (p: number) => boolean;
} {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return {
    int,
    pick: <T>(xs: readonly T[]): T => xs[int(xs.length)] as T,
    chance: (p: number) => next() < p,
  };
}

type R = ReturnType<typeof rng>;

/** A random pane: a terminal, an own app, or a shared one; resources drawn
 * from a small pool, so the same terminal or share comes up twice. */
export function randomPane(r: R, n: number): PaneDoc {
  const m = machine(1 + r.int(3));
  const shared = r.chance(0.25);
  const s = shared ? { share_id: shareId(1 + r.int(6)) } : {};
  return r.chance(0.5)
    ? { id: pid(n), machine_id: m, kind: 'terminal', ref: terminal(1 + r.int(30)), ...s }
    : { id: pid(n), machine_id: m, kind: 'app', ref: app(1 + r.int(8)), ...s };
}

/** A random tree over `ids` (empty leaves maybe), any shape, any weights. */
function randomTree(r: R, ids: (string | null)[]): TreeNode {
  if (ids.length <= 1 || r.chance(0.15)) {
    if (ids.length <= 1) return leaf(ids[0] ?? null, 1000 + r.int(9001));
  }
  const parts = 2 + r.int(Math.min(4, ids.length - 1));
  const groups: (string | null)[][] = Array.from({ length: parts }, () => []);
  ids.forEach((id, i) => groups[i < parts ? i : r.int(parts)]?.push(id));
  return split(
    r.chance(0.5) ? 'row' : 'column',
    groups.filter((g) => g.length > 0).map((g) => randomTree(r, g)),
    1000 + r.int(9001),
  );
}

/** A random layout, normalised: what an edit or a merge starts from. */
export function randomLayout(r: R, start = 0): Layout {
  const n = r.int(30);
  const panes = Array.from({ length: n }, (_, i) => randomPane(r, start + i));
  const nw = r.int(7);
  const buckets: (string | null)[][] = Array.from({ length: nw }, () => []);
  for (const p of panes) buckets[r.int(nw)]?.push(p.id);
  for (const b of buckets) if (r.chance(0.3)) b.splice(r.int(b.length + 1), 0, null);
  const workspaces = buckets.map((b, i): Item => ({ id: wid(start + i), root: randomTree(r, b) }));
  return normalise({ workspaces, panes }).layout;
}

/**
 * A state the schema takes, built to break the control plane's checks
 * every way: cells on any workspace in any order, parents anywhere, splits
 * with panes, leaves of no pane, panes twice, IDs repeated, weights anywhere
 * in range.
 *
 * deep: trees as deep and as wide as the schema lets
 * a workspace's 15 cell positions make them. Each workspace's cells in a
 * run, mostly in pre-order; a cell's parent most often the latest split
 * (chains), else any earlier split, now and then any earlier cell or none.
 */
export function randomState(r: R, deep = false): WorkspaceStateV2 {
  const nw = r.int(21);
  const workspaces = Array.from({ length: nw }, (_, i) =>
    r.chance(0.1) ? { id: wid(r.int(nw)) } : r.chance(0.2) ? { id: wid(i), name: 'build' } : { id: wid(i) },
  );
  const np = r.int(51);
  const panes = Array.from({ length: np }, (_, i) => {
    const p = randomPane(r, r.chance(0.05) ? r.int(np) : i);
    return r.chance(0.03) ? { ...p, id: wid(r.int(nw)) } : p;
  });
  if (deep) return { v: 2, workspaces, panes, cells: deepCells(r, np) };
  const nc = 1 + r.int(120);
  const cells: WorkspaceCellDoc[] = [];
  let ws = 0;
  for (let k = 0; k < nc; k++) {
    if (r.chance(0.2)) ws = r.chance(0.8) ? Math.min(19, ws + 1) : r.int(20);
    const kind = r.int(10);
    const c: WorkspaceCellDoc = {
      workspace: ws,
      weight: r.chance(0.5) ? 1000 + r.int(9001) : r.pick([1000, 2500, 5000, 10000]),
      ...(r.chance(0.85) ? { parent: r.int(15) } : {}),
      ...(kind < 3 ? { split: r.pick(['row', 'column'] as const) } : {}),
      ...(kind >= 3 && kind < 9 && np > 0 ? { pane: pid(r.int(np + 2)) } : {}),
      ...(kind === 2 && r.chance(0.3) && np > 0 ? { pane: pid(r.int(np)) } : {}),
      ...(r.chance(0.2) ? { away: 1 + r.int(19) } : {}),
    };
    cells.push(c);
  }
  return { v: 2, workspaces, panes, cells };
}

/** randomState's deep cells: per workspace up to 15 (the schema's parent
 * range), splits nested in splits, and leaves piled under one split. */
function deepCells(r: R, np: number): WorkspaceCellDoc[] {
  const nc = 1 + r.int(120);
  const cells: WorkspaceCellDoc[] = [];
  let ws = 0;
  let pos = 0;
  const splits: number[] = [];
  for (let k = 0; k < nc; k++) {
    if (pos === 15 || (pos > 0 && r.chance(0.04))) {
      if (ws === 19) break;
      ws++;
      pos = 0;
      splits.length = 0;
    }
    const split = pos === 0 ? r.chance(0.9) : r.chance(0.4);
    const last = splits[splits.length - 1];
    const parent =
      pos === 0 || r.chance(0.03)
        ? undefined
        : last !== undefined && r.chance(0.9)
          ? r.chance(0.65)
            ? last
            : r.pick(splits)
          : r.int(pos);
    cells.push({
      workspace: ws,
      weight: r.chance(0.5) ? 1000 + r.int(9001) : r.pick([1000, 2500, 5000, 10000]),
      ...(parent !== undefined ? { parent } : {}),
      ...(split ? { split: r.pick(['row', 'column'] as const) } : {}),
      ...(!split && np > 0 && r.chance(0.9) ? { pane: pid(r.int(np + 2)) } : {}),
      ...(!split && r.chance(0.2) ? { away: 1 + r.int(19) } : {}),
    });
    if (split) splits.push(pos);
    pos++;
  }
  return cells;
}

const edited = (l: Layout, e: Edit): Layout => (e.ok ? e.layout : l);

/** A random edit of `l`, as the tiling's controls could make it; ids from `n`. */
export function randomEdit(r: R, l: Layout, n: { next: number }): Layout {
  if (l.workspaces.length === 0) {
    if (r.chance(0.5)) return edited(l, createWorkspace(l, wid(n.next++), null));
    return edited(l, openPane(l, tpane(n.next++), '', wid(n.next++)));
  }
  const ws = r.pick(l.workspaces);
  const panes = l.panes.map((p) => p.id);
  const anyPane = () => r.pick(panes);
  const sides: Side[] = ['left', 'right', 'top', 'bottom'];
  let e: Edit;
  switch (r.int(18)) {
    case 0:
      e = createWorkspace(l, wid(n.next++), ws.id);
      break;
    case 1:
      e = closeWorkspace(l, ws.id);
      break;
    case 2: {
      const kind = r.int(3);
      const id = n.next++;
      const p =
        kind === 0
          ? tpane(id, 1 + r.int(2), { ref: tpane(r.int(40)).ref })
          : kind === 1
            ? apane(id, r.int(5))
            : apane(id, r.int(5), 1, { share_id: shareId(r.int(4)) });
      e = openPane(l, p, ws.id, wid(n.next++));
      break;
    }
    case 3:
      e = panes.length > 0 ? splitPane(l, anyPane(), r.pick(sides)) : { ok: false, why: 'missing' };
      break;
    case 4:
      e = panes.length > 0 ? closePane(l, anyPane()) : closeEmpty(l, ws.id);
      break;
    case 5:
      e =
        panes.length > 1
          ? movePane(
              l,
              anyPane(),
              r.chance(0.5) ? { workspace: ws.id } : { beside: anyPane(), side: r.pick(sides) },
            )
          : { ok: false, why: 'missing' };
      break;
    case 6:
      e = panes.length > 1 ? swapPanes(l, anyPane(), anyPane()) : { ok: false, why: 'missing' };
      break;
    case 7: {
      const root = ws.root;
      if (root.kind === 'split') {
        const k = root.children.length;
        const ws2 = Array.from({ length: k }, () => 1000);
        for (let left = 10000 - 1000 * k; left > 0; left -= 50) {
          const i = r.int(k);
          ws2[i] = (ws2[i] ?? 0) + Math.min(50, left);
        }
        e = resizeSplit(l, ws.id, [], ws2);
      } else e = { ok: false, why: 'missing' };
      break;
    }
    case 8:
      e = renameWorkspace(l, ws.id, r.chance(0.5) ? '' : `w${r.int(100)}`);
      break;
    case 9:
      e = moveWorkspace(l, ws.id, r.int(l.workspaces.length));
      break;
    case 10:
      e = panes.length > 0 ? moveToEdge(l, anyPane(), ws.id, r.pick(sides)) : { ok: false, why: 'missing' };
      break;
    case 11: {
      const keys = leavesOf(ws.root).map(keyOf);
      e =
        panes.length > 0
          ? moveBeside(l, anyPane(), ws.id, r.pick(keys), r.pick(sides))
          : { ok: false, why: 'missing' };
      break;
    }
    case 12:
      e = evenSizes(l, ws.id, r.pick(leavesOf(ws.root).map(keyOf)));
      break;
    case 13:
      e = panes.length > 0 ? fillEmpty(l, anyPane(), ws.id) : { ok: false, why: 'missing' };
      break;
    case 14:
    case 15:
      e = panes.length > 0 ? bringPane(l, anyPane(), ws.id) : { ok: false, why: 'missing' };
      break;
    case 16: {
      const here = panesOf(ws.root);
      e = here.length > 0 ? closePaneIn(l, r.pick(here), ws.id) : { ok: false, why: 'missing' };
      break;
    }
    default: {
      const id = n.next++;
      const p = r.chance(0.5) ? tpane(id, 1 + r.int(2)) : apane(id, r.int(5));
      const keys = leavesOf(ws.root).map(keyOf);
      e = insertPane(
        l,
        p,
        ws.id,
        r.chance(0.5) ? { beside: r.pick(keys), side: r.pick(sides) } : { edge: r.pick(sides) },
      );
    }
  }
  return edited(l, e);
}
