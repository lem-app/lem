# ADR-0015: Workspace blocks

- **Status:** **Proposed** 2026-12-07, revision 3. Nothing is built. The build is gated on step 0's
  measurements (§12, §13). Revisions 2 and 3 answer the review `adr-0015-workspace-blocks-review.md`
  and its verification of revision 2; Appendix A has the disposition of every finding.
- **Date:** 2026-12-07 · **Deciders:** project owner
- **Number:** ADR-0009 is the post-quantum draft (PR #169), ADR-0014 resources in their own tab;
  0015 is the next free number.
- **Scope:** the Workspace becomes a free-tiling layout of **blocks**: terminals and apps from any
  of the user's machines, and resources other users share with them, side by side in one browser
  tab, rearranged by dragging, resized by dividers, zoomed, and driven from the keyboard. One user's
  own layout, synced across their devices. A layout shared with another person is out of scope
  (§8.5).
- **Depends on:** ADR-0002 §9-§10 (connect, lease), N-30 (reconnect cap); ADR-0003 §4 (topology,
  sandbox, one origin per resource), §5 (messages, what `D` displays), §7 (residuals, program
  copy), §9.4 (sign-out), implementation notes §G (full screen, the frame-only chord); ADR-0006 §3.6
  (relay quotas); ADR-0010 §2 items 5-6 (presence, consent), §7.3 (several people on one terminal);
  ADR-0013 §7.1 (guest labels), §8 (limits); ADR-0014 (own tabs);
  `docs/design/dashboard-workspace.md` §4 (the Workspace as built).

Evidence marks: **[V path:line]** read in this tree at `0f050b4`; **[to measure]** a browser or
system behaviour this repository has not measured, each a step-0 measurement in §12 (M-n) with a
stop rule. Q1 to Q9 in headings are the design brief's questions; §16's O-n are for the owner.
"Dashboard tab" is the browser tab showing `D`; "page" is always the Workspace's (§3.1).

## 1. Context

**What exists.**

- **Tabs and two panes.** The Workspace holds at most 50 tabs [V
  `web/dashboard/src/runtime/workspace-doc.ts:28`], each one resource with its own frame and
  connection; layouts are `single`, `split` and `stack`, so at most two frames show [V
  `web/dashboard/src/components/workspace/Panes.tsx:76-103`]. A narrow screen shows the focused
  pane only [V `web/dashboard/src/runtime/workspace.ts:153-156`, `:605-610`].
- **Frames are never moved.** One grid holds every frame slot in creation order, which never
  changes; a layout only changes each slot's grid classes, and a slot not shown gets `hidden` [V
  `web/dashboard/src/components/WorkspaceView.tsx:315-318`, `:324-326`, `:384-385`;
  `Panes.tsx:16-21`]. A frame is mounted once [V `Panes.tsx:525-530`] and removed only on close,
  after `about:blank` [V `web/dashboard/src/runtime/frame-host.ts:119-124`].
- **Lazy connections.** A tab from the stored document comes idle and connects only when shown
  while the Workspace is shown [V `workspace.ts:707-740`]; once framed, it stays live while hidden.
  A hidden terminal sends no resize: `term.js` ignores a zero-sized box [V
  `internal/control/web/term.js:1132`].
- **Isolation** (ADR-0003 §4, §5): one frame per resource on its own origin, holding its own
  RTCPeerConnection, certificate and permit; no frame has `allow-top-navigation` [V
  `frame-host.ts:31-34`]; app frames have `allow="…; fullscreen"` [V `frame-host.ts:35-38`]. `D`'s
  listener takes a message only from that frame's window and origin, in the schema, frame→`D`
  types only [V `frame-host.ts:41-51`, `:90`]; a frame acts only on its parent at `D`'s origin, and
  only when that parent is the top window [V `internal/control/web/lem-frame.js:116`, `:146`]. App
  script shares the connection frame's realm and can post any frame→`D` type [V
  `internal/control/web/app-frame.js:22-31`]. `D` shows no frame-supplied title, icon or location
  (ADR-0003 §5). `D` sends `Cross-Origin-Opener-Policy: same-origin` [V
  `internal/cp/serve/serve.go:374`].
- **A forwarded chord was already decided:** from the terminal frame only, "Lem code, not app
  script", with `[secure]` tests that app frames cannot send it [V
  `docs/adr/0003-implementation-notes.md:833-837`].
- **Focus as `D` sees it.** `D` follows focus through `focusin`, `focusout` and its window's `focus`
  and `blur` [V `web/dashboard/src/lib/viewport.ts:190-207`]; a move from one frame to another fires
  none of them. Today's "focused" pane border is the synced pane index, not keyboard focus [V
  `WorkspaceView.tsx:308`, `:388-395`].
- **The document** is one per user, `GET`/`PUT /v1/workspace` with a revision; `v` is the constant
  1, two panes and a focus [V `internal/protocol/wire/schema.json:43-52`]; the CP checks the two
  panes [V `internal/cp/workspace/workspace.go:194-216`] and reads at most 16 KiB [V
  `workspace.go:46`]. A forged ID in it gains nothing: a connection is authorised when asked for [V
  `workspace.go:22-27`]. **Every wire message is at most 4 levels deep**, in the Go decoder and the
  browser's [V `schema.json:4`; `internal/protocol/wire/codec.go:21-24`;
  `internal/control/web/lem-wire.js:58`, `:122`, `:434-436`]; the dashboard decodes every answer
  with it [V `web/dashboard/src/api/client.ts:348-349`]. Conflicts merge tabs and take the
  arrangement whole from the side that changed it [V `workspace-doc.ts:81-102`]. A write refused as
  it stands is not sent again until the workspace changes [V
  `web/dashboard/src/runtime/workspace-sync.ts:381-386`]. No push.
- **Shared resources are not synced.** A guest tab is never written to the document [V
  `workspace.ts:316-328`, `:756`, `:797-799`].
- **Limits that bound live blocks:** reconnects 3 per resource per 5 minutes, in `D`, clicks
  included [V `web/dashboard/src/runtime/reconnect.ts:21-22`]; CP permits 30 per user per minute and
  12 per user and resource per 5 minutes [V `internal/cp/live/hub.go:115-117`]; TURN credentials 90
  per user per 10 minutes, refused as `rate_limited` [V `internal/cp/turn/turn.go:62`;
  `internal/cp/live/api.go:176-178`]; a guest 2 connections per person per resource, counted until
  closed [V `internal/cp/live/shares.go:60-63`, `:766-786`]; 8 attachments per terminal [V
  `internal/engine/resources/manager.go:81`]; coturn `user-quota` 16 [V
  `deploy/coturn/turnserver.conf:56`], 3 to 4 relay-only connections or about 8 `auto` ones per user
  (ADR-0006 §3.6 [V `docs/adr/0006-deployment-hosted-and-self-hosted.md:204`]). A **first** connect
  refused `rate_limited` fails with **Try again**; only a recovery waits [V
  `web/dashboard/src/runtime/connection.ts:601-616`, `:1097`].
- **Relay credentials are per user and reach the frame:** the TURN username carries one handle per
  user, so `user-quota` counts all of a user's allocations, "every credential the user's apps could
  harvest" [V `turn.go:26-42`, `:135`, `:179-183`].
- **Presence** is read once per machine or share, not per tab [V
  `web/dashboard/src/lib/presence-store.ts:16-28`].
- **The terminal renderer** is xterm.js 5.5.0's DOM renderer; no GPU addon is vendored [V
  `internal/control/web/vendor/`].

**What the owner wants.** Blocks with free tiling that are cross-machine in the browser: several
machines, terminals, apps and more in one place, with Ghostty's splits, Rex's
server/session/window/block model and per-block program status, Wave's mixed blocks, cmux and
iTerm2 as reference points. Lem's edge over them: nothing installed on the client, sharing with
roles, apps beside terminals, many machines in one layout. Designed for a public product.

## 2. Decision (summary)

1. **Model (Q1).** A Workspace has up to 20 **pages**; a page is a split tree of up to 8
   **blocks**; a block shows one terminal or app (any machine, own or shared), or is the page's one
   **empty** chooser. A terminal is in at most one block; the user's own apps may be duplicated,
   shared apps not (§3).
2. **Document (Q2).** Version 2 encodes each tree as a flat, ordered list of cells with parent
   references, so it stays within the wire's 4-level cap. Every edit and merge ends in one
   normalisation whose output always passes the CP's checks; migration from version 1 is a pure
   function (§4).
3. **Rendering (Q3).** Frames stay flat siblings in creation order, placed from the tree, never
   moved. Headers, dividers and drop zones are `D`'s. A cover takes the pointer during drags, and
   after **any** change to any shown rectangle, whatever its cause, frames take no pointer until it
   is up and 300 ms have passed (§5).
4. **Focus (Q3).** The "keys go here" ring follows the real focus. No change made by sync, the
   inventory, a share ending or a suspension ever moves the keys into a different block; if the
   block with the keys stops being shown, the keys go to `D`'s page strip (§6).
5. **Keyboard.** A chord, withheld from programs in **terminal frames only**, hands the keys to
   `D`'s block mode. `D` takes `focus_out` from terminal frames only, never from app frames. A key
   with no binding in block mode returns the keys to the block they came from and is dropped. Apps
   are left with a click on any header, or the browser's own Tab where the app does not trap it
   (§6).
6. **Connections (Q4).** One connection per live block. Soft and hard caps (16/20 wide, 6/8
   narrow), a block shown in the last 10 minutes kept. Blocks on the current page are never
   suspended for idleness, even with the dashboard tab in the background; terminals and shared apps
   away on other pages 30 minutes are. Starts are paced under the CP's limits with a waiting card,
   never a refusal (§7).
7. **Sharing (Q5).** Shared blocks are synced; every header says whose and the role; shared app
   frames lose `fullscreen` and `allow-modals`; **blocks are islands** (§8). A hostile shared app
   harvesting the guest's relay credentials exists today; its fix (a second relay handle per guest
   for everything shared with them) is put to the owner on its own track (§8.4).
8. **Own tabs (Q6)**, **status (Q7)**, **security (Q8)**, **build (Q9)**: §9-§13. Nothing in ADR-0003
   is loosened; the wire's depth cap is unchanged; the engine is unchanged in every step.

