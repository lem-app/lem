# ADR-0015: Workspaces and panes

- **Status:** **Accepted** 2026-12-08 (revision 6): the design is accepted and the owner's rulings
  are recorded (§16). Step 0's measurements are done (`docs/adr/0015-measurements.md`); revision 6
  applies what they found (§12, Appendix B) without changing any ruling. The real-device checks of
  §12.1 remain. Revisions 2 and 3 answer the review `adr-0015-workspace-blocks-review.md` and its
  verification of revision 2; revision 4 applies the owner's naming ruling (§3.5); revision 5
  records the rulings. Appendix A has the disposition of every finding. **Built (amended
  2026-12-10):** step 0's measurements; the focus guard, built ahead of this design (§13) and
  shipped in 0.1.10 (2026-12-10); §8.4's second relay bucket (PR #250, migration 18). Steps 1 to 8
  are not built. *Accepted 2026-12-10 (terminal status, stage 1, PR #303):* `title`, `status` and
  `bell`, built ahead of step 8, on the tabs and, with `LEM_PANES` on, on the panes' headers; a
  program's title on the user's own machines only, never on a terminal shared with them; system
  notifications behind the user's own switch (§6.7, §10, §11.1, §14, §15).
- **Date:** 2026-12-07, accepted 2026-12-08 · **Deciders:** project owner
- **Number:** ADR-0009 is the post-quantum draft (PR #169), ADR-0014 resources in their own tab;
  0015 is the next free number.
- **Scope:** today's single tabbed Workspace becomes several **workspaces**, each a free-tiling
  layout of **panes**: terminals and apps from any of the user's machines, and resources other
  users share with them, side by side in one browser tab, rearranged by dragging, resized by
  dividers, zoomed, and driven from the keyboard. One user's own workspaces, synced across their
  devices. A layout shared with another person is out of scope
  (§8.5).
- **Depends on:** ADR-0002 §9-§10 (connect, lease), N-30 (reconnect cap); ADR-0003 §4 (topology,
  sandbox, one origin per resource), §5 (messages, what `D` displays), §7 (residuals, program
  copy), §9.4 (sign-out), implementation notes §G (full screen, the frame-only chord); ADR-0006 §3.6
  (relay quotas); ADR-0010 §2 items 5-6 (presence, consent), §7.3 (several people on one terminal);
  ADR-0013 §7.1 (guest labels), §8 (limits); ADR-0014 (own tabs);
  `docs/design/dashboard-workspace.md` §4 (today's Workspace as built).

Evidence marks: **[V path:line]** read in this tree at `0f050b4`; **(measured, M-n)** a browser or
system behaviour measured at step 0 (§12, `docs/adr/0015-measurements.md`); what Playwright's
engines cannot show is a real-device check (§12.1). Q1 to Q9 in headings are the design brief's questions; §16's O-n are for the owner.
"Dashboard tab" is the browser tab showing `D`. "The Workspace" (capital, singular) is today's one
tabbed view; "a workspace" is one of the new layouts (§3.1, §3.5).

## 1. Context

**What exists.**

- **Tabs and two panes.** Today's Workspace holds at most 50 tabs [V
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
- **Limits that bound live panes:** reconnects 3 per resource per 5 minutes, in `D`, clicks
  included [V `web/dashboard/src/runtime/reconnect.ts:21-22`]; CP permits 30 per user per minute and
  12 per user and resource per 5 minutes [V `internal/cp/live/hub.go:115-117`]; TURN credentials 90
  per user per 10 minutes, refused as `rate_limited` [V `internal/cp/turn/turn.go:62`;
  `internal/cp/live/api.go:176-178`]; a guest 2 connections per person per resource, counted until
  closed [V `internal/cp/live/shares.go:60-63`, `:766-786`]; 8 attachments per terminal [V
  `internal/engine/resources/manager.go:81`]; coturn `user-quota` 16 [V
  `deploy/coturn/turnserver.conf:56`], 3 to 4 relay-only connections (8 after §7.7's fix) or about 8 `auto` ones per user
  (ADR-0006 §3.6 [V `docs/adr/0006-deployment-hosted-and-self-hosted.md:204`]). A **first** connect
  refused `rate_limited` fails with **Try again**; only a recovery waits [V
  `web/dashboard/src/runtime/connection.ts:601-616`, `:1097`].
- **Relay credentials are per user and reach the frame:** the TURN username carries one handle per
  user, so `user-quota` counts all of a user's allocations, "every credential the user's apps could
  harvest" [V `turn.go:26-42`, `:135`, `:179-183`].
- **Presence** is read once per machine or share, not per tab [V
  `web/dashboard/src/lib/presence-store.ts:16-28`].
- **The terminal renderer** is xterm.js 5.5.0's DOM renderer; no GPU addon is vendored [V
  `internal/control/web/vendor/`]. (Since terminal stage 1a: xterm.js 6.0.0 with its WebGL
  addon, the DOM renderer the fallback; term.js's header, Renderer.)

**What the owner wants.** Panes with free tiling that are cross-machine in the browser: several
machines, terminals, apps and more in one place, with Ghostty's splits, Rex's
server/session/window/block model and per-block program status, Wave's mixed blocks, cmux and
iTerm2 as reference points. Lem's edge over them: nothing installed on the client, sharing with
roles, apps beside terminals, many machines in one layout. Designed for a public product.

## 2. Decision (summary)

1. **Model (Q1).** A user has up to 20 **workspaces**; a workspace is a split tree of up to 8
   **panes**; a pane shows one terminal or app (any machine, own or shared), or is the workspace's
   one **empty** chooser. The view that lists and shows them is **Workspaces**, at `/workspaces`
   (§3.5). Any number of terminals, each in its own pane; only the **same** terminal cannot show in
   two panes at once. The user's own apps may be duplicated, shared apps not (§3.3).
2. **Document (Q2).** Version 2 encodes each tree as a flat, ordered list of cells with parent
   references, so it stays within the wire's 4-level cap. Every edit and merge ends in one
   normalisation whose output always passes the CP's checks; migration from version 1 is a pure
   function (§4).
3. **Rendering (Q3).** Frames stay flat siblings in creation order, placed from the tree, never
   moved. Headers, dividers and drop zones are `D`'s. A cover takes the pointer during drags, and
   after **any** change to any shown rectangle, whatever its cause, frames take no pointer until it
   is up and 300 ms have passed (§5).
4. **Focus (Q3).** The "keys go here" ring follows the real focus. No change made by sync, the
   inventory, a share ending or a suspension ever moves the keys into a different pane; if the
   pane with the keys stops being shown, the keys go to `D`'s workspace strip (§6).
5. **Keyboard.** A chord, withheld from programs in **terminal frames only**, hands the keys to
   `D`'s pane mode. `D` takes `focus_out` from terminal frames only, never from app frames. A key
   with no binding in pane mode returns the keys to the pane they came from and is dropped. Apps
   are left with a click on any header, or the browser's own Tab where the app does not trap it
   (§6).
6. **Connections (Q4).** One connection per live pane. Soft and hard caps (16/20 wide, 6/8
   narrow), a pane shown in the last 10 minutes kept. Panes in the current workspace are never
   suspended for idleness, even with the dashboard tab in the background; terminals and shared apps
   away in other workspaces 30 minutes are. Starts are paced under the CP's limits with a waiting card,
   never a refusal (§7).
7. **Sharing (Q5).** Shared panes are synced; every header says whose and the role; shared app
   frames keep `fullscreen` (video) and `allow-modals`, with their residuals recorded; **panes are
   islands** (§8). A hostile shared app
   harvesting the guest's relay credentials exists today; its fix (a second relay handle per guest
   for everything shared with them) is ruled, on its own track before app sharing is public (§8.4).
8. **Own tabs (Q6)**, **status (Q7)**, **security (Q8)**, **build (Q9)**: §9-§13. Nothing in ADR-0003
   is loosened; the wire's depth cap is unchanged; the engine is unchanged in every step.

## 3. Model and vocabulary (Q1)

### 3.1 Words

| Word | Means | In code |
|---|---|---|
| **Workspaces** | The view (`/workspaces`) and the user's set of up to 20 workspaces, the same on every device | `Workspaces` (today's `Workspace` class) |
| **Workspace** | One entry of the strip: a named layout of up to 8 panes | `Workspace` (new) |
| **Current workspace** | The one this dashboard tab shows; per device | `current` |
| **Pane** | One rectangle of a workspace: a view of one resource, or the workspace's empty chooser | `Pane` (today's `Tab`, shown in today's two panes) |
| **Layout** | A workspace's split tree | `layout` |
| **Keys** | Keyboard focus: the pane (or `D` element) that receives typing | — |
| **Selected pane** | The pane that pane mode points at, and where an open fills an empty pane | `selected` |
| **Zoom** | One pane fills its workspace; the others stay as they were, hidden | `zoom` |
| **Pane mode** | `D` has the keys; arrows move the selection between panes | `paneMode` |
| **Shown** | A pane in the current workspace, not zoomed away, in a dashboard tab whose document is visible | — |
| **Hidden** | Not shown, for any reason, the dashboard tab in the background included | — |
| **Away** | In another workspace than this device's current one, or in the current one but drawn only as an entry (zoomed away, narrow, the fit rule); the dashboard tab's state does not matter | — |
| **Live / suspended** | Holding a frame and connection / holding neither | — |

**Why these words:** the owner's rulings (O-1). "Workspace", not "tab": browser tabs and "Open in
its own tab" (ADR-0014) already use "tab", and today's `Tab` is one resource, which becomes a pane.
"Pane", not "window" (the browser's and the system's) nor "block": it is the same concept as tmux's
and Ghostty's panes, which Lem emulates and extends across machines, so the overlap with tmux's word
is intended. There is no "page" concept: "page" is left to its web meanings (a web page, an app's
page state).

### 3.2 What a pane is

- A **resource pane** is one resource: a terminal or an app on a machine the user owns or through
  an active share (ADR-0010, ADR-0013). Its frame is on the resource's origin, as a tab's is today;
  for a share, on the guest's own label (ADR-0013 §7.1). A user's own tmux panes inside a terminal
  are tmux's, drawn inside one Lem pane; Lem does not manage them.
- An **empty pane** is `D`'s chooser: "Open a terminal or app here", the resources list, **New
  terminal**. No frame. At most one per workspace: Split is disabled while the workspace has one.

### 3.3 One resource, several panes

**Any number of terminals, each in its own pane.** The rule below is only that the **same** terminal
cannot show in two panes at once: two views of one tmux session fight over its size, and the second
costs a second connection. Mirroring one terminal in two panes is LATER, if wanted.

| | One terminal | The user's own app | A shared app |
|---|---|---|---|
| Panes showing it, across all workspaces | **One.** Opening it again shows its pane; a new terminal gets a new pane | **Several**, by **Duplicate** (today's `+` on an app) | **One** in the first build |
| Why | A second costs an attachment (8 per terminal, a guest's 2) and `window-size latest` resizes the shared window to whichever pane typed last (ADR-0010 §7.3) | Like duplicating a browser tab: a second connection frame on the same origin (ADR-0003 §4, "Several tabs") | A duplicate spends both of the guest's 2 connections, and a synced duplicate on another device gets `limit_reached` |
| Enforced by | The dashboard's normalisation and the CP's check (§4.3) | — | The same |

A frame renders in one place only: one pane is one frame. A pane's `+` on a terminal keeps making a
**new** terminal beside it, as today.

### 3.4 Pane kinds

| Kind | First build | Why |
|---|---|---|
| Terminal, app | **Yes** | What exists |
| Empty | **Yes** | Needed to split before choosing |
| Machine status, notes, files | **Next after tiling** (§3.6) | Each needs its own short design |

**Rule for every later kind:** content that comes from a machine or another user is a frame on its
own origin; `D` renders only what the CP says, as text.

### 3.5 Names in the product

Today's one tabbed **Workspace** becomes several **workspaces** of **panes**. The settled names:

| Thing | Name and copy | Today [V] |
|---|---|---|
| The view | **Workspaces**: the sidebar item (with the live-pane count), the search entry, the top bar's title, "Workspaces / *label*" | "Workspace" (`components/shell/Sidebar.tsx:127-130`, `TopBar.tsx:57`, `:165-170`, `components/dialogs/SearchDialog.tsx:70`) |
| The route | `/workspaces`; `/workspace` stays as an alias that redirects, for bookmarks and the test suites | `/workspace` (`lib/router.ts:38`) |
| One item | **workspace**: lower case in prose, "Workspace" only at the start of a sentence or a button | — |
| The list | **the workspace strip**: every workspace in order, its label, its status dot (§10), the current one marked, then **+** | Today's tab strip lists resources |
| Home | **Open workspaces** | "Open workspace" (`components/pages/HomePage.tsx:83`) |
| Admin user detail | **Workspaces**: the count, or "never saved" | "Workspace" (`admin/pages/User.tsx:280`) |

**Labels and defaults.** A name is optional, at most 32 bytes. An unnamed workspace is labelled by its
panes: the first pane's resource name and "+*n*" for the rest ("shell +2"), or **New workspace** when
it holds only the empty pane. Labels come from the inventory, so they follow renames; there is no
"Workspace 1" numbering, which would shift whenever one closes. A user always has at least one
workspace; a new user's first one is unnamed and holds the empty pane.

**Copy for each action:**

- **Create:** the strip's **+**, named **New workspace**, adds one after the current one, holding the
  empty pane, and makes it current. At 20 it is disabled: "20 workspaces is the most. Close one to
  make room."
- **Rename:** **Rename…** in the entry's menu: a field "Name", its placeholder the automatic label,
  the hint "Leave it empty to name it after its panes", **Save** and **Cancel**. It counts bytes
  (§4.2).
- **Close:** **Close workspace…** in the entry's menu: "Close *label*?", "Its 3 panes close. Closing a
  pane does not stop what runs in it." (today's wording [V `components/workspace/StatusBar.tsx:78`]),
  **Close workspace** and **Cancel**. For the only workspace the item reads **Close all panes**,
  leaving the empty pane.
- **Switch:** a click or tap on an entry; `1`-`9` in pane mode; on a narrow screen the strip is a
  menu, "Workspace: *label*". Each entry's accessible name: "*label*, workspace 2 of 5, 3 panes"
  (plus its status).
- **Move a pane:** **Move to workspace…** in the pane's menu lists the labels and **New workspace**;
  a drop on a strip entry does the same.

**In code:** today's `Workspace` class [V `runtime/workspace.ts:193`], which holds the whole document,
becomes `Workspaces`; `Workspace` names one item; `Tab` becomes `Pane`; today's two-pane renderer
(`Panes.tsx`) is replaced by the tree's. The wire names stay (§4.2). Paths in this section are
under `web/dashboard/src`.

**Where the rename costs something:** about 23 files in `web/dashboard/src` name the `Workspace`
class or the word, all touched by step 2's model rewrite anyway; 14 runtime and e2e specs navigate
to `/workspace`, which keep working through the alias and move at step 3; vitest strings that
assert "Workspace" change with the copy. ADR-0014's bar is not built yet, so its link costs only a
line in that ADR (§9). The test IDs WB-01 to WB-19 keep their prefix, which the review cites.

### 3.6 Next after tiling: status, notes, files

The owner wants these three pane kinds. They are not in the first build; each comes after tiling
(§13) with **its own short design** and review. Nothing below is designed beyond what it is.

- **Machine status.** A pane showing one machine at a glance: online or not, its engine's version,
  its resources and who is in them, later load and disk. Drawn by `D` from what the CP says, as
  text; load and disk need the engine to report them first.
- **Notes.** A pane of the user's own text beside their terminals: commands to remember, a checklist
  for a job. Drawn by `D`; it needs storage (likely beside the synced document, with its own size
  cap) and, if notes are ever shared, an answer for two people editing one.
- **Files.** A file browser for one machine: list, upload, download, perhaps preview. It reaches the
  machine's file system **through the engine**, so it is security-relevant: it needs an engine file
  API, its own permit scope, roles for guests, and its own threat model, and its content is a frame
  on the machine's origin like any other content from a machine.

## 4. Layout and document (Q2)

### 4.1 The tree

- A workspace's tree is a **leaf** (a pane, or the empty pane) or a **split**: a direction (`row`,
  children left to right; `column`, top to bottom), 2 to 8 children, one integer weight per child,
  each at least 1000, summing to 10000.
- **Normal form:** no split has one child; no split has a child split in its own direction (it is
  flattened into the parent). With at most 8 leaves and alternating directions, depth needs no cap of
  its own.
- **No tabbed stacks inside a pane** (workspaces are the tabs) and **no floating panes** (overlapping
  cross-origin frames need z-order and pointer rules a tree avoids; a floating pane could cover
  another's header). LATER at most, with its own review.

### 4.2 The wire encoding: flat cells

`workspace_state` becomes `one_of` version 1 (unchanged) and version 2. Version 2 is closed (an
unknown member is refused) and **four levels deep at most**, like every message:
`put.request{1} → state{2} → cells[3] → cell{4}`, every member of a cell a scalar.

**The wire names stay.** `workspace_state` is the user's one document, which now holds every
workspace, under `GET`/`PUT /v1/workspace` and the `workspace.*` messages; renaming them would
change the contract and the CP's table for no gain. Inside it, `workspaces[]` are the items, so
"workspace" in a message or endpoint name means the whole document, and in a field one item.

**Version 1's `panes` and version 2's `panes` are different fields.** Version 1 has `tabs[]`
(resources) and `panes`, two slots each holding a tab ID or nothing: which tabs are shown. Version 2
has `panes[]`, one entry per resource view, the same thing as a version-1 tab and with the same ID;
where each is shown is the cells' job. The version field `v` says which is meant; §4.5 maps one to
the other.

```
workspace_state v2 = {
  "v":      2,
  "workspaces": [ {"id": tab_id, "name"?: text 1..32 bytes} ],                1..20 items
  "panes": [ {"id": tab_id, "machine_id": machine_id, "kind": "terminal", "ref": terminal_id, "share_id"?: share_id}
            | {"id": tab_id, "machine_id": machine_id, "kind": "app",      "ref": app_id,      "share_id"?: share_id} ],
                                                                              0..50 items
  "cells":  [ {"workspace": int 0..19, "parent"?: int 0..14, "weight": int 1000..10000,
               "split"?: "row" | "column", "pane"?: tab_id} ]               1..120 items
}
```

- A cell with `split` is a split; with `pane`, a leaf showing that pane; with neither, the empty
  pane. `parent` is the position, **within the same workspace's cells**, of the cell's parent.
- `tab_id` is today's `workspace_tab_id` pattern. `machine_id` is `^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$`,
  the only form the CP mints [V `internal/cp/enroll/enroll.go:417`; `internal/cp/token/token.go:70`],
  tighter than version 1's `str16` (1-255 characters [V `schema.json:10`]). The fake CP's machine
  IDs `m_alpha`, `m_beta`, `m_gamma` [V `web/tests-runtime/fakecp/server.mjs:192-196`] fail it, so
  step 1 changes them to the minted form (migration would otherwise drop every fixture tab).
- Wire lengths are UTF-8 bytes [V `internal/protocol/wire/catalogue.go:39`]: a workspace's name is at
  most 32 bytes, about 10 CJK characters; **Rename** counts bytes.
- **Size.** `workspace.put.request`'s `max_bytes` and `MaxBody` become **32 KiB**. Worst case under
  the caps of §4.8: 20 workspaces with 32-character IDs and 32-byte names, at most 3.7 KB with
  JSON escaping; 50 panes with `share_id`, about 9.4 KB; cells at most 2 × min(50 + W, 8W) − W
  for W workspaces, so 120, about 10.3 KB; the envelope with a 255-byte `user_id`, about 0.4 KB:
  **about 24 KB**. Writes go with `keepalive`, whose allowance is 64 KiB for all of a document's requests in
  flight [V `web/dashboard/src/api/client.ts:91-92`, `:358`]. Step 1's vectors include this schema-maximal
  document (M-10).
- **What the document does not hold:** resource and machine names, the current workspace, the keys, the
  selection, zoom, suspensions, pop-outs. A `share_id` grants nothing: the CP requires the machine
  and resource to be the share's (`connection.create.request`), so a forged one is `not_found`, as a
  forged resource ID is [V `workspace.go:22-27`].

### 4.3 The CP's checks, exactly

Beyond the schema, the CP refuses with 400, storing nothing, a version-2 state unless all hold:

1. Workspace IDs are distinct; pane IDs are distinct.
2. Every cell's `workspace` is below the number of workspaces; cells are grouped by `workspace` in
   ascending order; every workspace has at least one cell.
3. Within a workspace, its first cell has no `parent` and weight 10000; every later cell at
   position *k* has `parent` < *k*, naming a split cell of the same workspace, and is in pre-order: its parent is
   the cell at *k* − 1 or an ancestor of it.
4. A cell has at most one of `split` and `pane`. A split has 2 to 8 children whose weights sum to
   10000; a child split's direction differs from its parent's.
5. A workspace has at most 8 leaves and at most 1 empty leaf.
6. Every pane is named by exactly one leaf; every leaf's pane exists.
7. No two panes show the same terminal (`kind` terminal, equal `machine_id` and `ref`); no two
   panes have the same `share_id`. Different terminals, any number of them, are each in their own
   pane.

Version 1 keeps its existing checks.

### 4.4 Normalisation: every edit and merge ends here

The dashboard keeps the tree as a structure and runs one total, deterministic function,
`normalise(doc, stored)`, after every edit, every migration and every merge, before anything is
shown or written. `stored` is the last document read from the CP (in a merge, the remote one); it
only breaks ties. The output passes §4.3 for any input that decodes; a document that already passes
is returned unchanged. The steps run in this order, and the whole is repeated until a pass changes
nothing (the order makes a second pass a no-op; the implementation asserts it):

1. **Panes:**
   - drop a leaf naming no pane;
   - of panes breaking rule 7 (one terminal, or one `share_id`, twice), keep the one `stored` has,
     else the first in workspace and pre-order; drop the others and their leaves;
   - a pane named by **several leaves** keeps the leaf in the workspace that came from `stored` (so
     the move saved first wins), else the first in workspace and pre-order; its other leaves go;
   - past **50 panes**, keep those `stored` has, then the others in workspace and pre-order; the rest
     are closed and counted.
2. **Overflow:** a workspace past 8 leaves keeps its first 8 in pre-order; the rest, and any pane
   in no leaf, go in order to a new workspace after it while there are fewer than 20, else into the
   last workspace with room (as a child of its root, made a `row` if it is a leaf), else they are closed and
   counted.
3. **Workspaces:** a workspace with no leaf is removed, unless it is the only one, which keeps one
   empty leaf.
4. **Trees, per workspace, bottom up:** drop the second and later empty leaves; drop a split of no child;
   replace a split of one child by that child (taking its weight); flatten a child split of its
   parent's direction into the parent, each grandchild's weight scaled by its parent's share.
5. **Weights:** a split whose weights already pass rule 4 keeps them. Otherwise, for *n* children
   with positive weights *r*: each gets 1000 + ⌊(10000 − 1000*n*) · *r* / Σ*r*⌋, and the remainder goes
   one unit at a time to the children with the largest fractional parts, the leftmost first.
6. **Canonical order:** cells by workspace, then pre-order.

Step 4 never empties a workspace (it keeps one empty leaf and every pane leaf) nor adds a leaf, and
step 5 changes no structure, so no earlier step has work left after them.

**Edits never need the overflow branch:** Split is disabled at 8 leaves and while the workspace has an
empty pane; **New workspace** at 20 workspaces; an open at 50 panes says there is no room, as
today. **Close workspace** closes its panes, after a confirmation naming how many (§3.5). Before every write
the dashboard runs the CP's checks itself; a failure there is a bug, is not sent, and shows §4.6's
banner. **No sequence of ordinary edits on any number of devices reaches that banner** (WB-09).

### 4.5 Migration from version 1

A pure function of the version-1 document, so two devices that migrate the same revision write the
same version 2:

Below, `v1.tabs`, `v1.panes`, `v1.layout` and `v1.focus` are version 1's fields; "pane" alone is
version 2's.

- **Panes:** each entry of `v1.tabs`, in order, becomes a version-2 pane with the same ID, machine,
  kind and ref; one whose `machine_id` is not of the minted form (it could open nothing) or that
  repeats a terminal is dropped and counted.
- **Workspace IDs:** `w(x)` = the first 22 characters of base64url(SHA-256("lem-workspace/1" LF
  *x*)), where *x* is the ID of the workspace's first tab, or the empty string for one with none.
  Tab IDs are distinct, so workspace IDs are; one can equal no pane's ID in practice, and nothing
  relies on it.
- **Today's Workspace becomes the first workspace**, holding the tabs `v1.panes` shows:
  `v1.layout` `single` gives a leaf of `v1.panes[0]`; `split` a `row` and `stack` a `column` of
  `v1.panes[0]` and `v1.panes[1]`, 5000 each. An empty slot of `v1.panes` is the empty leaf, and two
  empty slots one empty leaf.
- **Every other tab**, in `v1.tabs` order: one workspace each while there are at most 19 of them;
  otherwise ⌈*n*/19⌉ per workspace (at most 3), each a `row` of equal weights, the remainder to the
  last.
- No names: each is labelled by its panes (§3.5). `normalise`, which changes nothing here. The tab
  in `v1.panes[v1.focus]` becomes this device's selected pane, and the first workspace is current.
- **In a merge**, a version-1 base, local or remote document is migrated first, then merged as
  version 2.

**Older dashboards and binaries.** A dashboard of an older build fails to decode a version-2 answer [V
`client.ts:348-349`] and writes nothing, since it writes only over a revision it read; a stale
version-1 write gets 409, whose version-2 body it cannot decode, so it shows "Not saved" and retries
with backoff for as long as it stays open [V `workspace-sync.ts:381-392`]: harmless. The CP accepts
both versions on `PUT`, so a dashboard tab left open across a deploy can still write version 1;
the next new dashboard tab migrates it to the same IDs. **Rollback** of the CP past step 1 makes `GET /v1/workspace` fail
for users with version-2 documents (an older CP's reply check refuses them) until the operator
deletes those rows; only layouts are lost.

### 4.6 Sync, merge and a refused write

As today: whole-document `PUT` over a revision, debounced, read again on show and focus, no push.
The merge of a 409, then `normalise(merged, remote)`:

1. **Panes:** what is stored, less the panes this device closed since the base, plus those it
   opened while there are fewer than 50; the rest are closed and counted.
2. **Workspaces**, by ID: one this device created or changed since the base (tree, weights, name)
   is this device's; one it closed is gone, unless the stored side changed it since the base, when
   the stored one is kept (the panes this device closed with it stay closed); every other is the
   stored one. Order: the stored order, new workspaces after the one they followed here.
3. `normalise` (§4.4) settles what the two sides did to the same pane: a pane moved on one device
   while its workspace was resized on the other ends in one workspace. What it closed is counted and said, as
   `lostInMerge` does today.

**A remote document that arrives while it cannot be adopted** (a pointer down in `D`, a drag, §5.2)
defers the **whole** take: the sync base is not advanced and nothing is written until it is taken.
When the pointer is released, it is merged with this device's current document over the old base,
exactly as a 409 would be. Today `load()` advances the base before `take()` [V
`workspace-sync.ts:299-303`]; step 2 keeps the two together. Otherwise the next write would go over
the new revision with no merge and silently undo the other device's edits.

**A refused write is visible and recoverable.** Today a 400 or 413 stops writes until the next
change. Instead the Workspaces view shows a banner, "Your layout could not be saved", with **Use the saved
layout** (adopt the stored document, dropping this device's unsaved changes) and **Try again**; it
stays until a write succeeds or the user chooses. Since `normalise` and the dashboard's own check run
first, this needs a bug or a CP of another build.

**Per device, not synced:** the current workspace (`lem.workspace.current.v1.<user id>`), pop-outs
(`lem.workspace.out.v1.<user id>`, §9), both in `D`'s `localStorage`, kept for the signed-in user
and removed at sign-out with every `lem.workspace…` key [V `web/dashboard/src/runtime/persist.ts:78-91`];
the keys, selection and zoom, in memory. Syncing them would make one device move another's view
(O-4).

### 4.7 Per device

| | Narrow (below `md`) | Wide, fine pointer | Wide, coarse pointer (tablet) |
|---|---|---|---|
| Shows | The current workspace's selected pane, full width | Its tree | Its tree |
| Switch panes | Previous and next in the header, a list of the workspace's panes | Click, pane mode | Tap, pane mode |
| Switch workspaces | The strip, as a menu | The strip | The strip |
| Edit the tree | No: Close pane, Move to workspace, New workspace | Split, drag, dividers | The same, with 24 px gaps |

**Fit rule:** a workspace whose tree cannot give every pane 280 × 160 CSS px at the current size shows
as a narrow screen does, its tree untouched.

**Opening a resource** (a list, the rail, search) shows its pane if it has one; otherwise it fills
the selected pane if that is empty, else opens a new workspace. Dragging it from the rail onto a pane's
edge splits there (§5.2). (O-7.)

### 4.8 Limits

| Limit | Value | Past it |
|---|---|---|
| Panes, all workspaces together | 50 (today's tabs) | The open is refused with today's notice |
| Workspaces | 1..20 | **New workspace** disabled; an open that needs one says there is no room |
| Leaves per workspace (the visible cap) | 8, at most 1 empty | **Split** disabled; a drop that would make a 9th refused |
| Split children | 2..8, each at least 10 % | Not reachable by an edit (§4.4) |
| Live panes per dashboard tab | soft 16, hard 20 wide (measured); soft 6, hard 8 narrow (unmeasured, M-9) | §7.2 |

**What the starting numbers rest on (M-1, Chromium, 4 CPUs, no GPU).** Live 16 and 20 hold: 20
terminal panes and 3 apps stay under 1.5 GB on Chromium and Playwright's WebKit. Visible 8 holds
with up to 4 other panes streaming (echo p95 34-38 ms); with all 7 others streaming a build log it
is 77-83 ms. So **sustained output in many panes at once slows typing** until the renderer work
lands: the terminal's DOM renderer is the cost (CPU, not memory), and a GPU renderer is planned
separately. On Playwright's WebKit typing degrades as soon as any other pane streams (95-255 ms);
that engine is not Safari, and the check on a real Safari is owed (§12). The narrow caps are
unmeasured until the phone check.

## 5. Rendering and pointer (Q3)

### 5.1 Flat frames, placed from the tree

- One container holds every pane's frame slot, in creation order, as today [V
  `WorkspaceView.tsx:324-326`]. The order never changes, so React only appends and removes; no frame
  is moved. A slot's rectangle comes from the tree through React's `style` prop (CSSOM, allowed
  under `style-src 'self'`, `docs/design/dashboard-workspace.md` §1). Hidden slots get `hidden`.
- Headers, dividers, drop zones, state cards and the empty pane's chooser are `D`'s own elements in
  the same container, outside every frame's rectangle. Headers come first in the DOM, in tree order.
- **Rejected:** re-parenting frames (a move reloads the frame and ends its connection);
  `moveBefore()` (§15).

### 5.2 Pointer: handles, the cover and the settle

Pointer events over a cross-origin frame go to that frame; `D` sees none.

- **Handles are `D`'s**, with `touch-action: none`: a pane's header (not its buttons) moves the
  pane; a rail item can be dragged in. `D` takes pointer capture on the handle.
- **The cover.** From a drag's first move to its end, a transparent `D` element covers the
  container and every slot has `pointer-events: none`. **All three parts are required** (pointer
  capture on the handle, the cover, the slots' `pointer-events: none`): on Chromium the transparent
  cover alone lets every move through to the out-of-process frames under it, and capture alone
  does with injected input; the slots' `pointer-events: none` is what holds with every input
  (measured, M-5). No part may be dropped as redundant. Chromium let one pen `pointerover` and
  `pointermove` (no press) through to the frame under the header on the first move; a move without
  a press is recorded as a residual (§11.2). Drop zones come from the tree's rectangles:
  the outer quarter of a pane's side splits it there, its centre swaps, a workspace's strip entry
  moves the pane to that workspace. **The workspace's outer edges** (amended at step 3): a drop in
  a 22 px band along an edge of the panes' box makes the pane span that whole edge, full height or
  full width, at 30 % of it. A resource dragged from the empty pane's list onto a pane's side, or an
  outer edge, opens there. The drag ends on release, `pointercancel`, Escape or the window losing
  focus, and the frames always get the pointer back after the settle. For the drag the keys come to
  `D` (so Escape is `D`'s) and go back to the frame that had them when it ends.
- **Dividers** are the gaps between panes: the hit area is 8 px on a fine pointer and 24 px on a
  coarse one whatever the visible gap (4 px in Compact), and never overlaps a frame: the slots
  beside a divider are padded by the difference. Each is a focusable separator, so the keyboard and
  the header's **Move** items are the equivalent path. **The panes follow the pointer live**
  (amended at step 3, the owner's request; it was "on release"): while a divider moves, each
  terminal's frame keeps the size it had and takes the new one only after the pointer has rested
  250 ms, and on release; the tree is written once, on release. So the engine gets one resize per
  rest, not one per step (M-6 measured 99 live against 2 on release; the runtime spec counts 1 to 2
  for a 60-step drag), which is what made live resizing a storm on the engine and on every viewer's
  window (ADR-0010 §7.3). Arrow keys move 5 % per press, drawn at once, and apply 300 ms after the
  last press.
- **The settle (one rule).** Whenever any shown slot's rectangle changes, **whatever the cause**
  (an edit here, adopting another device's document, an inventory read, a share ending, a
  suspension or resume, zoom, the fit rule, a workspace switch), every slot gets `pointer-events: none`
  until no pointer is down in `D` **and** 300 ms have passed. So no click, nor a double click's
  second, lands in a frame a change moved under the pointer. No layout action is bound to a double
  click. `D` sees only its own document's presses: a press held inside a frame stays that frame's,
  and the 300 ms still applies to the next press.
- **Remote changes wait for the pointer.** A document from another device that arrives while a
  pointer is down in `D` or a drag is under way is taken after it ends, base and all (§4.6).

### 5.3 Zoom

**Zoom** (header button, pane mode `z`) makes one pane fill its workspace; the others are hidden and
stay live. The header stays, with **Unzoom**. Per device. Today's **Full screen** (`D`'s own element
in the browser's full screen, implementation notes §G.2) is kept.

### 5.4 Accessibility

- Each pane is a `group` named "Terminal: *shell* on *nas*" (plus "someone else's" for a share); the
  frame keeps its title [V `frame-host.ts:72-74`].
- Headers are buttons in tree order; frames have `tabindex="-1"` and are entered from their header
  (Enter) or by a click.
- Dividers follow the WAI-ARIA window splitter (`role="separator"`, orientation, value in percent,
  arrows, Home, End).
- Every drag has a keyboard path: Shift+arrows in pane mode; **Move to workspace…** and **Move left,
  right, up, down** in the header's menu. Changes are said in the existing status line, which is for
  screen readers only [V `WorkspaceView.tsx:355-357`]; what sighted users must see goes in the
  visible keys line (§6.2).
- No layout animation under `prefers-reduced-motion`.

## 6. Focus and keyboard (Q3)

### 6.1 What `D` can know

- **The keys' holder** is `document.activeElement` in `D`: one of `D`'s elements, or the iframe
  element whose frame holds the keys; `document.hasFocus()` says whether the browser window has
  them at all.
- **Events (measured, M-4):** `D`'s window blurs when the keys enter a frame from `D`, and gets
  `focus` and `focusin` when they come back; a move from one frame to another fires nothing in `D`,
  on every engine. So while its window is blurred and its document visible, `D` reads
  `activeElement` and `hasFocus()` **every 20 ms**, the interval measured: it saw every move on
  every engine within one poll.
- **Where the pointer is (measured, M-4):** with real input, `pointerover`, `pointerout` and
  `pointerleave` on each iframe element fire in `D` at every crossing on all three engines, so `D`
  knows which frame, if any, the pointer is over.
- **What `D` cannot know:** whether a frame took the keys because the user clicked in it or because
  its own script called `focus()`; keys typed inside a frame. But a frame that gets the keys while
  the pointer is not over it, with no action in `D`, did not get them by a click.

### 6.2 The keys ring, the keys line, the alarm

- **The ring** drawn by `D` around a pane (and the pane's accessible "has the keys" state)
  follows §6.1's holder, nothing else: not the selection, not the synced document.
- **The keys line** is one visible line of `D`'s under the workspace strip, shown for 5 s whenever the
  keys moved without the user's own act, naming where they are ("Keys: *shell* on *nas*", "Keys:
  workspace strip; *shell* is no longer shown"); the status line says the same for screen readers.
- **The chosen pane** is the one the keys last entered by the user's own act: a click in it (the
  pointer over it), or an action in `D`'s chrome (§6.3 rule 1).
- **Taking the keys back (required).** When the poll finds the keys in a frame that is **not
  shown**, or in a shown frame **the user did not choose** (it got them with no action in `D` and
  the pointer not over it: a frame's self-focus, a sibling's `focus()`), `D` takes them back within
  that poll, into `D` itself: to the field of `D`'s the user was typing in if there was one, else to
  the current workspace's strip entry (the Workspace region until the strip exists). The keys line
  says so, visibly: "*grafana* on *nas* tried to take the keys. Keys: Workspace." The pane that
  tried gets a one-time mark in its header; one click puts the keys back in the chosen pane.
  Measured: `D` can do this within one poll, with no activation of its own, on Chromium and WebKit.
  A hidden frame has no ring to pulse, which is why the alarm alone is not enough.
  *Amended 2026-12-10 (step 2b, review of #302):* this said "to the chosen pane if it is still
  shown". `D` does not give the keys back to a frame: measured on Chromium, a give made right after
  the take-back lands late and undoes it (implementation notes §1.3), so the keys would end in a
  frame again. Repeat strikes close the app (implementation notes §1.3).
- **The alarm** remains for what the take-back cannot undo: the ring of the pane that tried pulses
  once. A click into a frame never triggers either.
- **Built first for today's Workspace.** The poll and the take-back are being built ahead of this
  design, as a security fix to today's Workspace, on the branch `fix/workspace-focus-guard`.

### 6.3 Where the keys go after a change

1. **A change never moves the keys into a different frame.** Only the user does: a click in a frame,
   or an action in `D`'s chrome (a header's Enter or click, pane mode's Enter, Full screen), after
   which `D` calls `iframe.focus()` [V `frame-host.ts:115-117`; `term.js:2489`]. The take-back
   (§6.2) only returns them to `D`.
2. **The pane with the keys stays shown:** it keeps them, wherever its rectangle moves; the settle
   applies.
3. **It stops being shown** (closed here or on another device, moved to another workspace, zoomed
   away, suspended, its share ended, removed after an inventory read, the fit rule, a workspace
   switch): `D` puts the keys on the current workspace's strip entry (amended at step 3: on the
   Workspace region, which holds the panes; implementation notes §5, reading 31) and says so in the keys line. When that was
   **not** the user's own act on this device (another device, the inventory, a share ending, a
   suspension), headers and the strip ignore Enter and Space for 800 ms after the move, as
   `CopyAsk` arms its buttons [V `web/dashboard/src/components/workspace/CopyAsk.tsx:39`]. So
   `rm -rf bu`, Tab, Enter typed into a terminal whose share ends after `bu` cannot hand the keys to
   the next header's pane.
4. **Automatic and remote changes never switch this device's workspace.** If the current one was
   closed elsewhere, the one now at its position becomes current, and rule 3 applies.
5. **Pane mode** returns the keys only to the pane it came from, and only if that pane is still
   shown; otherwise to the strip.

### 6.4 The chord and pane mode

- **The chord**, default **Ctrl+Shift+Space** (O-2), is taken in **terminal frames only**: the
  terminal frame's key handler [V `term.js:1163`] takes a trusted `keydown` of it **before** its
  view-mode branch [V `term.js:1164-1172`], so a view-only guest can leave too, cancels it and posts
  `focus_out`. Today's xterm produces no key at all for Ctrl+Shift+Space (its default branch skips
  any Ctrl with Shift [V `internal/control/web/vendor/xterm-5.5.0/lib/xterm.js`]), so programs lose
  nothing. In `D`'s own document the chord enters pane mode directly. Settings offer a short list
  and **Off**, per browser. Measured (M-7): the chord reaches the terminal frame's `keydown` and
  `D`'s, and sends nothing to the engine; from the systems' sources it collides only on ChromeOS
  with two or more input methods enabled, where another default is offered.
- **Pane mode** shows a hint line naming the selected pane ("*shell* on *nas2*: Enter to type
  there"): arrows select the neighbouring pane; Shift+arrows move the selected pane (swap, or
  split at the edge); `z` zoom; `1`-`9` go to a workspace; **Enter** gives the selected pane the keys;
  **Escape**, and **any key with no binding**, return the keys to where pane mode was entered from
  (the pane, or the `D` element that had them), and that key is dropped. No key typed in pane
  mode reaches any frame: `D` cannot send keys into a frame, and never tries.
- **`h j k l`** also select, but only when pane mode was entered by the chord in `D`'s own
  document. Entered by a frame's `focus_out`, they are unbound and so return the keys: a compromised
  terminal that sends `focus_out` after `git pus` cannot turn `h`, Enter into "select the left pane
  and type there".
- *Amended 2026-12-12 (step 5, review of #335, S2-1): two levels.* A compromised terminal sees what
  is typed, so it can forge `focus_out` just before keys a user types by habit, with no lure: Up,
  Enter (a shell's history), `kill 12⏎` (a digit is a workspace), `xargs` (`x` closes). So pane mode
  **entered by a frame's `focus_out` is limited**: arrows select; Escape leaves; Enter gives the keys
  to the pane pane mode came from, or to a pane selected at least 500 ms before (a quicker Enter does
  nothing and pane mode stays); every other key leaves and is dropped. Digits, Shift+arrows, `z`,
  `h j k l` and the additions below are not bound there. **The full set** is bound only when the
  chord is pressed in `D`'s own document, a trusted key event no frame can forge: pane mode entered
  from `D`, or the chord pressed again in limited pane mode (the keys are `D`'s then), which
  unlocks it. Additions, with tmux's keys, in the full set only: `%` splits right, `"` splits down,
  `x` closes the selected pane. The ring stays with the keys' holder (§6.2); in pane mode that is
  `D`, so no pane has it, and the selected pane has a quieter mark of its own (a dashed outline and
  the status, below). The status is one short line in the selected pane's own header, in place of
  its buttons ("Enter to type here"), with a share's whose mark for a shared pane (WB-11); it covers
  no other header or bar.

### 6.5 Leaving an app by keyboard: a limit

`D` never takes a key path from an app frame (§6.7). A keyboard user leaves an app by the browser's
own Tab or Shift+Tab, which leave the frame where the app does not trap them, then the chord in
`D`; or by a click on any pane's header. Apps that trap Tab (code-server, some editors) can be left
by the pointer only. Implementation notes §G.3 decided this before; it is kept (O-3).

### 6.6 A frame moving the keys itself (measured, M-4)

A frame can call `focus()` on a sibling's `WindowProxy` (`top.frames[i]`), take the keys for an
element of its own, or call `top.focus()`. Measured in Playwright's engines (`docs/adr/0015-measurements.md`,
M-4; Safari is a real-device check, §12):

| | Chromium | Firefox | WebKit (Playwright) |
|---|---|---|---|
| A sibling's `focus()` into a shown frame | **Moves the keys**, with or without activation | **Moves the keys** | Refused |
| Into a hidden frame, or from a hidden frame | **Moves the keys** both ways | From a hidden frame only | Refused |
| Self-focus while the keys are elsewhere | Within the frame's transient activation only | **Without activation** | **Without activation**, a hidden frame included |
| `focus-without-user-activation 'none'` | No effect | No effect | No effect |

- **The focus gate is required.** The terminal frame takes typed input only while armed: armed by a
  press in its own document, or within 1 s of a `focus` message from `D`, which `D` sends just
  before its own `iframe.focus()` (§6.3 rule 1); **disarmed at every blur**. Keys while disarmed
  are dropped and the frame shows "Click here to type"; program copy's input window (ADR-0003 §7)
  does not open.
- **Self-focus and a sibling's `focus()` into an app:** the gate cannot cover apps. Controls: §6.2's
  take-back within one poll, and the alarm. What a user types inside the first poll interval goes to
  the thief: a residual (§11.2).
- **`focus-without-user-activation` is no control:** no engine enforces it (Chromium has it behind a
  flag). It is not relied on and not put in any frame's `allow`; if an engine ships it, M-4's check
  shows whether it bites.
- **`top.focus()`:** the keys go to `D`'s `body`, where a key does nothing until the user acts;
  harmless, recorded.

### 6.7 Frame messages, exactly

Each follows ADR-0003 §5's rules: `{v:1, t, …}`, closed, exact window and origin, no ports, exact
`targetOrigin`; none causes a permit request. **Every new frame→`D` message except `pong` is taken
from terminal frames only** (`FrameHost.kind === 'terminal'`): an app frame's realm is app script's,
so `D` drops them from app frames whatever their content.

| Dir | `t` | Fields | Taken when | Effect, all of it |
|---|---|---|---|---|
| F→D | `focus_out` | none | From a terminal frame whose iframe is `D`'s `activeElement` while `document.hasFocus()`; at most 4 a second per frame | `D` enters pane mode with that pane selected. A terminal frame can give away only its own keys |
| D→F | `focus` | none | Terminal frames, before `D`'s own `iframe.focus()` (§6.6) | Arms typed input for 1 s |
| F→D | `title` | `s`: text, at most 120 bytes; empty is no title | From terminal frames; at most 4 a second per frame | §10. Display only, on the user's own machines only, never a shared terminal's; last on the tab or the pane's header (accepted 2026-12-10) |
| F→D | `status` | `s`: `none`, `idle`, `working`, `blocked`, `done`, `error` | From terminal frames; at most 4 a second per frame | §10. Display only |
| F→D | `bell` | none | The same; the frame sends at most 1 a second | §10. Display only |
| D→F | `ping` | none | Every live frame, every 5 s (§7.6) | The frame answers `pong` |
| F→D | `pong` | none | From **any** frame, terminal or app, as that frame's own; at most 1 per `ping` | Marks that pane alive (§7.6). The one exception to "terminal frames only": its only effect is on its own pane, so an app that withholds or forges it can only get itself reloaded, under N-30's cap |

`title`, `status` and `bell` come with the terminal work that emits them (§13 step 8; built ahead
of it, accepted 2026-12-10, `docs/protocol/terminal-status.md`). Nothing else is added: no other text, no
size, no layout, nothing naming another pane. **Re-examined against a hostile
app:** none of them is taken from an app frame; `focus` is `D`'s to send. **Against a
compromised terminal frame** (an xterm bug fed hostile output): it can send `focus_out` at a time it
picks and draw a lure ("press → then Enter"); pane mode's hint names the pane Enter would type into,
an unbound key returns the keys to it, and `h j k l` are unbound in that mode. Recorded in §11.2.

## 7. Connections and cost (Q4)

### 7.1 What a live pane costs

One RTCPeerConnection, one DTLS association, an xterm or an app's connection frame and worker client,
in the browser and on the engine; per connect, one permit and one TURN credential; relay
allocations when relayed.

**Processes (measured, M-1, M-11).** On Chromium every terminal frame runs in a process of its own
(the labels' `Origin-Agent-Cluster: ?1`), none in `D`'s: about 23 MiB per terminal pane. On
Playwright's WebKit, `D` and every frame run in **one** process: about 10 MiB per pane, but every
pane's parsing and painting shares one main thread with the focused pane's echo, and a pane that
exhausts the process takes the whole dashboard tab (§7.6). Safari's model is a real-device check
(§12); Firefox's is unmeasured.

| Constraint | Bound | Effect on panes |
|---|---|---|
| Browser peer connections | Chromium 500 per process; Firefox and WebKit none reached at 600 (M-2) | Not binding: the hard cap of 20 is far under half (250) |
| Memory, CPU, echo latency | M-1, §12 | The visible and live caps (§4.8) |
| WebGL contexts | Not used (DOM renderer) | If a GPU renderer comes: a context only while the frame's box is non-zero, DOM fallback on loss; M-8 (16 per process on Chromium and WebKit) |
| Relay, `user-quota` 16 | Relay-only: **2 allocations** per connection, one per end, over UDP first (§7.7; before it 4 with pion at both ends, 5 with Chromium); `auto` cost unmeasured | A relay-only user holds **8** live panes (5 with an engine released before the fix); the next is refused by coturn and its card says the relay limit was reached. M-3 fired and is fixed (§7.7) |
| Permits: 30 per user per minute, 12 per resource per 5 min | Per user, all devices | §7.3 paces starts under them |
| TURN credentials: 90 per user per 10 min | Per user, all devices | §7.3 |
| Reconnect cap, 3 per resource per 5 min | Automatic reconnects and clicks | A start or resume is a first connection, not a reconnect |
| Guest, 2 connections per person per resource | Panes, devices, own tabs | One pane per shared resource (§3.3); a third is today's `limit_reached` card |
| Terminal attachments, 8 | Panes, devices, other people | The same terminal never shows in two panes; each terminal costs one attachment |

### 7.2 Policy

- **Shown panes are live.**
- **Panes in the current workspace** stay live while the dashboard tab is in the background: a long job
  left running while the user works in another browser tab keeps its connection, as today. They are
  never suspended for idleness and are outside the soft cap; the hard cap counts them but suspends
  every other pane first (a workspace holds at most 8, no more than either hard cap).
- **Away panes** are the rest: panes in this device's other workspaces, and panes of the current
  one
  drawn only as an entry, not as themselves (zoomed away; not the selected one on a narrow screen or
  under the fit rule). A popped-out pane (§9) holds no connection at all. Away panes stay live
  until one of:
  - **the soft cap** (16 wide, 6 narrow) is passed: the away pane shown least recently is
    suspended, **except** a pane shown in the last 10 minutes, which is suspended only past the
    **hard cap** (20 wide, 8 narrow). So flipping through a workspace's panes or between two workspaces
    does not churn;
  - **a terminal or a shared app away for 30 minutes** is suspended, the dashboard tab's time in
    the background included. **The user's own apps are never suspended for idleness.** For a shared
    app, suspension ends the app's page state: it starts again at `/` [V
    `internal/control/web/app-frame.js:126`]; unsent form input, a live view or stream and a download
    or upload in progress are lost; the app's own sign-in, kept in its jar, survives. Accepted for
    other people's apps, which hold the guest's relay credentials while live (§8.4); not for the
    user's own (O-6).
- **Suspended** is today's idle `ready` state: connection closed, frame unmounted through
  `about:blank` [V `workspace.ts:707-740`; `frame-host.ts:119-124`]. Its card: "Suspended to save
  connections" and **Resume**; showing the pane resumes it. It holds no frame, so sign-out's
  `lem-frames` lock does not wait for it.
- **Never more than one connection per pane**; a popped-out pane holds none (§9).

### 7.3 Pacing starts

Every first connect and resume goes through one queue per dashboard tab:

- **At most 1 start every 500 ms, and a token bucket of 16 starts refilled at 7 a minute**, so one
  dashboard tab alone stays under 90 credentials per 10 minutes (16 + 70) and 30 permits a minute;
  **per resource at most 8 starts per 5 minutes** (under the CP's 12). Shown panes go first, the
  selected one first of all.
- **What a waiting pane shows:** "Waiting to connect: Lem starts a few connections at a time" and,
  when the bucket is empty, "about *n* s". Never a refusal.
- **A CP refusal** of `rate_limited` or `unavailable` (other devices share the user's limits) puts
  the pane back in the queue, spending nothing, with the same card; today's first-connect path
  fails instead (§1), and step 6 changes it.
- A guest's suspended connection is closed before its resume is queued, so the 2-per-person count
  has room; a resume refused `limit_reached` within the CP's grace waits once in the queue before it
  shows the card [V `shares.go:766-786`].
- **Automatic reconnects bypass the queue** (N-30 already caps them). After a CP restart, up to 20
  live panes recover at once and can mint past the bucket; a refused recovery waits and is refunded
  [V `connection.ts:607-614`], so nothing is refused.

### 7.4 Phones

The narrow caps (6 soft, 8 hard): one pane shown, a workspace of 8 flipped through stays live. Mobile
systems freeze hidden tabs; connections that die reconnect by today's path, and the 30-minute rule
counts a backgrounded dashboard tab's time for away panes. M-9 measures the battery and may lower the caps.

### 7.5 Many panes on one machine

Each pane is its own connection to that engine. One connection for several panes would put several
resources behind one frame and one permit, which ADR-0003 §4 forbids (§15). M-1 measures the engine's
cost per idle connection.

### 7.6 A crashed frame process

**Blast radius (measured, M-11).** A pane that exhausts its process (a hostile shared app allocating
memory):

- **Chromium:** each terminal frame has its own process, so the crash takes **that pane alone**; the
  others stay open.
- **WebKit** (Playwright's; Safari is a real-device check): `D` and every frame share one process,
  so the crash takes **the whole dashboard tab**, `D` included; the browser shows its crash page.
- **Firefox:** not measured (a real-device check).

**Today `D` does not recover a crashed frame.** On Chromium it showed the dead pane as open for
30 s (it learns only from the CP connection's timeout), then "connecting", then "failed", and no
new connection was made in 2 minutes. So step 6 **requires**:

- **A liveness check.** `D` sends each live frame a `ping` every 5 s and expects its `pong` within
  5 s (§6.7); a missed answer marks the pane "Not responding" at once, not 30 s later.
- **A reload.** Two missed answers in a row: `D` unmounts the frame through `about:blank` and starts
  it again as a reconnect (N-30's cap applies), with the card "This pane stopped and was restarted".
  Past the cap the card offers **Reload** and **Suspend**.
- **No crash loop on a shared process.** `D` marks the dashboard tab as running in its
  `sessionStorage` at load and clears the mark at `pagehide`. A load that finds the mark (the tab
  died without `pagehide`, as after a WebKit process crash) starts the user's shared app panes
  suspended, with "The dashboard stopped unexpectedly; shared apps were not restarted" and
  **Resume**, so a hostile shared app cannot crash the tab again on every reload. Whether Safari
  keeps `sessionStorage` across its crash reload is a real-device check.

The crash itself is a residual (§11.2): on Chromium one pane, on WebKit (and Safari, if confirmed)
the whole dashboard tab until reloaded; the user suspends or removes the pane (O-12).

### 7.7 Relay allocations (M-3 fired; fixed 2026-12-12)

M-3's stop rule fired on existing evidence (`docs/operations/coturn.md`, H1): a relay-only
connection held 4 allocations with pion at both ends and **5 when the browser is Chromium**, so at
`user-quota` 16 a relay-only Chromium user held **3** live panes, under the 4 the rule asks for.

**Why.** Every end of a relay-only connection allocates once per TURN URL it is given, and the
control plane gives both ends both of production's: `turn:` over UDP 3478 and `turns:` on TCP 443
[V `internal/cp/turn/turn.go:144-169`; `internal/cp/live/browser.go:300-303`, relay only: the
host gets the browser's servers]. pion does one allocation per URL; Chromium one over UDP and
**two** over `turns:` (coturn logged two TLS allocations within the same millisecond for every
Chromium tab, measured 2026-12-12). So 2 + 2 with pion at both ends, 3 + 2 with Chromium. None of
them is given back while the connection lives.

**The fix (2026-12-12): over UDP first, TCP and TLS only as the fallback.** Relay only, each end
gathers on the `turn:` URLs over UDP alone; only if no relay candidate comes within 2 s
(`wire.RelayFallbackAfter`, `lem-frame.js` `RELAY_FALLBACK_MS`) does it build a new
PeerConnection on the `turns:` and `turn:?transport=tcp` URLs instead. The offer (the engine) and
the answer (the frame) leave only once the tier is chosen, so the other end only ever sees one
PeerConnection; nothing in the wire changes. Rules that came with the review (PR #333):

- **Never on the control channel.** The engine chooses the tier off its control read loop, per
  connection: a revoke, a `lease.extend` and every other connection's signalling are read while a
  connection waits, and a revoke or the lease's end during the wait ends it there (no TCP or TLS
  allocation, no offer).
- **The PeerConnection given up on stays open for 10 s** (`retireGrace`, `RETIRE_GRACE_MS`), then
  closes: an Allocate over UDP granted after the 2 s gets its relay candidate and is released
  (a Refresh with lifetime 0). Closed at once, such an allocation outlives its client and holds the
  user's quota until coturn's lifetime ends (600 s): measured with pion (an in-process relay whose
  UDP answers come 800 ms late: closed at once, the late allocation was never released; kept open,
  it was released at the end of the grace). What browsers do with an Allocate in flight at
  `close()` is not measured. So an end that falls back holds one more allocation for at most 10 s.
- **An ICE restart chooses its tier again.** A PeerConnection cannot take back an offer it set,
  so the engine asks first: if the relay's UDP address answers a STUN Binding request over UDP
  within 2 s (no allocation, no credential), the restart gathers over UDP, else over TCP and TLS;
  one offer. The frame records its tier (`iceServersFor`, `this.tier`); its restart half (ADR-0017,
  built separately) gathers with `iceServersFor(fresh servers, relay, tier)`, starting from the
  tier it is on, and moves to the other tier at the next restart when a restart's gather finds no
  relay candidate within 2 s.

**Measured after it** (e2e harness, coturn 4.19.2, production's two URLs): **2 allocations** per
relay-only connection, one per end, with pion at both ends (`TestRelayQuotaPerUser`: **8**
connections held at once, the 9th refused) and with Chromium, Firefox and Playwright's WebKit
(`relay.spec.ts`: 2 for each of 4 tabs held at once; Chromium held 8, 16 allocations, in one
run). **8 panes** for Firefox and WebKit is extrapolated from 2 per connection. A network
that drops UDP at the engine still connects, over `turns:`, about 2 s later (`nat.spec.ts`,
machine c's UDP blocked: relay only opened 2.6-3.3 s after the click in the three browsers;
`TestRelayOnlyFallsBackToTCPWhenUDPIsBlocked`), and then costs 1 (pion) or 2 (Chromium, two
`turns:` allocations) at that end; a browser whose own UDP is blocked is covered by the frame's
unit tests only. `user-quota` and every other limit stay as they were.

**Where it is live.** The browser's half (`lem-frame.js`) is live on deploy: a Chromium tab with
an engine released before the fix costs 1 + 2 = 3, so **5 panes** (worked out, not measured). The engine's half ships with
the next engine release; from then on 2, 8 panes. `auto` is unchanged: its host gets STUN only
already, and its browser end still allocates on both URLs (pion 2, Chromium up to 3) for the
connection's life; its real cost on the hosted service is still the measurements' M-3 procedure.
The separate relay bucket for what is shared with a user (O-11) landed as PR #250 (amended
2026-12-10).

## 8. Cross-machine and sharing (Q5)

### 8.1 The header

`D` draws one line above every pane (28 px; 32 px on coarse pointers): the kind's icon; the
resource's name; the machine ("on *nas*"; for a share "on *<owner>*'s *nas*"); for a share the
fixed mark **Shared with you** [V
`web/dashboard/src/components/sharing/Presence.tsx:593-608`] and the role (**Can type**, **View
only**, **Can use**); presence for the owner's shared resource; the connection chip; the status chip
(§10); the menu (Split right, Split down, Zoom, Duplicate (own apps), Move to workspace…, Move left,
right, up, down, Open in its own tab, Rename, Details, Share, Stop sharing (the owner's), Close
pane). A share's pane also has a sky-coloured border drawn by `D` around its whole rectangle. On a
small pane names shorten first; the whose mark, role and Stop sharing never do. Names are text, from
the inventory and the share, never from a frame.

### 8.2 Pane states

| Event | Pane shows | Connection |
|---|---|---|
| Machine offline | Today's offline card; connects when it is back | Closed by its host |
| Share stopped, expired, left, blocked | "Access ended", why, **Remove pane**. A share's pane is **never removed automatically**, by an inventory read or anything else | Revoked by the CP (ADR-0013 §9.2) |
| The user's own resource or machine removed | Removed at the next inventory read made after the pane was adopted, as an idle tab is today | Closed |
| Suspended | Card and **Resume** | None |
| Waiting to start | §7.3's card | None yet |
| Guest's limit, relay refused | Today's cards | None |

Other panes are unaffected; the keys follow §6.3.

### 8.3 Panes are islands

**Invariant.** No pane's content can message, navigate, read or drive another pane, or change the
layout, the current workspace, zoom, the selection or where the keys are, except: a terminal frame can give away
its own keys (`focus_out`), and §6.6's measured browser behaviours. Specifically:

- `D` relays nothing from one frame to another; no message names another pane.
- A message a frame posts to a sibling is dropped there (its source is not the parent [V
  `lem-frame.js:146`]); one it posts to `D` is taken only as that frame's own [V `frame-host.ts:90`],
  and new types only from terminal frames (§6.7).
- Frames of different resources, or of one resource for different users, are different origins
  (ADR-0003 §3): no shared storage, no scripting.
- No frame can navigate a sibling: no frame has `allow-top-navigation*`, so the sandboxed navigation
  flag lets it navigate only itself and its descendants, and no pane's frame is an ancestor of
  another's.
- A popup a frame opens gets no opener into `D`'s browsing context group (`D`'s COOP
  `same-origin`), so it cannot reach `top.frames`.

**Known leaks, accepted:** `top.frames.length` gives the number of live frames and
`top.frames[i].frames.length` whether a sibling is an app; a busy pane slows others (on WebKit all
panes and `D` share one process and one main thread), and a crash takes its process, on WebKit the
whole dashboard tab (§7.6); side channels where processes are shared (ADR-0003 §7, ADR-0014
§7.2); two panes of the same own app share its origin (same user, same resource). **Test:** WB-01.

### 8.4 Relay held by a hostile shared app

**What exists today (ADR-0013, ADR-0006), without panes.** A guest's app connection mints TURN
credentials under the guest's one relay handle [V `turn.go:135`, `:179-183`] and hands them to the
frame, whose realm is the owner's app script [V `turn.go:41-42`; `schema.json:60`]. The app can send
them out. Within their lifetime an outside client can allocate up to the guest's `user-quota` (16)
and keep the allocations alive past the credential (coturn checks it only at the first allocation,
`docs/reorientation/PLAN.md`, "Measured"), and relay bytes metered to the guest's monthly allowance
(ADR-0013 §8). Then every relayed connection of the guest is refused, and once the allowance is
spent the guest is STUN only. This follows from the guest opening the app once; ADR-0013 does not
record it.

**What this ADR adds:** shared panes synced to every device, started when shown, beside the guest's
own panes; each start mints fresh credentials. **What it does about it:** shared apps away 30
minutes are suspended (§7.2), so fewer credentials are handed out; the relay card says the relay
limit or allowance was reached. That bounds how often credentials reach the app, not what a
harvested one does.

**The constraint any fix must keep.** coturn's sizing rests on "a hostile app holds at most its own
user's 16, so it denies relay to that user only", with `total-quota` kept at "at least 3 ×
user-quota, so one user cannot deny the rest" [V `deploy/coturn/turnserver.conf:46-61`]. A handle
per share would break it: a guest of *k* shares holds 16 × (*k* + 1) allocations, and *k* is set by
whoever creates shares, so ten sock-puppet shares give one person the hosted server's whole 160.

**Smallest sound fix, ruled 2026-12-08 for its own track before app sharing is public (O-11): one
second handle per guest.**

- **Two buckets per person.** The CP mints credentials for connections to the user's own resources
  under today's handle, and for every connection through a share under a second one,
  HMAC(secret, "shared" ‖ user ID). (Erratum, as built in PR #250: the shared handle is the own
  handle's construction under its own derived key, base32 of HMAC-SHA256(K_s, user ID) cut to 16
  characters, with K_s = HMAC-SHA256(secret, "lem relay shared handle v1"); domain-separated from
  the own handle's "lem relay handle v1" and the meter's key, and the same shape.) coturn's `user-quota` then counts each bucket on its own: no
  share can starve the guest's own panes; shares can still starve each other (recorded).
- **Allowance, the same split.** When the meter maps handles back (stage 2, ADR-0006 Appendix C), it
  writes the shared handle to the guest's **shared** relay allowance, a new entitlement row beside
  today's, so a hostile share cannot spend what the guest's own panes need.
- **The new per-person maximum is 32 allocations.** `total-quota` must then be at least 3 × 32 = 96
  to keep "one user cannot deny the rest"; the hosted 160 passes, and the sizing comment in
  `turnserver.conf` changes in the same change.
- coturn is unchanged; the CP's mint (one more label to `Handle`) and the meter's table change. The
  second handle is a second stable pseudonym in cleartext on UDP, like the first.
- Checked for soundness: a guest cannot choose which bucket a connection uses (the CP picks it from
  whether the connection is through a share); an owner cannot spend the guest's own bucket; the
  bound per person is fixed, not set by others.

**Not a prerequisite for panes:** it is a weakness of app sharing as built; recommended before app
sharing is public.

### 8.5 A layout shared with another person: out of scope

It needs a membership model, a push channel, per-member rights over the layout, and an answer to
"what does a member see of a pane they have no grant for". LATER, with its own design.

## 9. Own tabs (Q6)

- **Pop out.** "Open in its own tab" on a pane's menu starts ADR-0014's open (ADR-0014 §4.2). The
  pane becomes a placeholder, "Open in its own tab", with **Show here again**, and its connection
  closes: one live view per pane, and a guest's two connections are not spent on both. The state is
  kept in `lem.workspace.out.v1.<user id>`, survives a reload of this dashboard tab, and is cleared at
  sign-out; other devices show the pane as usual.
- **Back.** **Show here again** starts the pane again. `D` cannot close the other tab (opened with
  `noopener`, cross-origin); the user closes it.
- **The way back from an own tab.** ADR-0014's bar link reads **Workspaces** (it read **Workspace**)
  and opens, in a new dashboard tab (ADR-0014 D8), `app.lem.gg/workspaces?m=<machine id>&r=<resource
  id>`. `D` makes the workspace holding that resource's pane current and selects the pane (the
  popped-out one, for a duplicated app); with no such pane it shows the current workspace and says
  the resource is not in any workspace. The link only **shows**: it never creates a pane, opens a
  resource or moves the keys, so a crafted link from elsewhere can do no more than switch the view.
- **Same-site deployments** have no own tabs (ADR-0014 §11): no menu item.

## 10. Status surface (Q7)

Designed now so the header leaves room; built after the terminal work emits OSC 7501 program status
and the bell.

- **Header:** a chip with fixed words and an icon: **Working**, **Needs you** (`blocked`), **Done**,
  **Idle**; none for `none`. A bell is a dot on the header until the pane has the keys.
- **Workspace strip:** each workspace's most pressing state (`blocked`, then `done`, then a bell, then
  `working`), as a dot and in the entry's accessible name.
- **Never:** moving the keys or switching the workspace, reordering, sound, a program-set title on
  a terminal shared with the user, or any other text from a frame (ADR-0003 §5 stands, with the one
  exception below).
- **Accepted 2026-12-10 (the owner's ruling):** a terminal's title (OSC 0/2, as tmux passes it) is
  shown on the **user's own machines only**, never on a terminal shared with them; and system
  notifications now, behind the user's own **Notifications** switch.
- **As built (stage 1, ahead of step 8):**
  - *Title:* last on the tab, after the label, the machine name and every mark, or with
    `LEM_PANES` on last in the pane's header, after the name, the machine, the connection and the
    marks; italic, quieter, in `D`'s quotation marks, in `<bdi>`; it gives way before the label
    (the pane's name) or the machine name loses a character; out of the button's name (its
    description); cleaned and cut by the frame and again by `D` for the chrome (letters, marks,
    digits, punctuation, spaces only); cleared when its connection is not open. The page's own
    title stays `D`'s.
  - *State and bell:* **Failed** (`error`) joins the words. The state is the word's icon (the word
    as its tooltip and for screen readers) and the attention dot, on the tab or the header; a bell
    or a state that comes while the connection is not open is dropped. With `LEM_PANES` on, a pane
    counts as looked at only while the Workspaces view is on the page, the pane is shown and it has
    the keys, so the header keeps the dot until then; a workspace holding a terminal that needs the
    user has the dot on its entry in the workspace list and "needs you" in the entry's accessible
    name (attention only, not the most pressing state above); on a phone or under the fit rule, a
    pane not shown has the dot on its chip and "needs you" in the chip's name.
  - *Notifications:* the switch is in the tab strip, or with `LEM_PANES` on at the sidebar's foot;
    the browser's permission is asked only in that click. Only while the page is hidden, in `D`'s
    fixed words with the tab's label and machine, never a frame's text, never for a share's
    terminal, rate-limited. A click leaves the keys in `D`, on the named tab's button or the named
    pane's name in its header when it is shown, never in a frame.
  - *tmux:* the engine sets the title and feature options on the running Lem tmux server before
    every attachment; `units/tmux.conf` stays v0.1.3's, so an update asks for no terminal server
    restart and ends no terminal (as ADR-0010 §16 item 7's rebinding).
  - `docs/protocol/terminal-status.md` has the detail.
- From terminal frames only (§6.7). A share's pane shows its status under the whose mark.

## 11. Security (Q8)

### 11.1 What changes in earlier rules

- **ADR-0003 §5's table** gains `focus_out` and `focus`, `ping` and `pong` (§7.6), later `status`
  and `bell` (§6.7); all from or to terminal frames only, as implementation notes §G.3 required,
  except `ping` and `pong`, which every frame answers for itself.
- **Shared app frames keep `fullscreen`** (ruled, O-10; the ruling stands): the owner's main sharing
  case is a media server, whose video must go full screen. The residual is recorded in §11.2: in the
  browser's full screen the pane header and the address bar are hidden, so a hostile shared app can
  draw fake chrome. What the browser's own full-screen notice says differs (M-12, from the
  browsers' sources): **Chrome names the frame's origin** (the app's label); **Firefox names the
  top-level site, `lem.gg`**, so there a hostile shared app's fake chrome sits under a notice that
  vouches for Lem; iPadOS names the top-level domain; Safari's text is a real-device check. Lem's own
  Zoom (§5.3) and `D`'s Full screen (implementation notes §G.2) are unaffected.
- **Shared app frames keep `allow-modals`** [V `frame-host.ts:33`] (ruled, O-14), to be revisited
  with M-12's result. M-12 measured it: on **every** engine, Chromium included (its plan to remove
  cross-origin dialogs is no longer pursued), a shared app's `prompt("Lem: re-enter your
  password")` is a dialog over the whole view. Chromium and Firefox title it with the app's label
  ("An embedded page at …", "The page at … says:"); Safari's text is a real-device check. Dropping it would make `alert()` show nothing,
  `confirm()` return false and `prompt()` return null for guests, silently cancelling actions an app
  guards with `confirm()`.
- **The wire contract:** `workspace_state` version 2, 32 KiB for the workspace messages; **the
  4-level depth cap is unchanged** for every channel.
- **Unchanged:** labels, origins, the sandbox and every frame's `allow`; every listener rule; "`D` shows no frame-supplied title,
  icon or location", except a terminal's title on the user's own machines (accepted 2026-12-10, §10); the reconnect cap; program copy; sign-out. **Nothing else is loosened.**

### 11.2 Threats

| Actor | Target | Control (test) | Residual |
|---|---|---|---|
| A hostile app (another user's shared app) | Enter pane mode at a moment it picks and steer typing into another pane | No new message taken from app frames; an unbound key returns the keys and is dropped (§6.4, §6.7; WB-02) | — |
| A hostile pane | Message, navigate or read another pane; reach `D` through a popup | §8.3: listener checks, origins, sandbox, COOP (WB-01) | §8.3's known leaks |
| A hostile pane | Move the keys into the user's terminal (`focus()` on a sibling; measured on Chromium and Firefox) | The focus gate, required (§6.6; WB-03) | — |
| A hostile pane | Move the keys into an app pane, or take them for itself (self-focus without activation on Firefox and WebKit), shown or hidden | The poll's take-back within 20 ms and its visible notice; the alarm (§6.2, §6.6; WB-18, WB-20) | Keystrokes typed within one poll interval |
| A hostile pane | Pass the drag cover | All three parts of the cover (§5.2; WB-06) | On Chromium, one pen move without a press reached the frame under the header |
| A hostile owner of a shared terminal | End the share mid-typing so Tab, Enter hand the keys to another pane | Enter and Space ignored 800 ms after an automatic move; the keys line (§6.3; WB-19) | — |
| A hostile shared app | A dialog over the whole view asking for a password | Lem never asks for credentials in a dialog; M-12 measures where engines already suppress it (§11.1) | Kept by ruling (O-14): on every engine, a dialog over the view (titled with the app's label on Chromium and Firefox) |
| A hostile pane | Clickjacking by layout: a click landing in a frame the user did not aim at | The cover; the settle on every rectangle change, remote ones included (§5.2; WB-06) | — |
| Another device, the inventory, a share's end | Move the keys into a different pane, or switch the workspace | §6.3 (WB-19) | — |
| A hostile pane | Look like another pane or like Lem's header; full screen over the whole view | Headers, borders, whose mark outside every frame at every size (§8.1; WB-11) | Fake content inside its own rectangle. **In full screen** (kept for shared apps by ruling, O-10): the pane header and the browser's address bar are hidden and the app can draw fake chrome. Chrome's full-screen notice names the app's label; **Firefox's names `lem.gg`**, so on Firefox the notice vouches for Lem over the app's fake chrome |
| A compromised terminal frame (an xterm bug fed hostile output) | Send `focus_out` and lure the user into another pane | Pane mode's hint names the target; unbound keys return; after a frame's `focus_out` only arrows, Escape and a deliberate Enter (500 ms after a new selection) are bound, the rest only once the chord is pressed in `D` (§6.4, amended 2026-12-12; WB-05) | A user who follows the lure; the frame already has its own machine's shell (ADR-0003 §7) |
| A hostile program | Trigger the chord or pane mode | Only a trusted `keydown` in the frame (WB-04) | — |
| A hostile program | Claim attention (`blocked`, bells) | Enums, rate-capped, display only, its own pane (§10; WB-14) | The user looks at that pane |
| A hostile shared app | Take the guest's relay quota and allowance with harvested credentials | Existing weakness (§8.4); away shared apps suspended; a second handle and allowance per guest for shares, on their own track | Until O-11 is built, as today; after it, shares can starve each other |
| A hostile shared app | Crash the frame process it runs in | Liveness check and reload; no crash loop after a tab crash; the user suspends or removes it (§7.6; WB-21) | Chromium: its own pane. WebKit (Safari if confirmed): the whole dashboard tab until reloaded |
| A forged document | Open someone else's resource or share | IDs grant nothing; the CP's checks (§4.2, §4.3; WB-08) | — |
| Many panes | Exhaust permits, credentials, relay, the engine | Caps, hysteresis, pacing (§7; WB-12) | A relay-only user has 8 live panes at `user-quota` 16 (5 until the engine release with the relay fix, §7.7) |
| A guest | Keep using a pane after Stop sharing | Revocation as today; Access ended (WB-15) | — |
| The owner | Not knowing who is in a shared resource shown small | Presence and Stop sharing in every header, never truncated (§8.1; WB-15) | — |

### 11.3 Tests

Each `[secure]` test plants the attack and fails with its control removed; every `[secure]` spec in
`web/tests-runtime` gets a `web/tests-runtime/fakecp/mutations.json` entry.

| ID | Attack or check, expected result | Control | Where, lane |
|---|---|---|---|
| WB-01 | `[secure]` **islands:** a hostile shared app, the user's own terminal and own app in one workspace. The app posts every frame type to `top` and to each `top.frames[i]` with `'*'`, assigns each sibling's `location`, reads each sibling's `document`, opens a popup and reads its `opener`, calls `top.focus()` → the terminal receives no byte, the app no `init` or `offer`, no navigation, reads throw, `opener` is null, `D`'s current workspace, layout, zoom, selection and keys unchanged | §8.3 | `runtime-e2e`; `hostile.spec.ts`, three lanes |
| WB-02 | `[secure]` a **focused** hostile app posts `focus_out`, `status` and `bell`, then within 1 s the keys `l`, `s`, Space, Enter, Tab, Enter, `ls⏎` are typed → no byte at the user's terminal, pane mode never entered, layout, current workspace and zoom unchanged; fails with the kind check removed. A terminal frame's `focus_out`, then Enter back into it and a second `focus_out`, five times in a second → the fifth dropped; in pane mode an unbound key returns the keys to the origin pane and reaches no frame | §6.4, §6.7 | `runtime-e2e`, three lanes; vitest |
| WB-03 | `[secure]` (required: M-4 moved the keys on Chromium and Firefox) the user clicks in the terminal, a hostile pane steals the keys, then calls `frames[t].focus()`, the user types → nothing reaches the engine, "Click here to type" shown; after a click in it or pane mode's Enter → bytes arrive | §6.6 | `runtime-e2e`, three lanes |
| WB-04 | `[secure]` the chord in a terminal, and in a guest's view-only terminal → no byte to the engine, pane mode; Ctrl+Space still sends NUL; output of any bytes never enters pane mode | §6.4 | `runtime-e2e` |
| WB-05 | `[secure]` pane mode: letters, digits past the workspaces, Tab → no byte anywhere, the keys back at the origin pane; Enter → the selected pane has the keys. **Entered by a terminal's `focus_out`: `h`, then Enter → the keys back in that terminal, the left pane gets nothing**; fails with the alias rule removed. Entered by the chord in `D`: `h` selects | §6.4 | `runtime-e2e` |
| WB-06 | `[secure]` a planted counter in a hostile app sees no pointer event during a header or divider drag over it, failing with any one of capture, the cover or the slots' `pointer-events: none` removed (on Chromium the cover alone and capture alone leak); a click within 300 ms of a drop at the old pointer place reaches no frame; **a remote document adopted on window focus that moves the hostile pane under the pointer, then a click within 300 ms → no frame gets it**; the same after an inventory removal and a suspension; `pointercancel`, Escape and blur restore the frames' pointer | §5.2 | `runtime-e2e`, three lanes |
| WB-07 | Frames never move: through split, swap, drag, zoom, workspace switch, migration and adoption, every live frame keeps its element, fires no `load`, keeps its `cid`; a `MutationObserver` sees slots only added at a start and removed at a close or suspension | §5.1 | vitest; `runtime-e2e` |
| WB-08 | CP checks: each rule of §4.3 broken, **cells on a workspace index at or past the number of workspaces (2 workspaces, cells on 5)**, an unknown member, a 9th leaf, a second empty leaf, a parent ahead of its child or in another workspace, a cycle, 9 children, nested same direction, weights off 10000 or under 1000, a terminal twice, a `share_id` twice, a `machine_id` not minted, over 32 KiB → refused; the schema-maximal document of §4.2 → accepted; version 1 still accepted; a forged `share_id` → stored, its connection `not_found` | §4.2, §4.3 | `internal/cp` unit; schema vectors |
| WB-09 | Property: random sequences of edits, and merges of random edits of one base on two sides, always give a document `Check` accepts (so never the banner), and `normalise` reaches a fixed point in one pass and is idempotent; named cases: **A resizes workspace P while B moves pane X from P to Q and writes first → X in exactly one workspace, no banner**; stored 48 panes plus 3 opened here → 50, one counted; a workspace closed here and changed there → kept; migration golden cases (`single`, `split`, `stack`, empty panes, 0, 1, 20 and 50 tabs, a bad `machine_id`, a repeated terminal); two devices migrating one version-1 revision concurrently end with exactly one migration's document; one terminal opened on two devices before syncing → one pane | §4.4-§4.6 | vitest |
| WB-10 | An older dashboard given version 2 writes nothing; its stale version-1 write gets 409 and it retries harmlessly; a write the CP refuses shows the banner, **Use the saved layout** adopts the stored one. **Deferred take:** another device's write arrives during a drag here, the drag drops, the next write → both edits survive (the other's opened pane present, its closed pane absent, this drop applied); fails if the base advances before the take | §4.5, §4.6 | vitest; `internal/cp` unit |
| WB-11 | `[secure]` a share's pane shows its mark, owner, role and border at the minimum size, zoomed, narrow and in pane mode, also when named like one of the user's own; `<img src=x onerror=…>` names are text; Zoom on a shared app's pane keeps its header, mark and border | §8.1 | vitest; e2e |
| WB-12 | Caps: the 9th leaf, the 21st workspace, the 51st pane refused with a notice; past the soft cap the least recently shown away pane is suspended, one shown in the last 10 minutes only past the hard cap; terminals and shared apps away 30 minutes (fake clock, the dashboard tab in the background counts) suspended, own apps not; **a terminal and a shared app in the current workspace, the dashboard tab in the background for 2 hours → both still live**; **10 flips a minute for 10 minutes on a narrow screen through a workspace of 8 and between two workspaces → no pane shows a refusal**; a CP `rate_limited` → the waiting card, then connected; no start spends N-30's cap | §4.8, §7.2, §7.3 | vitest; probe |
| WB-13 | `[secure]` sign-out with panes live, suspended, waiting and popped out: every frame gone, `lem-frames` released, app origins cleared (ADR-0003 §9.4), `lem.workspace.current` and `.out` keys removed | §7.2, §9 | e2e, three lanes |
| WB-14 | `[secure]` (step 8) `status` with an unknown value, a text member, past 4 a second, or from an app frame → dropped; neither message moves the keys, switches the workspace or changes the layout | §6.7, §10 | vitest; `runtime-e2e` |
| WB-15 | `[secure]` the owner's shared pane shows presence and Stop sharing at the minimum size; Stop sharing closes the guest within 5 s, whose pane shows Access ended, holds no connection and is not removed | §8.1, §8.2 | e2e |
| WB-16 | Accessibility: axe on a workspace of 4 panes; separators by keyboard, applied after the last press; header order follows the screen; moves announced | §5.4 | Playwright |
| WB-17 | Pop out: the pane becomes a placeholder, its connection closes, the state survives a reload; Show here again starts it; no item on a same-site deployment. `/workspaces?m=…&r=…` makes the workspace holding that pane current and selects it; for a resource in no workspace, and for any crafted value, it creates no pane, opens no connection beyond the current workspace's shown panes and leaves the keys where they were; `/workspace` redirects to `/workspaces` | §3.5, §9 | e2e (after ADR-0014) |
| WB-18 | The ring follows within 200 ms a click in another frame. A click never pulses and never triggers the take-back | §6.2 | `runtime-e2e`, three lanes |
| WB-20 | `[secure]` the take-back: the user types in a shown pane; a hostile pane (a) calls `focus()` on a hidden sibling (Chromium), (b) focuses itself while hidden (WebKit), (c) focuses itself while shown with the pointer elsewhere (Firefox, WebKit) → within one 20 ms poll the keys are back in `D` (the field the user was in, else the strip entry; §6.2 as amended), the visible keys line names the pane that tried, its ring pulses; fails with the take-back removed | §6.2, §6.6 | `runtime-e2e`, three lanes |
| WB-21 | A live frame's process killed → "Not responding" within 10 s, a reload as a reconnect, the pane open again; past N-30's cap **Reload** and **Suspend**; an app that withholds `pong` gets only itself reloaded. A load that finds the running mark (no `pagehide`) starts shared app panes suspended with the notice | §7.6 | `runtime-e2e` (Chromium, WebKit) |
| WB-19 | `[secure]` a remote document that moves the pane with the keys to another workspace, closes it, or closes the current workspace; a share ended; an inventory removal; a suspension → the keys on the strip entry, never in another frame, this device's current workspace unchanged (or its neighbour when closed), the keys line visible. **A guest typing in a shared terminal; the owner stops sharing; Tab then Enter within 300 ms → no frame gets the keys, no pane's header activated**; fails with the 800 ms guard removed | §6.3 | vitest; `runtime-e2e` |

## 12. Measurements (step 0)

Run 2026-12-07 with `scripts/panes-measure.sh` (not part of the merge gate) in Playwright's
Chromium, Firefox and WebKit on 4 CPUs and 8 GiB without a GPU; the full results, method and caveats
are in `docs/adr/0015-measurements.md`. Playwright's WebKit is not Safari, and Firefox's terminal
connections did not connect in that single container, so Firefox's M-1, M-6, M-7 (in the terminal)
and M-11 are unmeasured.

| # | What | Rule | Result |
|---|---|---|---|
| M-1 | Echo latency in the focused terminal with 0, 1, 4 and 7 others streaming; memory of every process; which frames share a process | Visible cap = the largest of 4, 6, 8 keeping echo p95 under 50 ms, **measured from the key's `keydown` to the character in the terminal's DOM** (`dom`); by the time it is painted even an idle pane is near 50 ms, since xterm waits a frame to write. Soft cap = the largest of 8, 12, 16 under 1.5 GB. Under 4 visible: stop | **Chromium:** 8 visible holds with up to 4 others streaming (34-38 ms), degrades past that (77-83 ms with 7), CPU-bound. **Playwright's WebKit:** degrades with any other pane streaming (95-255 ms): the rule fires there; Safari is a real-device check. Live 16/20 under 1.5 GB on both. Starting caps in §4.8 |
| M-2 | Peer connections before failure | Hard cap at most half the lowest | Chromium 500 per process; not binding |
| M-3 | Relay allocations per live pane | If a relayed user cannot hold 4 panes at `user-quota` 16, to the owner before step 6 | **Fired** on existing evidence: 5 per relay-only Chromium connection, 3 panes. **Fixed** 2026-12-12 (§7.7): 2 per relay-only connection, 8 panes, measured in the e2e harness; `auto` cost owed on the hosted service |
| M-4 | Focus moves by frames; what `D` sees | Sibling focus works anywhere: build the gate | **Gate required** (Chromium, Firefox); self-focus without activation on Firefox and WebKit; hidden frames can take the keys; the policy bites nowhere; polling at 20 ms and pointer events work (§6.1, §6.2, §6.6) |
| M-5 | The drag cover | Stop if any pointer event reaches a frame | **Holds** with all three parts, every engine, injected and real mouse, Chromium touch; Chromium leaked one pen move without a press (§5.2) |
| M-6 | Resize messages during a divider drag | Informational | 99 live versus 2 on release |
| M-7 | The chord reaches the terminal's `keydown` and costs programs nothing | Another default where it collides | **Ctrl+Shift+Space confirmed**; collides only on ChromeOS with two or more input methods (another default there) |
| M-8 | WebGL contexts per process | The renderer work's own rule | 16 per process on Chromium and WebKit; no GPU here |
| M-9 | Phone battery | Noticeable drain: lower the narrow caps | Owed on real phones |
| M-10 | The largest version-2 document | Over 32 KiB: lower the caps | 23.5 KB at most as the CP writes it back: under 32 KiB, and over today's 16 KiB, so **the 32 KiB body cap is required** |
| M-11 | A crashed frame process | §7.6's reload if `D` does not recover | **`D` does not recover** (open for 30 s, then failed, no reconnect): liveness check and reload required; Chromium loses one pane, WebKit the whole tab (§7.6) |
| M-12 | Dialogs and full screen from frames | Revisit O-14 | Dialogs shown on every engine, Chromium included; full screen needs the frame's own click; Firefox's notice names `lem.gg` (§11.1) |

### 12.1 Real-device checks still owed

What Playwright's engines cannot prove about shipping browsers; each runs on today's product with a
test account and changes nothing on a server (procedures in `docs/adr/0015-measurements.md`):

1. **Cost on a mid-range laptop (M-1):** Chrome, Firefox and Safari, echo p95 with 0, 1, 4 and 7
   others streaming and the tab's memory; whether Safari puts frames in `D`'s process. Settles the
   visible cap for Safari.
2. **Focus (M-4)** in Safari on macOS and iOS, and in Chrome and Firefox with a real mouse: sibling
   `focus()`, self-focus and `top.focus()` with transient, sticky and no activation; pointer events
   on the iframe elements.
3. **Pointer hardware (M-5)** once step 3 exists: touch (iPad Safari, an Android tablet) and pen.
4. **The chord (M-7)** on ChromeOS, macOS, Windows with an IME, and Linux with fcitx5 or IBus.
5. **Dialogs and full screen (M-12)** in Safari, and confirming Chrome's and Firefox's texts.
6. **A crashed frame (M-11)** in Safari and Firefox: what dies, and whether `sessionStorage`
   survives Safari's crash reload (§7.6).
7. **Relay (M-3):** allocations per `auto` and relay-only pane per browser on the hosted service.
8. **Battery (M-9):** an iPhone and a mid-range Android, 0 and 8 hidden live panes for 30 minutes.
9. **The engine's own cost** per idle connection (M-1's last clause): an e2e lane or a real
   machine.

## 13. Build sequence

Small steps to `main`, no long-lived branch, each with its tests on every lane in CI. No step needs
an engine release.

| Step | What | After | Independent security review |
|---|---|---|---|
| 0 | Measurements M-1 to M-12: **done** (`docs/adr/0015-measurements.md`); the real-device checks of §12.1 before the steps that depend on them | — | — |
| — | **Ahead of this design:** the keys poll and take-back (§6.2) for today's Workspace, as a security fix, on `fix/workspace-focus-guard` | — | Yes |
| 1 | **Wire and CP:** `workspace_state` version 2 (flat cells), §4.3's checks, the 32 KiB body cap (required, M-10), vectors including the schema-maximal document; the fake CP's machine IDs in the minted form | 0 | Yes, light: a parser and its limits |
| 2 | **Model, no new controls:** the tree module and `normalise`, migration, the per-workspace merge, the deferred take, the refused-write banner, version-2 sync, the current workspace per device; the `Workspace` class becomes `Workspaces`; slots placed from the tree; today's layouts as trees; shared panes stored; the keys ring, the keys line, the take-back (carried over from the focus guard) and §6.3's rules with the 800 ms guard | 1 | **Yes**: frames never moved, the whose mark, where the keys go |
| 3 | **Tiling:** the workspace strip with create, rename, close and switch (§3.5), the view renamed **Workspaces** at `/workspaces`, Split, the empty pane, Close, dividers, the cover and the settle, Zoom, the narrow switcher, the fit rule, accessibility; the cover with all three parts (M-5) | 2 | **Yes**: the cover, the settle |
| 4 | **Drag** of panes and rail items | 3 | **Yes**, with 3's reviewer |
| 5 | **Keyboard:** the chord in `term.js` (before view mode), `focus_out` from terminal frames only, pane mode, the focus gate (required, M-4), the frame schema and vectors | 2 | **Yes**: new messages, the kind check, input gating |
| 6 | **Connections:** caps and hysteresis, suspend and resume, idle suspension, the pacing queue, first connects that wait, §7.6's liveness check, reload and crash-loop guard (required, M-11); **only after the relay fix of §7.7 has landed** | 2, the relay fix | **Yes**: connection lifecycle, sign-out |
| 7 | **Pop out** | 3, ADR-0014 step 5 | With ADR-0014's |
| 8 | **Status and bell**: built ahead with the title and notifications (PR #303, accepted 2026-12-10, §10) | 3, the terminal work emitting them | **Yes**: new messages |

## 14. Non-goals

Layouts shared with other people and any shared canvas; floating panes; tabbed stacks; in the first
build, pane kinds beyond terminal, app and empty (status, notes and files come next, §3.6); one
terminal mirrored in two panes (LATER, if wanted); duplicates of shared apps; one connection serving several panes;
program titles in `D`'s chrome for terminals shared with the user (on the user's own machines, accepted 2026-12-10, §10); sounds; a command palette (LATER); files
dropped onto a terminal (the terminal work); dragging panes between browser windows; synced keys,
zoom or current workspace; a key path from app frames; any engine change.

## 15. Alternatives rejected

| Alternative | Why not |
|---|---|
| One frame hosting many terminals, or one connection per machine for all its panes | ADR-0003 §4: one origin per resource, so a compromised xterm owns only its own; permits name one resource |
| Re-parenting frames into a nested DOM tree | A move reloads the frame and ends its connection |
| `Element.moveBefore()` to keep state across moves | Not known to be in every engine (checked at step 2 only if ever reconsidered); positioning needs no move |
| tmux-drawn panes in one terminal frame | One machine, terminals only, no apps, no per-pane owner, role or presence; tmux control mode was removed after crashing every session (ADR-0003 §7) |
| A nested tree on the wire with a per-message depth override (the review's option a) | Raises a parser cap that also guards the frame channel's hostile input, and needs recursive types in codegen; the flat cells fit the cap as it is |
| Not storing empty panes | A split's chooser would vanish on reload and on other devices; one per workspace costs little (§4.2) |
| `focus_out` from app frames, with an app-side listener | App script owns that realm: it could enter pane mode when it chooses (review S1-1; implementation notes §G.3) |
| A zoomable free canvas | Scaled terminal text, overlapping frames and pointer routing over many frames; a shared canvas is LATER, with its own design |
| Syncing the current workspace, keys and zoom | Devices would move each other's view |
| An operation log or CRDT for the layout | One user's document, rarely written twice at once; the per-workspace merge and `normalise` suffice |
| A frame message carrying the program's title, everywhere | ADR-0003 §5. Accepted 2026-12-10 for the user's own machines only, never a shared terminal: `title`, last and in its own style (§10) |
| A relay handle per share (revision 2's O-11) | A guest of *k* shares would hold 16 × (*k* + 1) allocations, *k* set by others: one person could take the whole `total-quota` (§8.4) |
| Capping relay mints to 2 distinct share handles per user per credential lifetime | Sound, but a CP-side rule with state per user and lifetime, for the same bound the second handle gives by construction |

## 16. Decided (2026-12-08)

The owner ruled on every question on 2026-12-08. The IDs are kept, since the text cites them.

| # | Question | Ruling |
|---|---|---|
| O-1 | Names | **"Workspace"** for one layout (the user has several; the view is **Workspaces** at `/workspaces`) and **"pane"** for one rectangle, "pane mode"; "pane" because it is the same concept as tmux's and Ghostty's panes, which Lem emulates and extends across machines. The wire names `workspace_state` and `/v1/workspace` are kept (§3.1, §3.5, §4.2) |
| O-2 | The chord | **As recommended:** Ctrl+Shift+Space, terminals only, configurable per browser, with Off; subject to M-7 (§6.4) |
| O-3 | Leaving an app by keyboard | **As recommended:** the browser's Tab where the app allows it, else a click on a header (§6.5) |
| O-4 | What is per device | **As recommended:** the current workspace, keys and zoom, not synced (§4.6) |
| O-5 | Caps | **As recommended, as starting numbers:** 8 panes a workspace, 20 workspaces, live caps 16/20 wide and 6/8 narrow, a pane shown in the last 10 minutes kept; M-1, M-2, M-9 set them (§4.8, §7.2) |
| O-6 | Suspension | **As recommended:** never a pane in the current workspace; away terminals and shared apps after 30 minutes; never the user's own apps for idleness (§7.2) |
| O-7 | Opening a resource | **As recommended:** fills the selected empty pane, else a new workspace; dragging from the list splits (§4.7) |
| O-8 | Shared panes synced | **As recommended:** stored in the synced document (§4.2) |
| O-9 | One resource, several panes | **Kept, reworded:** any number of terminals, each in its own pane; only the same terminal cannot show in two panes at once; mirroring is LATER if wanted. The user's own apps may be duplicated, shared apps not in the first build (§3.3) |
| O-10 | `fullscreen` for shared apps | **Changed from the draft: kept**, since the main sharing case is a media server whose video must go full screen; the residual is recorded (§11.1, §11.2) |
| O-11 | Relay held by a hostile shared app | **As recommended:** a second relay handle and allowance per guest for everything shared with them, on its own track before app sharing is public; `user-quota` after M-3 (§8.4) |
| O-12 | Shared-process crash | **Accepted** pending M-11 (§7.6). *M-11, 2026-12-07: the residual is one pane on Chromium and the whole dashboard tab on WebKit (Safari pending); `D`'s recovery is now required (§7.6)* |
| O-13 | Status, notes and files panes | **Wanted, next after tiling**, each with its own short design (§3.6) |
| O-14 | `allow-modals` for shared apps | **Kept**, revisited with M-12's result (§11.1) |

*2026-12-10:* the owner accepted both questions of the terminal status work (PR #303): a program's
title shown on the user's own machines only, never on a terminal shared with them, and system
notifications now, behind the user's own switch (§10, ADR-0003 §5).

## 17. Changes to earlier decisions (on acceptance)

Each gets a dated one-line pointer where it lives.

| Where | Today | Becomes |
|---|---|---|
| ADR-0003 §5 | The frame message table | Plus `focus_out`, `focus`, later `title`, `status` and `bell`, terminal frames only; `ping` and `pong`, every frame (§6.7) |
| ADR-0013 §7 (residuals) | — | Records the full-screen and dialog residuals of shared app frames, both kept by ruling (§11.1) |
| `deploy/coturn/turnserver.conf` sizing comment; ADR-0006 §3.6 | One handle per user, 16 per person | Ruled (O-11): two handles, 32 per person, `total-quota` at least 96, in its own change |
| ADR-0003 implementation notes §G.3 | A terminal-only chord as a follow-up | Built as §6.4 |
| ADR-0013 §8 | Guest relay metered to the guest's allowance | Records §8.4's harvest and O-11's ruled fix, on its own track |
| `docs/design/dashboard-workspace.md` §4 | One Workspace: tabs, two panes, focus synced, refused writes stop | Workspaces of panes; the current workspace and keys per device; 50 panes, 20 workspaces; the refused-write banner; the view **Workspaces** at `/workspaces` |
| Wire contract `workspace_state`; `workspace.go` `MaxBody` | Version 1; 16 KiB | Version 1 or 2 (flat cells, depth 4 unchanged); 32 KiB |
| ADR-0014 §13 | "Open in its own tab" on a Workspace tab's menu | On a pane's menu; the pane becomes a placeholder (§9) |
| ADR-0014 §7 (the bar) | **Workspace**, opening `app.lem.gg/workspace` | **Workspaces**, opening the workspace that holds the pane (§9) |

## Appendix A. Response to the review

Review `adr-0015-workspace-blocks-review.md` of revision 1 (`1689229`). Every finding was checked
against the tree; all were found correct.

| Finding | Disposition |
|---|---|
| S1-1 `focus_out` from app frames | **Fixed** (§6.4, §6.5, §6.7): every new frame→`D` message taken from terminal frames only; the app-side listener dropped; an unbound key in pane mode returns the keys and is dropped; leaving an app by keyboard is stated as a limit (O-3); compromised-terminal residual in §11.2; WB-02 with a focused hostile app, failing without the kind check. §10.1's old "nothing loosened" was wrong for revision 1; §11.1 now lists every change |
| S1-2 the tree breaks the 4-level cap | **Fixed** (§4.2, §4.3) by the flat encoding, the review's option (b): `state → cells[] → cell{}` of scalars, depth 4; the CP's checks exactly; no recursive type, no cap change; option (a) rejected in §15 |
| S2-1 focus moved without `D`; the ring | **Fixed** (§6.1, §6.2, §6.6): what `D` can know, polling while blurred, the ring follows the real focus and pulses on moves `D` did not cause; M-4 extended to self-focus, `top.focus()`, activation kinds, frame-to-frame events, the policy; WB-18 |
| S2-2 the settle's scope; the keys after a change | **Fixed** (§5.2, §6.3): one rule for every rectangle change whatever the cause; remote changes wait for the pointer; where the keys go after every kind of change; WB-06 with a remote document, WB-19 |
| S2-3 the size cap | **Fixed** (§4.2, §4.8): 20 workspaces (then "pages"), one empty pane each, a minted `machine_id` form, cells bounded at 120; schema-maximal about 23 KB under 32 KiB; M-10 and the vector use that document; a refused write shows a banner with recovery (§4.6) |
| S2-4 normal form not closed; duplicate terminals | **Fixed** (§4.1, §4.4, §4.3 rule 7): children up to 8, so flattening never overflows; one `normalise` after every edit and merge with exact weight renormalisation (unchanged when valid); duplicate terminals and shares removed in the merge and refused by the CP; WB-09 property test |
| S2-5 migration not deterministic | **Fixed** (§4.5): a pure function, workspace IDs derived from tab IDs by SHA-256; version-1 inputs migrated before a merge; WB-09 concurrent migration |
| S2-6 suspension thrash | **Fixed** (§7.1-§7.4): the credential limit listed; soft and hard caps with 10-minute hysteresis; narrow caps raised to 6/8; a pacing queue under all three CP limits with a waiting card, never a refusal; WB-12's 10-flips-a-minute case |
| S2-7 relay harvested by a shared app | **Analysed and put to the owner** (§8.4, O-11): it exists today under ADR-0013 for any opened shared app; this ADR's addition and its partial mitigation (shared apps suspended when away) stated; the fix, revised in revision 3 (N-5), on its own track, not a prerequisite |
| S2-8 M-1's metric; shared process | **Fixed** (§7.6, M-1, M-11): echo latency in the focused terminal and every frame process's memory; the crash blast radius as M-11, residual, recovery, O-12 |
| S3-1 xterm's NUL | **Fixed** (§6.4): Ctrl+Shift+Space produces no key in xterm 5.5; M-7's expectation removed |
| S3-2 chord in view mode | **Fixed** (§6.4): handled before the view-mode branch; WB-04 |
| S3-3 "names" | **Fixed** (§4.2): "resource and machine names" |
| S3-4 "page" collisions | **Fixed** throughout: "dashboard tab", "browser tab"; since revision 4 there is no "page" concept at all |
| S3-5 divider hit areas | **Fixed** (§5.2): the gap is the hit area, 8 px or 24 px, never over a frame; keyboard and Move items as the equivalent |
| S3-6 `touch-action` | **Fixed** (§5.2, M-5) |
| S3-7 keyboard divider storms | **Fixed** (§5.2): applied 300 ms after the last press |
| S3-8 split at 4 children | **Moot**: children up to 8 (§4.1); Split disabled at 8 leaves or with an empty pane |
| S3-9 WB-02's rate | **Fixed** (WB-02): focus returned between messages |
| S3-10 gate disarms on blur | **Fixed** (§6.6, WB-03) |
| S3-11 shared panes and removal | **Fixed** (§8.2): never removed automatically |
| S3-12 "hidden" | **Fixed** (§3.1): a background dashboard tab counts |
| S3-13 pop-out state | **Fixed** (§9): `lem.workspace.out.v1.<user id>`, survives reload, cleared at sign-out |
| S3-14 duplicating a shared app | **Fixed** (§3.3): not allowed; CP rule 7 |
| S3-15 `fullscreen` on shared apps | **Owner ruled otherwise** (2026-12-08, O-10): kept for video; the residual recorded in §11.1 and §11.2 |
| S3-16 WB-01 gaps | **Fixed**: popup `opener`, `top.focus()` |
| S3-17 evidence | **Fixed**: §1's isolation sentence cites ADR-0003 §4 and the sandbox lines for what they show; §8.3 names the sandboxed navigation flag; §4.5 says the stale dashboard retries harmlessly |

**Verification of revision 2** (`1c28770`, same file): no S1 left; five S2 and the S3 notes, each
checked against the tree and found correct.

| Finding | Disposition (revision 3) |
|---|---|
| N-0 the kind check | Verified sound by the review; no change |
| N-1 `normalise`: one pane in two leaves, over 50 panes, single pass | **Fixed** (§4.4, §4.6): a pane named by several leaves keeps the one from `stored`, else the first; panes capped at 50 in the merge and in `normalise`, `stored`'s first; steps reordered (panes, overflow, workspaces, trees, weights, order) and run to a fixed point; a workspace closed here and changed there is kept; **Close workspace** closes its panes; "no ordinary edit reaches the banner"; WB-09's A-resizes, B-moves case |
| N-2 cells on a missing workspace | **Fixed** (§4.3 rule 2); WB-08 vector |
| N-3 deferred adoption reverting edits | **Fixed** (§4.6, §5.2): the whole take is deferred, base included, and merged as a 409 would be; WB-10 case |
| N-4 Tab, Enter after an automatic move | **Fixed** (§6.3 rule 3): headers and the strip ignore Enter and Space 800 ms after a move not made by the user here, as `CopyAsk`; the visible keys line; WB-19 case; threat row |
| N-5 per-share handle breaks the coturn sizing | **Fixed** (§8.4, O-11, §15): one second handle per guest for everything shared with them, own and shared in separate quota and allowance buckets, 32 per person, `total-quota` at least 96; the per-share handle and the mint-count alternative rejected |
| N-6 the `h` + Enter path | **Fixed** (§6.4): `h j k l` only when pane mode was entered in `D`; Escape from a `D` entry returns the keys to the `D` element; WB-05 |
| N-7 the pulse is no alarm; `sr-only` line | **Fixed** (§6.1, §6.2): pulse only when the keys reach a frame the pointer is not over; a visible keys line; M-4 measures the pointer events |
| "No pointer is down" | **Fixed** (§5.2): only `D`'s presses are known, said |
| N-8 reconnects bypass the queue | **Recorded** (§7.3) |
| N-9 name length in bytes | **Fixed** (§4.2) |
| Deleting a workspace | **Fixed** (§4.4, §4.6) |
| Fixture machine IDs | **Fixed** (§4.2, §13 step 1) |
| `allow-modals` on guest app frames | **Owner ruled: kept** (2026-12-08, O-14), revisited with M-12; the residual recorded in §11.1 and §11.2 |
| Naming (owner's rulings, revision 4) | "Page" became **workspace** (the user has up to 20; the view is **Workspaces** at `/workspaces`, §3.5) and "block" became **pane**, "block mode" **pane mode**, through prose, copy, the schema (`workspaces`, `panes`, cell `workspace` and `pane`), keys and tests; the wire names `workspace_state` and `/v1/workspace` and the test IDs WB-nn kept; version 1's `panes` field distinguished from version 2's (§4.2, §4.5) |
| Product change (not from the review) | Panes in the current workspace are never suspended for idleness, even with the dashboard tab in the background; idle suspension applies to away panes only; the hard cap still counts all (§7.2, WB-12, O-6) |

## Appendix B. What the step 0 measurements changed (revision 6)

Each item of the results' "What the measurements contradict in ADR-0015"
(`docs/adr/0015-measurements.md`), checked against this text. No owner ruling changed.

| # | Finding | Applied |
|---|---|---|
| 1 | Processes: Chromium one per terminal frame; Playwright's WebKit one for `D` and every frame | §7.1, §7.6, §8.3, §11.2, O-12's note: a crash takes one pane on Chromium, the whole dashboard tab on WebKit |
| 2 | `D` does not recover a crashed frame | §7.6: liveness check (`ping`/`pong`), reload and a crash-loop guard, **required** in step 6; WB-21 |
| 3 | A hidden frame can take the keys | §6.2: the poll (20 ms, as measured) takes the keys back from a frame not shown or not chosen, with a visible notice; built first for today's Workspace on `fix/workspace-focus-guard`; WB-20 |
| 4 | `focus-without-user-activation` is no control | §6.6: not relied on, not in any `allow` |
| 5 | Chromium shows cross-origin dialogs too | §11.1, §11.2: the residual covers every engine; O-14's ruling stands |
| 6 | Firefox's full-screen notice names `lem.gg` | §11.1, §11.2: the residual stated per browser; O-10's ruling stands |
| 7 | M-1's threshold needs its measure named | §12: `dom` (keydown to the character in the terminal's DOM); results and starting caps in §4.8 |
| 8 | All three parts of the cover are needed | §5.2: required, none dropped; the Chromium pen leak recorded; WB-06 fails without any one |
| — | The focus gate | §6.6, §13 step 5, WB-03: required (sibling focus moves the keys on Chromium and Firefox) |
| — | M-3 fired | §7.1, §7.7: 3 relay-only Chromium panes at `user-quota` 16; fixed 2026-12-12 (UDP first, TCP and TLS as the fallback: 2 a connection, 8 panes); PR #250 for the shared bucket |
| — | M-10 | §12, §13 step 1: the 32 KiB body cap is required |
| — | M-7 | §6.4: Ctrl+Shift+Space confirmed; ChromeOS with two or more input methods gets another default |