## 3. Model and vocabulary (Q1)

### 3.1 Words

| Word | Means | In code |
|---|---|---|
| **Workspace** | The user's one layout, the same on every device | `Workspace` (unchanged) |
| **Page** | One entry of the Workspace's strip: a layout of up to 8 blocks | `Page` |
| **Block** | One rectangle of a page: a view of one resource, or the page's empty chooser | `Block` (today's `Tab`) |
| **Layout** | A page's split tree | `layout` |
| **Keys** | Keyboard focus: the block (or `D` element) that receives typing | — |
| **Selected block** | The block block mode points at, and where an open fills an empty block | `selected` |
| **Zoom** | One block fills its page; the others stay as they were, hidden | `zoom` |
| **Block mode** | `D` has the keys; arrows move the selection between blocks | `blockMode` |
| **Shown** | A block on the current page, not zoomed away, in a dashboard tab whose document is visible | — |
| **Hidden** | Not shown, for any reason, the dashboard tab in the background included | — |
| **Away** | On another page of this device, or on the current page but drawn only as an entry (zoomed away, narrow, the fit rule); the dashboard tab's state does not matter | — |
| **Live / suspended** | Holding a frame and connection / holding neither | — |

**Why "page", not "tab":** browser tabs and "Open in its own tab" (ADR-0014) already use "tab";
today's `Tab` is one resource, which becomes a block, and reusing the word for a container would make
every old test, test ID and sentence ambiguous (O-1).

### 3.2 What a block is

- A **resource block** is one resource: a terminal or an app on a machine the user owns or through
  an active share (ADR-0010, ADR-0013). Its frame is on the resource's origin, as a tab's is today;
  for a share, on the guest's own label (ADR-0013 §7.1).
- An **empty block** is `D`'s chooser: "Open a terminal or app here", the resources list, **New
  terminal**. No frame. At most one per page: Split is disabled while the page has one.

### 3.3 One resource, several blocks

| | Terminal | The user's own app | A shared app |
|---|---|---|---|
| Blocks per Workspace | **One.** Opening it again shows its block | **Several**, by **Duplicate** (today's `+` on an app) | **One** in the first build |
| Why | A second costs an attachment (8 per terminal, a guest's 2) and `window-size latest` resizes the shared window to whichever block typed last (ADR-0010 §7.3) | Like duplicating a browser tab: a second connection frame on the same origin (ADR-0003 §4, "Several tabs") | A duplicate spends both of the guest's 2 connections, and a synced duplicate on another device gets `limit_reached` |
| Enforced by | The dashboard's normalisation and the CP's check (§4.3) | — | The same |

A frame renders in one place only: one block is one frame. A pane's `+` on a terminal keeps making a
**new** terminal beside it, as today.

### 3.4 Block kinds

| Kind | First build | Why |
|---|---|---|
| Terminal, app | **Yes** | What exists |
| Empty | **Yes** | Needed to split before choosing |
| Machine status | LATER | Everything it would show is on the machine's page until there is data a page lacks (load, disk), which needs engine work |
| Files | LATER | Needs an engine file API and its own security design |
| Note | LATER | Needs storage and, if shared, collaborative editing |

**Rule for every later kind:** content that comes from a machine or another user is a frame on its
own origin; `D` renders only what the CP says, as text.

## 4. Layout and document (Q2)

### 4.1 The tree

- A page's tree is a **leaf** (a block, or the empty block) or a **split**: a direction (`row`,
  children left to right; `column`, top to bottom), 2 to 8 children, one integer weight per child,
  each at least 1000, summing to 10000.
- **Normal form:** no split has one child; no split has a child split in its own direction (it is
  flattened into the parent). With at most 8 leaves and alternating directions, depth needs no cap of
  its own.
- **No tabbed stacks inside a block** (pages are the tabs) and **no floating blocks** (overlapping
  cross-origin frames need z-order and pointer rules a tree avoids; a floating block could cover
  another's header). LATER at most, with its own review.

### 4.2 The wire encoding: flat cells

`workspace_state` becomes `one_of` version 1 (unchanged) and version 2. Version 2 is closed (an
unknown member is refused) and **four levels deep at most**, like every message:
`put.request{1} → state{2} → cells[3] → cell{4}`, every member of a cell a scalar.

```
workspace_state v2 = {
  "v":      2,
  "pages":  [ {"id": tab_id, "name"?: text 1..32 bytes} ],                    1..20 items
  "blocks": [ {"id": tab_id, "machine_id": machine_id, "kind": "terminal", "ref": terminal_id, "share_id"?: share_id}
            | {"id": tab_id, "machine_id": machine_id, "kind": "app",      "ref": app_id,      "share_id"?: share_id} ],
                                                                              0..50 items
  "cells":  [ {"page": int 0..19, "parent"?: int 0..14, "weight": int 1000..10000,
               "split"?: "row" | "column", "block"?: tab_id} ]               1..120 items
}
```

- A cell with `split` is a split; with `block`, a leaf showing that block; with neither, the empty
  block. `parent` is the position, **within the same page's cells**, of the cell's parent.
- `tab_id` is today's `workspace_tab_id` pattern. `machine_id` is `^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$`,
  the only form the CP mints [V `internal/cp/enroll/enroll.go:417`; `internal/cp/token/token.go:70`],
  tighter than version 1's `str16` (1-255 characters [V `schema.json:10`]). The fake CP's machine
  IDs `m_alpha`, `m_beta`, `m_gamma` [V `web/tests-runtime/fakecp/server.mjs:192-196`] fail it, so
  step 1 changes them to the minted form (migration would otherwise drop every fixture tab).
- Wire lengths are UTF-8 bytes [V `internal/protocol/wire/catalogue.go:39`]: a page name is at most
  32 bytes, about 10 CJK characters; **Rename** counts bytes.
- **Size.** `workspace.put.request`'s `max_bytes` and `MaxBody` become **32 KiB**. Worst case under
  the caps of §4.8: 20 pages with 32-character IDs and 32-byte names, at most 3.7 KB with
  JSON escaping; 50 blocks with `share_id`, about 9.4 KB; cells at most 2 × min(50 + P, 8P) − P for
  P pages, so 120, about 9.7 KB; the envelope with a 255-byte `user_id`, about 0.4 KB: **about
  23 KB**. Writes go with `keepalive`, whose allowance is 64 KiB for all of a page's requests in
  flight [V `web/dashboard/src/api/client.ts:91-92`, `:358`]. Step 1's vectors include this schema-maximal
  document (M-10).
- **What the document does not hold:** resource and machine names, the current page, the keys, the
  selection, zoom, suspensions, pop-outs. A `share_id` grants nothing: the CP requires the machine
  and resource to be the share's (`connection.create.request`), so a forged one is `not_found`, as a
  forged resource ID is [V `workspace.go:22-27`].

### 4.3 The CP's checks, exactly

Beyond the schema, the CP refuses with 400, storing nothing, a version-2 state unless all hold:

1. Page IDs are distinct; block IDs are distinct.
2. Every cell's `page` is below the number of pages; cells are grouped by `page` in ascending
   order; every page has at least one cell.
3. Within a page, its first cell has no `parent` and weight 10000; every later cell at position
   *k* has `parent` < *k*, naming a split cell of the same page, and is in pre-order: its parent is
   the cell at *k* − 1 or an ancestor of it.
4. A cell has at most one of `split` and `block`. A split has 2 to 8 children whose weights sum to
   10000; a child split's direction differs from its parent's.
5. A page has at most 8 leaves and at most 1 empty leaf.
6. Every block is named by exactly one leaf; every leaf's block exists.
7. No two blocks are the same terminal (`kind` terminal, equal `machine_id` and `ref`); no two
   blocks have the same `share_id`.

Version 1 keeps its existing checks.

### 4.4 Normalisation: every edit and merge ends here

The dashboard keeps the tree as a structure and runs one total, deterministic function,
`normalise(doc, stored)`, after every edit, every migration and every merge, before anything is
shown or written. `stored` is the last document read from the CP (in a merge, the remote one); it
only breaks ties. The output passes §4.3 for any input that decodes; a document that already passes
is returned unchanged. The steps run in this order, and the whole is repeated until a pass changes
nothing (the order makes a second pass a no-op; the implementation asserts it):

1. **Blocks:**
   - drop a leaf naming no block;
   - of blocks breaking rule 7 (one terminal, or one `share_id`, twice), keep the one `stored` has,
     else the first in page and pre-order; drop the others and their leaves;
   - a block named by **several leaves** keeps the leaf on the page that came from `stored` (so the
     move saved first wins), else the first in page and pre-order; its other leaves go;
   - past **50 blocks**, keep those `stored` has, then the others in page and pre-order; the rest
     are closed and counted.
2. **Overflow:** a page past 8 leaves keeps its first 8 in pre-order; the rest, and any block in no
   leaf, go in order to a new page after it while there are fewer than 20 pages, else into the last
   page with room (as a child of its root, made a `row` if it is a leaf), else they are closed and
   counted.
3. **Pages:** a page with no leaf is removed, unless it is the only page, which keeps one empty
   leaf.
4. **Trees, per page, bottom up:** drop the second and later empty leaves; drop a split of no child;
   replace a split of one child by that child (taking its weight); flatten a child split of its
   parent's direction into the parent, each grandchild's weight scaled by its parent's share.
5. **Weights:** a split whose weights already pass rule 4 keeps them. Otherwise, for *n* children
   with positive weights *r*: each gets 1000 + ⌊(10000 − 1000*n*) · *r* / Σ*r*⌋, and the remainder goes
   one unit at a time to the children with the largest fractional parts, the leftmost first.
6. **Canonical order:** cells by page, then pre-order.

Step 4 never empties a page (it keeps one empty leaf and every block leaf) nor adds a leaf, and
step 5 changes no structure, so no earlier step has work left after them.

**Edits never need the overflow branch:** Split is disabled at 8 leaves and while the page has an
empty block; **New page** at 20 pages; an open at 50 blocks says the Workspace is full, as today.
**Delete page** closes the page's blocks, after a confirmation naming how many. Before every write
the dashboard runs the CP's checks itself; a failure there is a bug, is not sent, and shows §4.6's
banner. **No sequence of ordinary edits on any number of devices reaches that banner** (WB-09).

### 4.5 Migration from version 1

A pure function of the version-1 document, so two devices that migrate the same revision write the
same version 2:

- **Blocks:** each tab, in order, becomes a block with the same ID; a tab whose `machine_id` is not
  of the minted form (it could open nothing) or that repeats a terminal is dropped and counted.
- **Page IDs:** `p(x)` = the first 22 characters of base64url(SHA-256("lem-page/1" LF *x*)), where *x*
  is the ID of the page's first tab, or the empty string for a page with none. Tab IDs are distinct,
  so page IDs are; a page ID can equal no block's in practice, and nothing relies on it.
- **Page 1** holds the panes: `single` a leaf of `panes[0]`; `split` a `row`, `stack` a `column`,
  5000 each; an empty pane is the empty leaf, and two empty panes one empty leaf.
- **The other tabs**, in order: one page each while there are at most 19 of them; otherwise
  ⌈*n*/19⌉ per page (at most 3), each such page a `row` of equal weights, the remainder to the last.
- `normalise`, which changes nothing here. Version 1's `focus` selects the block in that pane on
  this device.
- **In a merge**, a version-1 base, local or remote document is migrated first, then merged as
  version 2.

**Older pages and binaries.** A dashboard of an older build fails to decode a version-2 answer [V
`client.ts:348-349`] and writes nothing, since it writes only over a revision it read; a stale
version-1 write gets 409, whose version-2 body it cannot decode, so it shows "Not saved" and retries
with backoff for as long as it stays open [V `workspace-sync.ts:381-392`]: harmless. The CP accepts
both versions on `PUT`, so a page left open across a deploy can still write version 1; the next new
page migrates it to the same IDs. **Rollback** of the CP past step 1 makes `GET /v1/workspace` fail
for users with version-2 documents (an older CP's reply check refuses them) until the operator
deletes those rows; only layouts are lost.

### 4.6 Sync, merge and a refused write

As today: whole-document `PUT` over a revision, debounced, read again on show and focus, no push.
The merge of a 409, then `normalise(merged, remote)`:

1. **Blocks:** what is stored, less the blocks this device closed since the base, plus those it
   opened while there are fewer than 50; the rest are closed and counted.
2. **Pages**, by ID: a page this device created or changed since the base (tree, weights, name) is
   this device's; a page it deleted is deleted, unless the stored side changed it since the base,
   when the stored page is kept (the blocks this device closed with it stay closed); every other
   page is the stored one. Order: the stored order, new pages after the page they followed here.
3. `normalise` (§4.4) settles what the two sides did to the same block: a block moved on one device
   while its page was resized on the other ends on one page. What it closed is counted and said, as
   `lostInMerge` does today.

**A remote document that arrives while it cannot be adopted** (a pointer down in `D`, a drag, §5.2)
defers the **whole** take: the sync base is not advanced and nothing is written until it is taken.
When the pointer is released, it is merged with this device's current document over the old base,
exactly as a 409 would be. Today `load()` advances the base before `take()` [V
`workspace-sync.ts:299-303`]; step 2 keeps the two together. Otherwise the next write would go over
the new revision with no merge and silently undo the other device's edits.

**A refused write is visible and recoverable.** Today a 400 or 413 stops writes until the next
change. Instead the Workspace shows a banner, "Your layout could not be saved", with **Use the saved
layout** (adopt the stored document, dropping this device's unsaved changes) and **Try again**; it
stays until a write succeeds or the user chooses. Since `normalise` and the dashboard's own check run
first, this needs a bug or a CP of another build.

**Per device, not synced:** the current page (`lem.workspace.page.v1.<user id>`), pop-outs
(`lem.workspace.out.v1.<user id>`, §9), both in `D`'s `localStorage`, kept for the signed-in user
and removed at sign-out with every `lem.workspace…` key [V `web/dashboard/src/runtime/persist.ts:78-91`];
the keys, selection and zoom, in memory. Syncing them would make one device move another's view
(O-4).

### 4.7 Per device

| | Narrow (below `md`) | Wide, fine pointer | Wide, coarse pointer (tablet) |
|---|---|---|---|
| Shows | The current page's selected block, full width | The page's tree | The page's tree |
| Switch blocks | Previous and next in the header, a list of the page's blocks | Click, block mode | Tap, block mode |
| Edit the tree | No: Close block, Move to page, New page | Split, drag, dividers | The same, with 24 px gaps |

**Fit rule:** a page whose tree cannot give every block 280 × 160 CSS px at the current size shows
as a narrow screen does, its tree untouched.

**Opening a resource** (a list, the rail, search) shows its block if it has one; otherwise it fills
the selected block if that is empty, else opens a new page. Dragging it from the rail onto a block's
edge splits there (§5.2). (O-7.)

### 4.8 Limits

| Limit | Value | Past it |
|---|---|---|
| Blocks per Workspace | 50 (today's tabs) | The open is refused with today's notice |
| Pages | 1..20 | **New page** disabled; an open that needs a page says the Workspace is full |
| Leaves per page | 8 [M-1], at most 1 empty | **Split** disabled; a drop that would make a 9th refused |
| Split children | 2..8, each at least 10 % | Not reachable by an edit (§4.4) |
| Live blocks per dashboard tab | soft 16, hard 20 wide; soft 6, hard 8 narrow [M-1, M-2, M-9] | §7.2 |

## 5. Rendering and pointer (Q3)

### 5.1 Flat frames, placed from the tree

- One container holds every block's frame slot, in creation order, as today [V
  `WorkspaceView.tsx:324-326`]. The order never changes, so React only appends and removes; no frame
  is moved. A slot's rectangle comes from the tree through React's `style` prop (CSSOM, allowed
  under `style-src 'self'`, `docs/design/dashboard-workspace.md` §1). Hidden slots get `hidden`.
- Headers, dividers, drop zones, state cards and the empty block's chooser are `D`'s own elements in
  the same container, outside every frame's rectangle. Headers come first in the DOM, in tree order.
- **Rejected:** re-parenting frames (a move reloads the frame and ends its connection);
  `moveBefore()` (§15).

### 5.2 Pointer: handles, the cover and the settle

Pointer events over a cross-origin frame go to that frame; `D` sees none.

- **Handles are `D`'s**, with `touch-action: none`: a block's header (not its buttons) moves the
  block; a rail item can be dragged in. `D` takes pointer capture on the handle.
- **The cover.** From a drag's first move to its end, a transparent `D` element covers the
  container and every slot has `pointer-events: none`. Drop zones come from the tree's rectangles:
  the outer quarter of a block's side splits it there, its centre swaps, a page's strip entry moves
  the block to that page. The drag ends on release, `pointercancel`, Escape or the window losing
  focus, and the frames always get the pointer back after the settle.
- **Dividers** are the gaps between blocks: 8 px on a fine pointer, 24 px on a coarse one; the hit
  area is the gap and never overlaps a frame. Each is a focusable separator, so the keyboard and the
  header's **Move** items are the equivalent path where the gap is under 24 px. The new sizes apply
  **on release**, with an outline meanwhile; arrow keys move 5 % per press and apply 300 ms after the
  last press. Resizing live would send a resize to the engine at every step, reflowing full-screen
  programs and every viewer's window (ADR-0010 §7.3).
- **The settle (one rule).** Whenever any shown slot's rectangle changes, **whatever the cause**
  (an edit here, adopting another device's document, an inventory read, a share ending, a
  suspension or resume, zoom, the fit rule, a page switch), every slot gets `pointer-events: none`
  until no pointer is down in `D` **and** 300 ms have passed. So no click, nor a double click's
  second, lands in a frame a change moved under the pointer. No layout action is bound to a double
  click. `D` sees only its own document's presses: a press held inside a frame stays that frame's,
  and the 300 ms still applies to the next press.
- **Remote changes wait for the pointer.** A document from another device that arrives while a
  pointer is down in `D` or a drag is under way is taken after it ends, base and all (§4.6).

### 5.3 Zoom

**Zoom** (header button, block mode `z`) makes one block fill its page; the others are hidden and
stay live. The header stays, with **Unzoom**. Per device. Today's **Full screen** (`D`'s own element
in the browser's full screen, implementation notes §G.2) is kept.

### 5.4 Accessibility

- Each block is a `group` named "Terminal: *shell* on *nas*" (plus "someone else's" for a share); the
  frame keeps its title [V `frame-host.ts:72-74`].
- Headers are buttons in tree order; frames have `tabindex="-1"` and are entered from their header
  (Enter) or by a click.
- Dividers follow the WAI-ARIA window splitter (`role="separator"`, orientation, value in percent,
  arrows, Home, End).
- Every drag has a keyboard path: Shift+arrows in block mode; **Move to page…** and **Move left,
  right, up, down** in the header's menu. Changes are said in the existing status line, which is for
  screen readers only [V `WorkspaceView.tsx:355-357`]; what sighted users must see goes in the
  visible keys line (§6.2).
- No layout animation under `prefers-reduced-motion`.

## 6. Focus and keyboard (Q3)

### 6.1 What `D` can know

- **The keys' holder** is `document.activeElement` in `D`: one of `D`'s elements, or the iframe
  element whose frame holds the keys; `document.hasFocus()` says whether the browser window has
  them at all.
- **Events:** `D`'s window blurs when the keys enter a frame from `D`; a move from one frame to
  another fires nothing in `D` [to measure, M-4]. So while its window is blurred and its document
  visible, `D` reads `activeElement` every 100 ms (or what M-4 shows works).
- **Where the pointer is:** `pointerover` and `pointerleave` on each iframe element fire in `D`
  [to measure, M-4], so `D` knows which frame, if any, the pointer is over.
- **What `D` cannot know:** whether a frame took the keys because the user clicked in it or because
  its own script called `focus()`; keys typed inside a frame. But a frame that gets the keys while
  the pointer is not over it, with no action in `D`, did not get them by a click.

### 6.2 The keys ring, the keys line, the alarm

- **The ring** drawn by `D` around a block (and the block's accessible "has the keys" state)
  follows §6.1's holder, nothing else: not the selection, not the synced document.
- **The keys line** is one visible line of `D`'s under the page strip, shown for 5 s whenever the
  keys moved without the user's own act, naming where they are ("Keys: *shell* on *nas*", "Keys:
  page strip; *shell* is no longer shown"); the status line says the same for screen readers.
- **The alarm.** When the keys reach a frame the pointer is not over, without an action in `D` (a
  frame's self-focus, a sibling's `focus()`), the new block's ring pulses once and the keys line
  names the block. A click into a frame never pulses, so a pulse means something.

### 6.3 Where the keys go after a change

1. **A change never moves the keys into a different frame.** Only the user does: a click in a frame,
   or an action in `D`'s chrome (a header's Enter or click, block mode's Enter, Full screen), after
   which `D` calls `iframe.focus()` [V `frame-host.ts:115-117`; `term.js:2489`].
2. **The block with the keys stays shown:** it keeps them, wherever its rectangle moves; the settle
   applies.
3. **It stops being shown** (closed here or on another device, moved to another page, zoomed away,
   suspended, its share ended, removed after an inventory read, the fit rule, a page switch): `D`
   puts the keys on the current page's strip entry and says so in the keys line. When that was
   **not** the user's own act on this device (another device, the inventory, a share ending, a
   suspension), headers and the strip ignore Enter and Space for 800 ms after the move, as
   `CopyAsk` arms its buttons [V `web/dashboard/src/components/workspace/CopyAsk.tsx:39`]. So
   `rm -rf bu`, Tab, Enter typed into a terminal whose share ends after `bu` cannot hand the keys to
   the next header's block.
4. **Automatic and remote changes never switch this device's page.** If the current page was
   deleted elsewhere, the page now at its position becomes current, and rule 3 applies.
5. **Block mode** returns the keys only to the block it came from, and only if that block is still
   shown; otherwise to the strip.

### 6.4 The chord and block mode

- **The chord**, default **Ctrl+Shift+Space** (O-2), is taken in **terminal frames only**: the
  terminal frame's key handler [V `term.js:1163`] takes a trusted `keydown` of it **before** its
  view-mode branch [V `term.js:1164-1172`], so a view-only guest can leave too, cancels it and posts
  `focus_out`. Today's xterm produces no key at all for Ctrl+Shift+Space (its default branch skips
  any Ctrl with Shift [V `internal/control/web/vendor/xterm-5.5.0/lib/xterm.js`]), so programs lose
  nothing. In `D`'s own document the chord enters block mode directly. Settings offer a short list
  and **Off**, per browser. Collisions are M-7.
- **Block mode** shows a hint line naming the selected block ("*shell* on *nas2*: Enter to type
  there"): arrows select the neighbouring block; Shift+arrows move the selected block (swap, or
  split at the edge); `z` zoom; `1`-`9` go to a page; **Enter** gives the selected block the keys;
  **Escape**, and **any key with no binding**, return the keys to where block mode was entered from
  (the block, or the `D` element that had them), and that key is dropped. No key typed in block
  mode reaches any frame: `D` cannot send keys into a frame, and never tries.
- **`h j k l`** also select, but only when block mode was entered by the chord in `D`'s own
  document. Entered by a frame's `focus_out`, they are unbound and so return the keys: a compromised
  terminal that sends `focus_out` after `git pus` cannot turn `h`, Enter into "select the left block
  and type there".

### 6.5 Leaving an app by keyboard: a limit

`D` never takes a key path from an app frame (§6.7). A keyboard user leaves an app by the browser's
own Tab or Shift+Tab, which leave the frame where the app does not trap them, then the chord in
`D`; or by a click on any block's header. Apps that trap Tab (code-server, some editors) can be left
by the pointer only. Implementation notes §G.3 decided this before; it is kept (O-3).

### 6.6 A frame moving the keys itself [to measure, M-4]

A frame can call `focus()` on a sibling's `WindowProxy` (`top.frames[i]`), take the keys for an
element of its own, or call `top.focus()`. M-4 measures, per engine, each with and without the
frame's own transient and sticky activation, for shown and hidden siblings, and Chromium's
`focus-without-user-activation` policy as a candidate control.

- **A sibling's `focus()` honoured on any engine: the focus gate.** The terminal frame takes typed
  input only while armed: armed by a press in its own document, or within 1 s of a `focus` message
  from `D`, which `D` sends just before its own `iframe.focus()` (§6.3 rule 1); **disarmed at every
  blur**. Keys while disarmed are dropped and the frame shows "Click here to type"; program copy's
  input window (ADR-0003 §7) does not open. If no engine honours it, no gate is built (a control
  needs an attack that fails without it) and M-4's check stays as a regression test.
- **Self-focus honoured:** a hostile block can take the keys mid-typing (the rest of a password goes
  to it). Controls: the policy, if M-4 shows an engine enforces it on `D`'s frames; the alarm, since
  the pointer is not over the thief (§6.2). The rest is a residual (§11.2).
- **`top.focus()` honoured:** the keys go to `D`'s document, where a key does nothing until the user
  acts; harmless, recorded.

### 6.7 Frame messages, exactly

Each follows ADR-0003 §5's rules: `{v:1, t, …}`, closed, exact window and origin, no ports, exact
`targetOrigin`; none causes a permit request. **Every new frame→`D` message is taken from terminal
frames only** (`FrameHost.kind === 'terminal'`): an app frame's realm is app script's, so `D` drops
them from app frames whatever their content.

| Dir | `t` | Fields | Taken when | Effect, all of it |
|---|---|---|---|---|
| F→D | `focus_out` | none | From a terminal frame whose iframe is `D`'s `activeElement` while `document.hasFocus()`; at most 4 a second per frame | `D` enters block mode with that block selected. A terminal frame can give away only its own keys |
| D→F | `focus` | none | Terminal frames; only if M-4 calls for the gate (§6.6) | Arms typed input for 1 s |
| F→D | `status` | `s`: `none`, `idle`, `working`, `blocked`, `done` | From terminal frames; at most 4 a second per frame | §10. Display only |
| F→D | `bell` | none | The same | §10. Display only |

`status` and `bell` come with the terminal work that emits them (§13 step 8). Nothing else is added:
no title, no text, no size, no layout, nothing naming another block. **Re-examined against a hostile
app:** none of the four is taken from an app frame; `focus` is `D`'s to send. **Against a
compromised terminal frame** (an xterm bug fed hostile output): it can send `focus_out` at a time it
picks and draw a lure ("press → then Enter"); block mode's hint names the block Enter would type into,
an unbound key returns the keys to it, and `h j k l` are unbound in that mode. Recorded in §11.2.

## 7. Connections and cost (Q4)

### 7.1 What a live block costs

One RTCPeerConnection, one DTLS association, an xterm or an app's connection frame and worker client,
in the browser and on the engine; per connect, one permit and one TURN credential; relay
allocations when relayed. Every `lemhost.app` frame is same-site with every other, so a browser may
run all blocks in one process [to measure, M-1, M-11], separate from `D`'s.

| Constraint | Bound | Effect on blocks |
|---|---|---|
| Browser peer connections | [M-2] | The hard cap is at most half the lowest measured |
| Memory, CPU, echo latency | [M-1] | The visible and live caps |
| WebGL contexts | Not used (DOM renderer) | If a GPU renderer comes: a context only while the frame's box is non-zero, DOM fallback on loss; M-8 |
| Relay, `user-quota` 16 | 3-4 relay-only, about 8 `auto` per user | A relayed user has 3-4 live blocks; the next is refused by coturn and its card says the relay limit was reached [M-3, O-11] |
| Permits: 30 per user per minute, 12 per resource per 5 min | Per user, all devices | §7.3 paces starts under them |
| TURN credentials: 90 per user per 10 min | Per user, all devices | §7.3 |
| Reconnect cap, 3 per resource per 5 min | Automatic reconnects and clicks | A start or resume is a first connection, not a reconnect |
| Guest, 2 connections per person per resource | Blocks, devices, own tabs | One block per shared resource (§3.3); a third is today's `limit_reached` card |
| Terminal attachments, 8 | Blocks, devices, other people | One block per terminal per Workspace |

### 7.2 Policy

- **Shown blocks are live.**
- **Blocks on the current page** stay live while the dashboard tab is in the background: a long job
  left running while the user works in another browser tab keeps its connection, as today. They are
  never suspended for idleness and are outside the soft cap; the hard cap counts them but suspends
  every other block first (a page holds at most 8, no more than either hard cap).
- **Away blocks** are the rest: blocks on this device's other pages, and blocks of the current page
  drawn only as an entry, not as themselves (zoomed away; not the selected one on a narrow screen or
  under the fit rule). A popped-out block (§9) holds no connection at all. Away blocks stay live
  until one of:
  - **the soft cap** (16 wide, 6 narrow) is passed: the away block shown least recently is
    suspended, **except** a block shown in the last 10 minutes, which is suspended only past the
    **hard cap** (20 wide, 8 narrow). So flipping through a page's blocks or between two pages
    does not churn;
  - **a terminal or a shared app away for 30 minutes** is suspended, the dashboard tab's time in
    the background included. **The user's own apps are never suspended for idleness.** For a shared
    app, suspension ends its page state: the app starts again at `/` [V
    `internal/control/web/app-frame.js:126`]; unsent form input, a live view or stream and a download
    or upload in progress are lost; the app's own sign-in, kept in its jar, survives. Accepted for
    other people's apps, which hold the guest's relay credentials while live (§8.4); not for the
    user's own (O-6).
- **Suspended** is today's idle `ready` state: connection closed, frame unmounted through
  `about:blank` [V `workspace.ts:707-740`; `frame-host.ts:119-124`]. Its card: "Suspended to save
  connections" and **Resume**; showing the block resumes it. It holds no frame, so sign-out's
  `lem-frames` lock does not wait for it.
- **Never more than one connection per block**; a popped-out block holds none (§9).

### 7.3 Pacing starts

Every first connect and resume goes through one queue per dashboard tab:

- **At most 1 start every 500 ms, and a token bucket of 16 starts refilled at 7 a minute**, so one
  dashboard tab alone stays under 90 credentials per 10 minutes (16 + 70) and 30 permits a minute;
  **per resource at most 8 starts per 5 minutes** (under the CP's 12). Shown blocks go first, the
  selected one first of all.
- **What a waiting block shows:** "Waiting to connect: Lem starts a few connections at a time" and,
  when the bucket is empty, "about *n* s". Never a refusal.
- **A CP refusal** of `rate_limited` or `unavailable` (other devices share the user's limits) puts
  the block back in the queue, spending nothing, with the same card; today's first-connect path
  fails instead (§1), and step 6 changes it.
- A guest's suspended connection is closed before its resume is queued, so the 2-per-person count
  has room; a resume refused `limit_reached` within the CP's grace waits once in the queue before it
  shows the card [V `shares.go:766-786`].
- **Automatic reconnects bypass the queue** (N-30 already caps them). After a CP restart, up to 20
  live blocks recover at once and can mint past the bucket; a refused recovery waits and is refunded
  [V `connection.ts:607-614`], so nothing is refused.

### 7.4 Phones

The narrow caps (6 soft, 8 hard): one block shown, a page of 8 flipped through stays live. Mobile
systems freeze hidden tabs; connections that die reconnect by today's path, and the 30-minute rule
counts a backgrounded dashboard tab's time for away blocks. M-9 measures the battery and may lower the caps.

### 7.5 Many blocks on one machine

Each block is its own connection to that engine. One connection for several blocks would put several
resources behind one frame and one permit, which ADR-0003 §4 forbids (§15). M-1 measures the engine's
cost per idle connection.

### 7.6 The shared frame process

If every block's frame shares one process (M-1), a block that exhausts it (a hostile shared app
allocating memory) can crash every block's frame at once. Each block then reconnects, spending its
reconnect cap; three crashes in 5 minutes leave the user's own blocks down until the window passes or
the dashboard tab is reloaded. M-11 measures the blast radius and how `D` recovers a crashed frame;
if `D` does not recover, step 6 reloads a frame that does not answer `prepare` within 5 s, once per
reconnect. The crash itself is a residual (§11.2); the user suspends or removes the block (O-12).

## 8. Cross-machine and sharing (Q5)

### 8.1 The header

`D` draws one line above every block (28 px; 32 px on coarse pointers): the kind's icon; the
resource's name; the machine ("on *nas*"; for a share "on *<owner>*'s *nas*"); for a share the
fixed mark **Someone else's terminal** / **Someone else's app** [V
`web/dashboard/src/components/sharing/Presence.tsx:593-608`] and the role (**Can type**, **View
only**, **Can use**); presence for the owner's shared resource; the connection chip; the status chip
(§10); the menu (Split right, Split down, Zoom, Duplicate (own apps), Move to page…, Move left,
right, up, down, Open in its own tab, Rename, Details, Share, Stop sharing (the owner's), Close
block). A share's block also has a sky-coloured border drawn by `D` around its whole rectangle. On a
small block names shorten first; the whose mark, role and Stop sharing never do. Names are text, from
the inventory and the share, never from a frame.

### 8.2 Block states

| Event | Block shows | Connection |
|---|---|---|
| Machine offline | Today's offline card; connects when it is back | Closed by its host |
| Share stopped, expired, left, blocked | "Access ended", why, **Remove block**. A share's block is **never removed automatically**, by an inventory read or anything else | Revoked by the CP (ADR-0013 §9.2) |
| The user's own resource or machine removed | Removed at the next inventory read made after the block was adopted, as an idle tab is today | Closed |
| Suspended | Card and **Resume** | None |
| Waiting to start | §7.3's card | None yet |
| Guest's limit, relay refused | Today's cards | None |

Other blocks are unaffected; the keys follow §6.3.

### 8.3 Blocks are islands

**Invariant.** No block's content can message, navigate, read or drive another block, or change the
layout, the page, zoom, the selection or where the keys are, except: a terminal frame can give away
its own keys (`focus_out`), and §6.6's measured browser behaviours. Specifically:

- `D` relays nothing from one frame to another; no message names another block.
- A message a frame posts to a sibling is dropped there (its source is not the parent [V
  `lem-frame.js:146`]); one it posts to `D` is taken only as that frame's own [V `frame-host.ts:90`],
  and new types only from terminal frames (§6.7).
- Frames of different resources, or of one resource for different users, are different origins
  (ADR-0003 §3): no shared storage, no scripting.
- No frame can navigate a sibling: no frame has `allow-top-navigation*`, so the sandboxed navigation
  flag lets it navigate only itself and its descendants, and no block's frame is an ancestor of
  another's.
- A popup a frame opens gets no opener into `D`'s browsing context group (`D`'s COOP
  `same-origin`), so it cannot reach `top.frames`.

**Known leaks, accepted:** `top.frames.length` gives the number of live frames and
`top.frames[i].frames.length` whether a sibling is an app; a busy block slows others in a shared
process, and can crash them (§7.6); side channels where processes are shared (ADR-0003 §7, ADR-0014
§7.2); two blocks of the same own app share its origin (same user, same resource). **Test:** WB-01.

### 8.4 Relay held by a hostile shared app

**What exists today (ADR-0013, ADR-0006), without blocks.** A guest's app connection mints TURN
credentials under the guest's one relay handle [V `turn.go:135`, `:179-183`] and hands them to the
frame, whose realm is the owner's app script [V `turn.go:41-42`; `schema.json:60`]. The app can send
them out. Within their lifetime an outside client can allocate up to the guest's `user-quota` (16)
and keep the allocations alive past the credential (coturn checks it only at the first allocation,
`docs/reorientation/PLAN.md`, "Measured"), and relay bytes metered to the guest's monthly allowance
(ADR-0013 §8). Then every relayed connection of the guest is refused, and once the allowance is
spent the guest is STUN only. This follows from the guest opening the app once; ADR-0013 does not
record it.

**What this ADR adds:** shared blocks synced to every device, started when shown, beside the guest's
own blocks; each start mints fresh credentials. **What it does about it:** shared apps away 30
minutes are suspended (§7.2), so fewer credentials are handed out; the relay card says the relay
limit or allowance was reached. That bounds how often credentials reach the app, not what a
harvested one does.

**The constraint any fix must keep.** coturn's sizing rests on "a hostile app holds at most its own
user's 16, so it denies relay to that user only", with `total-quota` kept at "at least 3 ×
user-quota, so one user cannot deny the rest" [V `deploy/coturn/turnserver.conf:46-61`]. A handle
per share would break it: a guest of *k* shares holds 16 × (*k* + 1) allocations, and *k* is set by
whoever creates shares, so ten sock-puppet shares give one person the hosted server's whole 160.

**Smallest sound fix, on its own track (O-11): one second handle per guest.**

- **Two buckets per person.** The CP mints credentials for connections to the user's own resources
  under today's handle, and for every connection through a share under a second one,
  HMAC(secret, "shared" ‖ user ID). coturn's `user-quota` then counts each bucket on its own: no
  share can starve the guest's own blocks; shares can still starve each other (recorded).
- **Allowance, the same split.** When the meter maps handles back (stage 2, ADR-0006 Appendix C), it
  writes the shared handle to the guest's **shared** relay allowance, a new entitlement row beside
  today's, so a hostile share cannot spend what the guest's own blocks need.
- **The new per-person maximum is 32 allocations.** `total-quota` must then be at least 3 × 32 = 96
  to keep "one user cannot deny the rest"; the hosted 160 passes, and the sizing comment in
  `turnserver.conf` changes in the same change.
- coturn is unchanged; the CP's mint (one more label to `Handle`) and the meter's table change. The
  second handle is a second stable pseudonym in cleartext on UDP, like the first.
- Checked for soundness: a guest cannot choose which bucket a connection uses (the CP picks it from
  whether the connection is through a share); an owner cannot spend the guest's own bucket; the
  bound per person is fixed, not set by others.

**Not a prerequisite for blocks:** it is a weakness of app sharing as built; recommended before app
sharing is public.

### 8.5 A layout shared with another person: out of scope

It needs a membership model, a push channel, per-member rights over the layout, and an answer to
"what does a member see of a block they have no grant for". LATER, with its own design.

## 9. Own tabs (Q6)

- **Pop out.** "Open in its own tab" on a block's menu starts ADR-0014's open (ADR-0014 §4.2). The
  block becomes a placeholder, "Open in its own tab", with **Show here again**, and its connection
  closes: one live view per block, and a guest's two connections are not spent on both. The state is
  kept in `lem.workspace.out.v1.<user id>`, survives a reload of this dashboard tab, and is cleared at
  sign-out; other devices show the block as usual.
- **Back.** **Show here again** starts the block again. `D` cannot close the other tab (opened with
  `noopener`, cross-origin); the user closes it. The tab's bar's **Workspace** opens a new dashboard
  tab (ADR-0014 D8).
- **Same-site deployments** have no own tabs (ADR-0014 §11): no menu item.

## 10. Status surface (Q7)

Designed now so the header leaves room; built after the terminal work emits OSC 7501 program status
and the bell.

- **Header:** a chip with fixed words and an icon: **Working**, **Needs you** (`blocked`), **Done**,
  **Idle**; none for `none`. A bell is a dot on the header until the block has the keys.
- **Page strip:** the page's most pressing state (`blocked`, then `done`, then a bell, then
  `working`), as a dot and in the entry's accessible name.
- **Never:** moving the keys or the page, reordering, sound, system notifications (LATER, with their
  own permission prompt), program-set titles or any text from a frame (ADR-0003 §5 stands).
- From terminal frames only (§6.7). A share's block shows its status under the whose mark.

## 11. Security (Q8)

### 11.1 What changes in earlier rules

- **ADR-0003 §5's table** gains `focus_out` and, if M-4 calls for it, `focus`; later `status` and
  `bell` (§6.7), all from or to terminal frames only, as implementation notes §G.3 required.
- **ADR-0003 §4 / ADR-0013 §7.1, tightened:** a guest's app frame gets `allow="clipboard-write"`
  without `fullscreen` (O-10): a hostile shared app can no longer cover the Workspace with fake
  headers. `D`'s own Full screen does not need the frame's permission (implementation notes §G.2).
- **Also tightened (O-14):** a guest's app frame loses `allow-modals` [V `frame-host.ts:33`], so a
  shared app's `prompt("Lem: re-enter your password")` cannot put a dialog over the whole Workspace.
  **What it breaks**, for guests only: `alert()` shows nothing, `confirm()` returns false, `prompt()`
  returns null, `print()` does nothing. An app that guards an action with `confirm()` silently
  cancels it for guests; that is a real cost, hence an owner question. Whether an engine already
  suppresses dialogs from cross-origin frames is M-12. The user's own app frames keep it.
- **The wire contract:** `workspace_state` version 2, 32 KiB for the workspace messages; **the
  4-level depth cap is unchanged** for every channel.
- **Unchanged:** labels, origins, the sandbox except the tightening above; every listener rule; "`D` shows no frame-supplied title,
  icon or location"; the reconnect cap; program copy; sign-out. **Nothing is loosened.**

### 11.2 Threats

| Actor | Target | Control (test) | Residual |
|---|---|---|---|
| A hostile app (another user's shared app) | Enter block mode at a moment it picks and steer typing into another block | No new message taken from app frames; an unbound key returns the keys and is dropped (§6.4, §6.7; WB-02) | — |
| A hostile block | Message, navigate or read another block; reach `D` through a popup | §8.3: listener checks, origins, sandbox, COOP (WB-01) | §8.3's known leaks |
| A hostile block | Move the keys into the user's terminal (`focus()` on a sibling) | The focus gate, if M-4 shows it works (§6.6; WB-03) | Into an app block: not gated |
| A hostile block | Take the keys for itself while the user types elsewhere | The policy if an engine enforces it; the alarm when the pointer is not over it (§6.2, §6.6; WB-18) | Where an engine allows it: keystrokes typed before the user notices |
| A hostile owner of a shared terminal | End the share mid-typing so Tab, Enter hand the keys to another block | Enter and Space ignored 800 ms after an automatic move; the keys line (§6.3; WB-19) | — |
| A hostile shared app | A dialog over the Workspace asking for a password | No `allow-modals` for guest app frames (§11.1; WB-11) | Where the owner rules against O-14 |
| A hostile block | Clickjacking by layout: a click landing in a frame the user did not aim at | The cover; the settle on every rectangle change, remote ones included (§5.2; WB-06) | — |
| Another device, the inventory, a share's end | Move the keys into a different block, or switch the page | §6.3 (WB-19) | — |
| A hostile block | Look like another block or like Lem's header; full screen over the Workspace | Headers, borders, whose mark outside every frame at every size; no `fullscreen` for shared apps (§8.1, §11.1; WB-11) | Fake content inside its own rectangle; the user's own app in full screen |
| A compromised terminal frame (an xterm bug fed hostile output) | Send `focus_out` and lure the user into another block | Block mode's hint names the target; unbound keys return; no `h j k l` after a frame's `focus_out` (§6.4; WB-05) | A user who follows the lure; the frame already has its own machine's shell (ADR-0003 §7) |
| A hostile program | Trigger the chord or block mode | Only a trusted `keydown` in the frame (WB-04) | — |
| A hostile program | Claim attention (`blocked`, bells) | Enums, rate-capped, display only, its own block (§10; WB-14) | The user looks at that block |
| A hostile shared app | Take the guest's relay quota and allowance with harvested credentials | Existing weakness (§8.4); away shared apps suspended; a second handle and allowance per guest for shares, on their own track | Until O-11 is built, as today; after it, shares can starve each other |
| A hostile shared app | Crash every block's shared frame process | M-11; the user suspends or removes it (§7.6) | Blocks down for up to 5 minutes per three crashes |
| A forged document | Open someone else's resource or share | IDs grant nothing; the CP's checks (§4.2, §4.3; WB-08) | — |
| Many blocks | Exhaust permits, credentials, relay, the engine | Caps, hysteresis, pacing (§7; WB-12) | A relayed user has 3-4 live blocks |
| A guest | Keep using a block after Stop sharing | Revocation as today; Access ended (WB-15) | — |
| The owner | Not knowing who is in a shared resource shown small | Presence and Stop sharing in every header, never truncated (§8.1; WB-15) | — |

### 11.3 Tests

Each `[secure]` test plants the attack and fails with its control removed; every `[secure]` spec in
`web/tests-runtime` gets a `web/tests-runtime/fakecp/mutations.json` entry.

| ID | Attack or check, expected result | Control | Where, lane |
|---|---|---|---|
| WB-01 | `[secure]` **islands:** a hostile shared app, the user's own terminal and own app on one page. The app posts every frame type to `top` and to each `top.frames[i]` with `'*'`, assigns each sibling's `location`, reads each sibling's `document`, opens a popup and reads its `opener`, calls `top.focus()` → the terminal receives no byte, the app no `init` or `offer`, no navigation, reads throw, `opener` is null, `D`'s page, layout, zoom, selection and keys unchanged | §8.3 | `runtime-e2e`; `hostile.spec.ts`, three lanes |
| WB-02 | `[secure]` a **focused** hostile app posts `focus_out`, `status` and `bell`, then within 1 s the keys `l`, `s`, Space, Enter, Tab, Enter, `ls⏎` are typed → no byte at the user's terminal, block mode never entered, layout, page and zoom unchanged; fails with the kind check removed. A terminal frame's `focus_out`, then Enter back into it and a second `focus_out`, five times in a second → the fifth dropped; in block mode an unbound key returns the keys to the origin block and reaches no frame | §6.4, §6.7 | `runtime-e2e`, three lanes; vitest |
| WB-03 | `[secure]` (if M-4) the user clicks in the terminal, a hostile block steals the keys, then calls `frames[t].focus()`, the user types → nothing reaches the engine, "Click here to type" shown; after a click in it or block mode's Enter → bytes arrive | §6.6 | `runtime-e2e`, three lanes |
| WB-04 | `[secure]` the chord in a terminal, and in a guest's view-only terminal → no byte to the engine, block mode; Ctrl+Space still sends NUL; output of any bytes never enters block mode | §6.4 | `runtime-e2e` |
| WB-05 | `[secure]` block mode: letters, digits past the pages, Tab → no byte anywhere, the keys back at the origin block; Enter → the selected block has the keys. **Entered by a terminal's `focus_out`: `h`, then Enter → the keys back in that terminal, the left block gets nothing**; fails with the alias rule removed. Entered by the chord in `D`: `h` selects | §6.4 | `runtime-e2e` |
| WB-06 | `[secure]` a planted counter in a hostile app sees no pointer event during a header or divider drag over it; a click within 300 ms of a drop at the old pointer place reaches no frame; **a remote document adopted on window focus that moves the hostile block under the pointer, then a click within 300 ms → no frame gets it**; the same after an inventory removal and a suspension; `pointercancel`, Escape and blur restore the frames' pointer | §5.2 | `runtime-e2e`, three lanes |
| WB-07 | Frames never move: through split, swap, drag, zoom, page switch, migration and adoption, every live frame keeps its element, fires no `load`, keeps its `cid`; a `MutationObserver` sees slots only added at a start and removed at a close or suspension | §5.1 | vitest; `runtime-e2e` |
| WB-08 | CP checks: each rule of §4.3 broken, **cells on a page index at or past the number of pages (2 pages, cells on page 5)**, an unknown member, a 9th leaf, a second empty leaf, a parent ahead of its child or on another page, a cycle, 9 children, nested same direction, weights off 10000 or under 1000, a terminal twice, a `share_id` twice, a `machine_id` not minted, over 32 KiB → refused; the schema-maximal document of §4.2 → accepted; version 1 still accepted; a forged `share_id` → stored, its connection `not_found` | §4.2, §4.3 | `internal/cp` unit; schema vectors |
| WB-09 | Property: random sequences of edits, and merges of random edits of one base on two sides, always give a document `Check` accepts (so never the banner), and `normalise` reaches a fixed point in one pass and is idempotent; named cases: **A resizes page P while B moves block X from P to Q and writes first → X on exactly one page, no banner**; stored 48 blocks plus 3 opened here → 50, one counted; a page deleted here and changed there → kept; migration golden cases (`single`, `split`, `stack`, empty panes, 0, 1, 20 and 50 tabs, a bad `machine_id`, a repeated terminal); two devices migrating one version-1 revision concurrently end with exactly one migration's document; one terminal opened on two devices before syncing → one block | §4.4-§4.6 | vitest |
| WB-10 | An older dashboard given version 2 writes nothing; its stale version-1 write gets 409 and it retries harmlessly; a write the CP refuses shows the banner, **Use the saved layout** adopts the stored one. **Deferred take:** another device's write arrives during a drag here, the drag drops, the next write → both edits survive (the other's opened block present, its closed block absent, this drop applied); fails if the base advances before the take | §4.5, §4.6 | vitest; `internal/cp` unit |
| WB-11 | `[secure]` a share's block shows its mark, owner, role and border at the minimum size, zoomed, narrow and in block mode, also when named like one of the user's own; `<img src=x onerror=…>` names are text; a guest app frame has no `fullscreen` in `allow` and its `requestFullscreen()` is refused; it has no `allow-modals` and its `prompt()` shows no dialog (if O-14); the user's own app frame keeps both | §8.1, §11.1 | vitest; e2e |
| WB-12 | Caps: the 9th leaf, the 21st page, the 51st block refused with a notice; past the soft cap the least recently shown away block is suspended, one shown in the last 10 minutes only past the hard cap; terminals and shared apps away 30 minutes (fake clock, the dashboard tab in the background counts) suspended, own apps not; **a terminal and a shared app on the current page, the dashboard tab in the background for 2 hours → both still live**; **10 flips a minute for 10 minutes on a narrow screen through a page of 8 and between two pages → no block shows a refusal**; a CP `rate_limited` → the waiting card, then connected; no start spends N-30's cap | §4.8, §7.2, §7.3 | vitest; probe |
| WB-13 | `[secure]` sign-out with blocks live, suspended, waiting and popped out: every frame gone, `lem-frames` released, app origins cleared (ADR-0003 §9.4), `lem.workspace.page` and `.out` keys removed | §7.2, §9 | e2e, three lanes |
| WB-14 | `[secure]` (step 8) `status` with an unknown value, a text member, past 4 a second, or from an app frame → dropped; neither message moves the keys, the page or the layout | §6.7, §10 | vitest; `runtime-e2e` |
| WB-15 | `[secure]` the owner's shared block shows presence and Stop sharing at the minimum size; Stop sharing closes the guest within 5 s, whose block shows Access ended, holds no connection and is not removed | §8.1, §8.2 | e2e |
| WB-16 | Accessibility: axe on a 4-block page; separators by keyboard, applied after the last press; header order follows the screen; moves announced | §5.4 | Playwright |
| WB-17 | Pop out: the block becomes a placeholder, its connection closes, the state survives a reload; Show here again starts it; no item on a same-site deployment | §9 | e2e (after ADR-0014) |
| WB-18 | The ring follows within 200 ms a click in another frame, a sibling's `focus()` and a frame's self-focus (where M-4 shows they work). A click never pulses; a move to a frame the pointer is not over pulses and the visible keys line names the block | §6.2 | `runtime-e2e`, three lanes |
| WB-19 | `[secure]` a remote document that moves the block with the keys to another page, closes it, or deletes the current page; a share ended; an inventory removal; a suspension → the keys on the strip entry, never in another frame, this device's page unchanged (or the neighbour when deleted), the keys line visible. **A guest typing in a shared terminal; the owner stops sharing; Tab then Enter within 300 ms → no frame gets the keys, no block's header activated**; fails with the 800 ms guard removed | §6.3 | vitest; `runtime-e2e` |

## 12. Measurements (step 0)

In a harness-only page in the pattern of `scripts/own-tab-measure.sh` (not part of the merge gate),
on Chromium, Firefox and WebKit; phones and Safari by hand.

| # | What | Stop rule |
|---|---|---|
| M-1 | Per live terminal and app block, idle and streaming, with 1, 4, 8, 16 and 20 live: **keystroke-to-echo latency in the focused terminal with 0, 1, 4 and 7 others streaming**; the memory of `D`'s process **and of every frame process** of the dashboard tab; which frames share a process; the engine's memory and CPU per idle connection | Visible cap = the largest of 4, 6, 8 keeping echo p95 under 50 ms over a direct path on a mid-range laptop; soft cap = the largest of 8, 12, 16 keeping all the tab's processes under 1.5 GB. Under 4 visible: **stop**, to the owner |
| M-2 | Peer connections per page and per process before failure | Hard cap at most half the lowest |
| M-3 | Relay allocations per live block in `auto` | If a relayed user cannot hold 4 live blocks at `user-quota` 16, O-11 goes to the owner before step 6 |
| M-4 | Per engine, with and without transient and sticky activation, shown and hidden: a frame's `top.frames[i].focus()`; a frame focusing its own element while the keys are in a sibling; `top.focus()` and `parent.focus()`; whether `D` gets any event on a frame-to-frame move; whether `pointerover`/`pointerleave` on the iframe element fire in `D`; Chromium's `focus-without-user-activation` on `D`'s frames | Sibling focus works anywhere: build the gate. Self-focus works: the residual stands, the alarm ships, the policy where enforced. No pointer events in `D`: the alarm falls back to every move `D` did not cause |
| M-5 | With the cover, `pointer-events: none` and `touch-action: none`, no pointer event reaches any frame, mouse and touch (iPad), per engine | **Stop**: §5.2 needs it |
| M-6 | Resize messages to the engine during a divider drag, on release versus live | Informational |
| M-7 | The chord reaches the terminal frame's `keydown` on Windows, macOS, Linux and ChromeOS, with common input methods on and off, and is not taken by the browser or the system (ChromeOS uses it to switch input methods) | Another default where it collides; if none works anywhere, **Off** by default |
| M-8 | Only if a GPU renderer is proposed: WebGL contexts per process before one is lost | The renderer work's own rule |
| M-9 | Battery: a phone with 0 and 8 hidden live terminal blocks for 30 minutes, the dashboard tab hidden | Noticeable drain: lower the narrow caps |
| M-10 | The schema-maximal version-2 document's size | Over 32 KiB: lower name length or the page cap |
| M-11 | A frame allocating until its process dies: which blocks die with it, per engine; what `D` shows; how many reconnects each block spends to recover | Informational; §7.6's reload if `D` does not recover |
| M-12 | Per engine, whether a cross-origin frame's `alert`, `confirm` and `prompt` show a dialog, with and without `allow-modals` | Informational for O-14 |

## 13. Build sequence

Small steps to `main`, no long-lived branch, each with its tests on every lane in CI. No step needs
an engine release.

| Step | What | After | Independent security review |
|---|---|---|---|
| 0 | Measurements M-1 to M-12 | — | — |
| 1 | **Wire and CP:** `workspace_state` version 2 (flat cells), §4.3's checks, 32 KiB, vectors including the schema-maximal document; the fake CP's machine IDs in the minted form | 0 | Yes, light: a parser and its limits |
| 2 | **Model, no new controls:** the tree module and `normalise`, migration, the per-page merge, the deferred take, the refused-write banner, version-2 sync, per-device page; slots placed from the tree; today's layouts as trees; shared blocks stored; the keys ring, the keys line and §6.3's rules with the 800 ms guard | 1 | **Yes**: frames never moved, the whose mark, where the keys go |
| 3 | **Tiling:** pages strip, Split, the empty block, Close, dividers, the cover and the settle, Zoom, the narrow switcher, the fit rule, accessibility; no `fullscreen` (and, if O-14, no `allow-modals`) for guest app frames | 2 | **Yes**: the cover, the settle, `allow`, sandbox |
| 4 | **Drag** of blocks and rail items | 3 | **Yes**, with 3's reviewer |
| 5 | **Keyboard:** the chord in `term.js` (before view mode), `focus_out` from terminal frames only, block mode, the focus gate if M-4 calls for it, the frame schema and vectors | 2 | **Yes**: new messages, the kind check, input gating |
| 6 | **Connections:** caps and hysteresis, suspend and resume, idle suspension, the pacing queue, first connects that wait, §7.6's reload if M-11 calls for it | 2 | **Yes**: connection lifecycle, sign-out |
| 7 | **Pop out** | 3, ADR-0014 step 5 | With ADR-0014's |
| 8 | **Status and bell** | 3, the terminal work emitting them | **Yes**: new messages |

## 14. Non-goals

Layouts shared with other people and any shared canvas; floating blocks; tabbed stacks; block kinds
beyond terminal, app and empty; duplicates of shared apps; one connection serving several blocks;
program titles in `D`'s chrome; system notifications and sounds; a command palette (LATER); files
dropped onto a terminal (the terminal work); dragging blocks between browser windows; synced keys,
zoom or current page; a key path from app frames; any engine change.

## 15. Alternatives rejected

| Alternative | Why not |
|---|---|
| One frame hosting many terminals, or one connection per machine for all its blocks | ADR-0003 §4: one origin per resource, so a compromised xterm owns only its own; permits name one resource |
| Re-parenting frames into a nested DOM tree | A move reloads the frame and ends its connection |
| `Element.moveBefore()` to keep state across moves | Not known to be in every engine (checked at step 2 only if ever reconsidered); positioning needs no move |
| tmux-drawn panes in one terminal frame | One machine, terminals only, no apps, no per-block owner, role or presence; tmux control mode was removed after crashing every session (ADR-0003 §7) |
| A nested tree on the wire with a per-message depth override (the review's option a) | Raises a parser cap that also guards the frame channel's hostile input, and needs recursive types in codegen; the flat cells fit the cap as it is |
| Not storing empty blocks | A split's chooser would vanish on reload and on other devices; one per page costs little (§4.2) |
| `focus_out` from app frames, with an app-side listener | App script owns that realm: it could enter block mode when it chooses (review S1-1; implementation notes §G.3) |
| A zoomable free canvas | Scaled terminal text, overlapping frames and pointer routing over many frames; a shared canvas is LATER, with its own design |
| Live resize while a divider is dragged | Resize storms on the engine and every viewer of a shared window |
| Syncing the page, keys and zoom | Devices would move each other's view |
| An operation log or CRDT for the layout | One user's document, rarely written twice at once; the per-page merge and `normalise` suffice |
| A frame message carrying the program's title | ADR-0003 §5 |
| A relay handle per share (revision 2's O-11) | A guest of *k* shares would hold 16 × (*k* + 1) allocations, *k* set by others: one person could take the whole `total-quota` (§8.4) |
| Capping relay mints to 2 distinct share handles per user per credential lifetime | Sound, but a CP-side rule with state per user and lifetime, for the same bound the second handle gives by construction |

## 16. Open questions for the owner

| # | Question | Recommendation |
|---|---|---|
| O-1 | "Page" for the strip's entries, "block" for a rectangle? | **Yes** (§3.1) |
| O-2 | The chord: Ctrl+Shift+Space, terminals only, configurable per browser, with Off? | **Yes**, subject to M-7 (ChromeOS) |
| O-3 | Apps are left by keyboard only through the browser's Tab where the app allows it, else by a click on a header? | **Accept** (§6.5) |
| O-4 | The current page, keys and zoom per device, not synced? | **Yes** (§4.6) |
| O-5 | 8 blocks a page, 20 pages, live caps 16/20 wide and 6/8 narrow, a block shown in the last 10 minutes kept? | **Yes** as starting numbers; M-1, M-2, M-9 set them |
| O-6 | Never suspend a block on the current page for idleness, even with the dashboard tab in the background; suspend terminals and shared apps away on other pages (or zoomed away) 30 minutes; never the user's own apps for idleness? It ends an away shared app's page state | **Yes** (§7.2) |
| O-7 | Opening a resource fills the selected empty block if there is one, otherwise opens a new page; dragging from the list splits? | **Yes** (§4.7) |
| O-8 | Store shared blocks in the document, so they follow the user across devices? | **Yes** (§4.2) |
| O-9 | A terminal in one block; the user's own apps may be duplicated, shared apps not in the first build? | **Yes** (§3.3) |
| O-10 | Drop `fullscreen` from shared app frames? | **Yes**; `D`'s Full screen still works (§11.1) |
| O-11 | Relay (an existing weakness of app sharing, §8.4): one second relay handle per guest for everything shared with them, with its own quota and its own relay allowance, so a hostile share cannot starve the guest's own blocks; each person at most 32 allocations, `total-quota` at least 96. Separately, `user-quota` 16 versus 24, or relay only after a direct attempt fails (ADR-0006) | **Second handle: yes, on its own track before app sharing is public**; quota after M-3 |
| O-12 | Accept that a hostile shared app can crash every block's frame process, recovered by the user removing it? | **Accept** pending M-11 |
| O-13 | Machine status, files and note blocks LATER? | **Yes** (§3.4) |
| O-14 | Drop `allow-modals` from shared app frames? Guests then get no `alert`, `confirm` returns false, `prompt` null: an app that confirms deletions cancels them for guests | **Yes**: a shared app's dialog over the whole Workspace is a phishing surface; owners whose apps need dialogs are rare and the guest still has the app's own UI (§11.1) |

## 17. Changes to earlier decisions (on acceptance)

Each gets a dated one-line pointer where it lives.

| Where | Today | Becomes |
|---|---|---|
| ADR-0003 §5 | The frame message table | Plus `focus_out`, `focus` (if M-4), later `status` and `bell`, terminal frames only (§6.7) |
| ADR-0003 §4; ADR-0013 §7.1 | App frames `allow` `fullscreen`, sandbox `allow-modals` | Neither for a guest's app frame (§11.1; `allow-modals` if O-14) |
| `deploy/coturn/turnserver.conf` sizing comment; ADR-0006 §3.6 | One handle per user, 16 per person | If O-11 is ruled: two handles, 32 per person, `total-quota` at least 96 (its own change) |
| ADR-0003 implementation notes §G.3 | A terminal-only chord as a follow-up | Built as §6.4 |
| ADR-0013 §8 | Guest relay metered to the guest's allowance | Records §8.4's harvest; O-11's fix if ruled |
| `docs/design/dashboard-workspace.md` §4 | Tabs, two panes, focus synced, refused writes stop | Pages of blocks; page and keys per device; 50 blocks, 20 pages; the refused-write banner |
| Wire contract `workspace_state`; `workspace.go` `MaxBody` | Version 1; 16 KiB | Version 1 or 2 (flat cells, depth 4 unchanged); 32 KiB |
| ADR-0014 §13 | "Open in its own tab" on a Workspace tab's menu | On a block's menu; the block becomes a placeholder (§9) |

## Appendix A. Response to the review

Review `adr-0015-workspace-blocks-review.md` of revision 1 (`1689229`). Every finding was checked
against the tree; all were found correct.

| Finding | Disposition |
|---|---|
| S1-1 `focus_out` from app frames | **Fixed** (§6.4, §6.5, §6.7): every new frame→`D` message taken from terminal frames only; the app-side listener dropped; an unbound key in block mode returns the keys and is dropped; leaving an app by keyboard is stated as a limit (O-3); compromised-terminal residual in §11.2; WB-02 with a focused hostile app, failing without the kind check. §10.1's old "nothing loosened" was wrong for revision 1; §11.1 now lists every change |
| S1-2 the tree breaks the 4-level cap | **Fixed** (§4.2, §4.3) by the flat encoding, the review's option (b): `state → cells[] → cell{}` of scalars, depth 4; the CP's checks exactly; no recursive type, no cap change; option (a) rejected in §15 |
| S2-1 focus moved without `D`; the ring | **Fixed** (§6.1, §6.2, §6.6): what `D` can know, polling while blurred, the ring follows the real focus and pulses on moves `D` did not cause; M-4 extended to self-focus, `top.focus()`, activation kinds, frame-to-frame events, the policy; WB-18 |
| S2-2 the settle's scope; the keys after a change | **Fixed** (§5.2, §6.3): one rule for every rectangle change whatever the cause; remote changes wait for the pointer; where the keys go after every kind of change; WB-06 with a remote document, WB-19 |
| S2-3 the size cap | **Fixed** (§4.2, §4.8): 20 pages, one empty block per page, a minted `machine_id` form, cells bounded at 120; schema-maximal about 23 KB under 32 KiB; M-10 and the vector use that document; a refused write shows a banner with recovery (§4.6) |
| S2-4 normal form not closed; duplicate terminals | **Fixed** (§4.1, §4.4, §4.3 rule 7): children up to 8, so flattening never overflows; one `normalise` after every edit and merge with exact weight renormalisation (unchanged when valid); duplicate terminals and shares removed in the merge and refused by the CP; WB-09 property test |
| S2-5 migration not deterministic | **Fixed** (§4.5): a pure function, page IDs derived from tab IDs by SHA-256; version-1 inputs migrated before a merge; WB-09 concurrent migration |
| S2-6 suspension thrash | **Fixed** (§7.1-§7.4): the credential limit listed; soft and hard caps with 10-minute hysteresis; narrow caps raised to 6/8; a pacing queue under all three CP limits with a waiting card, never a refusal; WB-12's 10-flips-a-minute case |
| S2-7 relay harvested by a shared app | **Analysed and put to the owner** (§8.4, O-11): it exists today under ADR-0013 for any opened shared app; this ADR's addition and its partial mitigation (shared apps suspended when away) stated; the fix, revised in revision 3 (N-5), on its own track, not a prerequisite |
| S2-8 M-1's metric; shared process | **Fixed** (§7.6, M-1, M-11): echo latency in the focused terminal and every frame process's memory; the crash blast radius as M-11, residual, recovery, O-12 |
| S3-1 xterm's NUL | **Fixed** (§6.4): Ctrl+Shift+Space produces no key in xterm 5.5; M-7's expectation removed |
| S3-2 chord in view mode | **Fixed** (§6.4): handled before the view-mode branch; WB-04 |
| S3-3 "names" | **Fixed** (§4.2): "resource and machine names" |
| S3-4 "page" collisions | **Fixed** throughout: "dashboard tab", "browser tab" |
| S3-5 divider hit areas | **Fixed** (§5.2): the gap is the hit area, 8 px or 24 px, never over a frame; keyboard and Move items as the equivalent |
| S3-6 `touch-action` | **Fixed** (§5.2, M-5) |
| S3-7 keyboard divider storms | **Fixed** (§5.2): applied 300 ms after the last press |
| S3-8 split at 4 children | **Moot**: children up to 8 (§4.1); Split disabled at 8 leaves or with an empty block |
| S3-9 WB-02's rate | **Fixed** (WB-02): focus returned between messages |
| S3-10 gate disarms on blur | **Fixed** (§6.6, WB-03) |
| S3-11 shared blocks and removal | **Fixed** (§8.2): never removed automatically |
| S3-12 "hidden" | **Fixed** (§3.1): a background dashboard tab counts |
| S3-13 pop-out state | **Fixed** (§9): `lem.workspace.out.v1.<user id>`, survives reload, cleared at sign-out |
| S3-14 duplicating a shared app | **Fixed** (§3.3): not allowed; CP rule 7 |
| S3-15 `fullscreen` on shared apps | **Fixed** (§11.1, O-10): dropped for guest app frames, recommended |
| S3-16 WB-01 gaps | **Fixed**: popup `opener`, `top.focus()` |
| S3-17 evidence | **Fixed**: §1's isolation sentence cites ADR-0003 §4 and the sandbox lines for what they show; §8.3 names the sandboxed navigation flag; §4.5 says the stale page retries harmlessly |

**Verification of revision 2** (`1c28770`, same file): no S1 left; five S2 and the S3 notes, each
checked against the tree and found correct.

| Finding | Disposition (revision 3) |
|---|---|
| N-0 the kind check | Verified sound by the review; no change |
| N-1 `normalise`: one block in two leaves, over 50 blocks, single pass | **Fixed** (§4.4, §4.6): a block named by several leaves keeps the one from `stored`, else the first; blocks capped at 50 in the merge and in `normalise`, `stored`'s first; steps reordered (blocks, overflow, pages, trees, weights, order) and run to a fixed point; a page deleted here and changed there is kept; **Delete page** closes its blocks; "no ordinary edit reaches the banner"; WB-09's A-resizes, B-moves case |
| N-2 cells on a missing page | **Fixed** (§4.3 rule 2); WB-08 vector |
| N-3 deferred adoption reverting edits | **Fixed** (§4.6, §5.2): the whole take is deferred, base included, and merged as a 409 would be; WB-10 case |
| N-4 Tab, Enter after an automatic move | **Fixed** (§6.3 rule 3): headers and the strip ignore Enter and Space 800 ms after a move not made by the user here, as `CopyAsk`; the visible keys line; WB-19 case; threat row |
| N-5 per-share handle breaks the coturn sizing | **Fixed** (§8.4, O-11, §15): one second handle per guest for everything shared with them, own and shared in separate quota and allowance buckets, 32 per person, `total-quota` at least 96; the per-share handle and the mint-count alternative rejected |
| N-6 the `h` + Enter path | **Fixed** (§6.4): `h j k l` only when block mode was entered in `D`; Escape from a `D` entry returns the keys to the `D` element; WB-05 |
| N-7 the pulse is no alarm; `sr-only` line | **Fixed** (§6.1, §6.2): pulse only when the keys reach a frame the pointer is not over; a visible keys line; M-4 measures the pointer events |
| "No pointer is down" | **Fixed** (§5.2): only `D`'s presses are known, said |
| N-8 reconnects bypass the queue | **Recorded** (§7.3) |
| N-9 name length in bytes | **Fixed** (§4.2) |
| Deleting a page | **Fixed** (§4.4, §4.6) |
| Fixture machine IDs | **Fixed** (§4.2, §13 step 1) |
| `allow-modals` on guest app frames | **Proposed, owner question** (§11.1, O-14, M-12, WB-11): what it breaks is stated (`alert`, `confirm`, `prompt`, `print` for guests) and is a real cost for apps that confirm actions; recommended |
| Product change (not from the review) | Blocks on the current page are never suspended for idleness, even with the dashboard tab in the background; idle suspension applies to away blocks only; the hard cap still counts all (§7.2, WB-12, O-6) |
