# ADR-0015: Workspace blocks

- **Status:** **Proposed** 2026-12-07. Nothing is built. The build is gated on step 0's
  measurements (§11, §12).
- **Date:** 2026-12-07 · **Deciders:** project owner
- **Number:** ADR-0009 is the post-quantum draft (PR #169), ADR-0014 resources in their own tab;
  0015 is the next free number.
- **Scope:** the Workspace becomes a free-tiling layout of **blocks**: terminals and apps from any
  of the user's machines, and resources other users share with them, side by side in one browser
  tab, rearranged by dragging, resized by dividers, zoomed, and driven from the keyboard. One user's
  own layout, synced across their devices. A layout shared with another person is out of scope
  (§7.4).
- **Depends on:** ADR-0002 §9-§10 (connect, lease), N-30 (reconnect cap); ADR-0003 §4 (topology,
  sandbox, one origin per resource), §5 (messages, what `D` displays), §7 (residuals, program
  copy), §9.4 (sign-out); ADR-0006 §3.6 (relay quotas); ADR-0010 §2 items 5-6 (presence, consent),
  §7.3 (several people on one terminal); ADR-0013 §7.1 (guest labels), §8 (limits); ADR-0014
  (own tabs); `docs/design/dashboard-workspace.md` §4 (the Workspace as built).

Evidence marks: **[V path:line]** read in this tree at `0f050b4`; **[to measure]** a browser or
system behaviour this repository has not measured, each a step-0 measurement in §11 (M-n) with a
stop rule. Q1 to Q9 in headings are the design brief's questions; §15's O-n are for the owner.

## 1. Context

**What exists.**

- **Tabs and two panes.** The Workspace holds at most 50 tabs [V
  `web/dashboard/src/runtime/workspace-doc.ts:28`], each one resource with its own frame and
  connection; layouts are `single`, `split` and `stack`, so at most two frames show [V
  `web/dashboard/src/components/workspace/Panes.tsx:76-103`]. A narrow screen shows the focused
  pane only [V `web/dashboard/src/runtime/workspace.ts:153-156`, `:605-610`].
- **Frames are never moved.** One grid holds every frame slot in creation order, which never
  changes; a layout only changes each slot's grid classes, and a slot not shown gets `hidden` [V
  `web/dashboard/src/components/WorkspaceView.tsx:315-318`, `:324-326`, `:384-385`; `Panes.tsx:16-21`].
  A frame is mounted once [V `Panes.tsx:525-530`] and removed only on close, after `about:blank`
  [V `web/dashboard/src/runtime/frame-host.ts:119-124`].
- **Lazy connections.** A tab from the stored document comes idle and connects only when shown
  while the Workspace page is shown [V `workspace.ts:707-740`]; once framed, it stays live while
  hidden. A hidden terminal sends no resize: `term.js` ignores a zero-sized box [V
  `internal/control/web/term.js:1132`].
- **Isolation** (ADR-0003 §4, §5): one sandboxed frame per resource on its own origin, each with its
  own RTCPeerConnection, certificate and permit [V `frame-host.ts:31-34`]. `D`'s listener takes a
  message only from that frame's window and origin, in the schema, frame→`D` types only [V
  `frame-host.ts:41-51`, `:90`]; a frame acts only on its parent at `D`'s origin, and only when that
  parent is the top window [V `internal/control/web/lem-frame.js:116`, `:146`]. `D` shows no
  frame-supplied title, icon or location (ADR-0003 §5).
- **The document** is one per user, `GET`/`PUT /v1/workspace` with a revision; `v` is the constant
  1, two panes and a focus [V `internal/protocol/wire/schema.json:43-52`]; the CP checks the two
  panes [V `internal/cp/workspace/workspace.go:194-216`] and reads at most 16 KiB [V
  `workspace.go:46`]. A forged ID in it gains nothing: a connection is authorised when asked for [V
  `workspace.go:22-27`]. The dashboard decodes every answer with the schema [V
  `web/dashboard/src/api/client.ts:348-349`]. Conflicts merge tabs and take the arrangement whole
  from the side that changed it [V `workspace-doc.ts:81-102`]; `focus` is synced. No push.
- **Shared resources are not synced.** A guest tab is never written to the document: it has no way
  to say "through a share" [V `workspace.ts:316-328`, `:756`, `:797-799`].
- **Limits that bound live blocks:** reconnects 3 per resource per 5 minutes, in `D` [V
  `web/dashboard/src/runtime/reconnect.ts:21-22`]; CP permits 30 per user per minute and 12 per
  user and resource per 5 minutes [V `internal/cp/live/hub.go:115-117`]; a guest 2 connections per
  person per resource [V `internal/cp/live/shares.go:60-63`]; 8 attachments per terminal [V
  `internal/engine/resources/manager.go:81`]; TURN credentials 90 per user per 10 minutes [V
  `internal/cp/turn/turn.go:62`]; coturn `user-quota` 16 [V `deploy/coturn/turnserver.conf:56`],
  which is **3 to 4 relay-only connections per user** and about 8 `auto` ones (ADR-0006 §3.6 [V
  `docs/adr/0006-deployment-hosted-and-self-hosted.md:204`]).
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

1. **Model (Q1).** A Workspace has **pages**; a page is a **layout** of **blocks**; a block is a view
   of one resource (a terminal or an app, any machine, own or shared) or an **empty** block that
   chooses one. A terminal appears in at most one block per Workspace; an app may appear in
   several, each its own frame and connection. No other block kind in the first build (§3).
2. **Layout (Q2).** A split tree per page: rows and columns with integer weights, at most 8 blocks
   a page. No tabbed stacks inside a block, no floating blocks. Document version 2, migrated from
   version 1 in the dashboard; pages and trees sync; the current page, focus and zoom are per
   device. Conflicts merge per page (§4).
3. **Rendering (Q3).** Frames stay flat siblings in creation order, placed from the tree, never
   moved. Headers, dividers and drop zones are `D`'s; a transparent cover takes the pointer during a
   drag, and frames ignore the pointer until 300 ms after a pointer-driven layout change. One key
   chord, withheld from programs, hands the keys to `D`'s **block mode** (§5).
4. **Two new frame messages now** (`focus_out`, and `focus` only if M-4 shows a sibling can move
   focus), two later (`status`, `bell`), each with no text (§5.6, §9).
5. **Connections (Q4).** One connection per live block, as today. At most 16 live blocks per
   dashboard page (4 on a narrow screen); past it the least recently shown hidden block is
   **suspended** (frame unmounted, connection closed) and resumes when shown; a terminal hidden
   30 minutes is suspended; apps never by idle (§6).
6. **Sharing (Q5).** Shared blocks are synced (the share's ID in the document). Every block's
   header is `D`'s and says what it is, on which machine and, for a share, **Someone else's**, the
   owner, the role and presence. **Blocks are islands** (§7.3).
7. **Own tabs (Q6).** "Open in its own tab" (ADR-0014) turns the block into a placeholder and
   closes its connection; "Show here again" brings it back (§8).
8. **Status (Q7).** A status chip and a bell dot in the block header and the page's strip entry,
   from enums only; never focus, sound, reordering or a title (§9).
9. **Security (Q8).** Nothing in ADR-0003 is loosened; its §5 table gains the messages above (§10).
10. **Engine:** no change and no release in any step; the runtime files are served by the CP.

## 3. Model and vocabulary (Q1)

### 3.1 Words

| Word | Means | In code |
|---|---|---|
| **Workspace** | The user's one layout, the same on every device | `Workspace` (unchanged) |
| **Page** | One entry of the Workspace's strip: a layout of up to 8 blocks | `Page` |
| **Block** | One rectangle of a page: a view of one resource, or empty | `Block` (today's `Tab`) |
| **Layout** | A page's split tree | `layout` |
| **Zoom** | One block fills its page; the others stay live, hidden | `zoom` |
| **Block mode** | `D` has the keys; arrows move between blocks | `blockMode` |

**Why "page", not "tab":** "Open in its own tab" (ADR-0014) and the browser's own tabs already use
"tab"; today's `Tab` is one resource, which becomes a block, and reusing the word for a container
would make every old test, test ID and sentence ambiguous (O-1).

### 3.2 What a block is

- A **resource block** is one resource: a terminal or an app, on any machine the user owns or
  through an active share (ADR-0010, ADR-0013). It has its own frame on the resource's origin, as a
  tab has today; for a share, the guest's own label (ADR-0013 §7.1).
- An **empty block** is `D`'s chooser: "Open a terminal or app here", the rail's list and **New
  terminal**. It holds no frame. It exists so a split can be made before its content is chosen.

### 3.3 One resource, several blocks

| | Terminal | App |
|---|---|---|
| Blocks per Workspace | **One.** Opening it again shows its block | **Several**, by **Duplicate** (today's `+` on an app [V `Panes.tsx:111-118`]) |
| Cost of a second | A second attachment (8 per terminal, a guest's 2), and `window-size latest` resizes the shared window to whichever block typed last (ADR-0010 §7.3), so the other block is clipped or padded | A second connection frame on the same origin; the worker carries requests on either connection (ADR-0003 §4, "Several tabs") |
| One frame shown twice | Impossible: an iframe renders in one place | Same |

A pane's `+` on a terminal keeps making a **new** terminal beside it, as today.

### 3.4 Block kinds

| Kind | First build | Why |
|---|---|---|
| Terminal, app | **Yes** | What exists |
| Empty | **Yes** | Needed to split before choosing |
| Machine status (online, engine version, its terminals and apps, presence) | LATER | Useful, but everything it shows is already on the machine's page; a block adds nothing until there is data a page lacks (load, disk), which needs engine work |
| Files | LATER | Needs an engine file API and its own security design |
| Note | LATER | Needs storage and, if shared, collaborative editing |

**Rule for every later kind:** a block whose content comes from a machine or another user is a
frame on its own origin, as terminals and apps are; `D` renders only what the CP says, as text.

## 4. Layout (Q2)

### 4.1 The tree

- A page's `root` is a **leaf** (a block, or empty) or a **split**: a direction (`row`, children
  left to right; `column`, top to bottom), 2 to 4 children, and one integer weight per child,
  each at least 1000, summing to 10000.
- **Normal form**, so two equal layouts are equal documents: a split never has one child and never
  has a child split in its own direction (it is flattened); depth at most 3 splits.
- **At most 8 leaves a page**, empty ones included.
- **No tabbed stacks inside a block.** Pages already are the tabs; a second level of tabs inside a
  layout (VS Code's groups) gives two ways to hide a block and a second strip to sync.
- **No floating blocks.** A block over another overlaps two cross-origin frames: z-order, the
  pointer over the lower one and a block drawn over another's header all need rules a tree does not.
  LATER at most, with its own review.

### 4.2 Document version 2

The wire contract's `workspace_state` becomes `one_of` version 1 (unchanged) and version 2,
closed (an unknown member is refused), at most **32 KiB** (`workspace.go`'s `MaxBody` and the
schema's `max_bytes`; the keepalive allowance is 64 KiB):

```
workspace_state v2 = {
  "v": 2,
  "blocks": [block],          // 0..50
  "pages":  [page]            // 1..50
}
block = {"id": tab_id, "machine_id": str16, "kind": "terminal", "ref": terminal_id, "share_id"?: share_id}
      | {"id": tab_id, "machine_id": str16, "kind": "app",      "ref": app_id,      "share_id"?: share_id}
page  = {"id": tab_id, "name"?: text 1..32, "root": node}
node  = {"block": tab_id}
      | {"empty": true}
      | {"split": "row" | "column", "sizes": [int 1000..10000, 2..4 items], "children": [node, 2..4 items]}
```

`tab_id` is today's `workspace_tab_id` pattern, so a version-1 tab keeps its ID as a block.
**Beyond the schema** the CP refuses (400, nothing stored): a block or page ID twice; a block in no
leaf or in two; a leaf naming no block; more than 8 leaves on a page; a split outside normal form
or deeper than 3; sizes not summing to 10000. Worst case, every block on its own named page,
estimated at about 21 KiB, so 16 KiB no longer fits; step 1 adds that document as a vector.

**What the document does not hold:** names, the current page, the focused or zoomed block,
suspended or popped-out state. A `share_id` grants nothing: `POST /v1/connections` authorises the
grantee as it does today, so a forged one is `not_found`, as a forged resource ID is [V
`workspace.go:22-27`].

### 4.3 Migration

The CP never converts; it stores what it is sent. The dashboard converts a version-1 document it
reads and writes version 2 over the revision it read:

- every tab becomes a block with the same ID;
- page 1: `single` is a leaf of `panes[0]`; `split` a `row` of the two panes, `stack` a `column`,
  5000 each; an empty pane an empty leaf;
- every other tab, in order, its own page with one leaf;
- version 1's `focus` becomes this device's focused block.

**Older pages and binaries.** A dashboard of an older build fails to decode a version-2 answer [V
`client.ts:348-349`], says "Not saved" and writes nothing, since it writes only over a revision it
read; its stale version-1 write gets 409. The CP accepts both versions on `PUT`, so a page left open
across a deploy can still write version 1, which the next new page migrates again. **Rollback** of
the CP past step 1: an older CP cannot reply with a version-2 document (its reply check fails), so
`GET /v1/workspace` fails for those users until the operator deletes their rows; only layouts are
lost, no resource.

### 4.4 Sync and conflicts

As today: whole-document `PUT` over a revision, debounced, read again on show and focus, no push
(`docs/design/dashboard-workspace.md` §4). The merge of a 409 becomes per page:

1. **Blocks:** what is stored, less the blocks this device closed since the base, plus those it
   opened (while there is room).
2. **Pages:** a page this device created or changed since the base (tree, sizes, name) is this
   device's; a page it deleted is deleted; every other page is the stored one. Order: the stored
   order, new pages after the page they followed here.
3. **Repair, deterministically:** a block no longer listed leaves its leaf (its split collapses); a
   block in two pages stays in the first by page order; a block in none goes to a new page at the
   end; a page over 8 leaves moves the rest to a new page after it. Nothing is lost silently:
   what did not fit is counted and said, as `lostInMerge` does today.

**Per device, not synced:** the current page (`lem.workspace.page.v1.<user id>` in `D`'s
`localStorage`, removed at sign-out with the other `lem.workspace…` keys), the focused block, zoom,
suspensions. Syncing them would make a phone switching blocks move a desktop's view at its next
read (O-3).

### 4.5 Per device

| | Narrow (below `md`) | Wide, fine pointer | Wide, coarse pointer (tablet) |
|---|---|---|---|
| Shows | The current page's focused block, full width | The page's tree | The page's tree |
| Switch blocks | Previous and next in the header, a list of the page's blocks | Click, block mode | Tap, block mode |
| Edit the tree | No: Close block, Move to page, New page only | Split, drag, dividers | The same; dividers' hit area 44 px |
| Open a resource | A new page | Fills the focused block if empty, else a new page | Same |

**Fit rule:** a page whose tree cannot give every block 280 × 160 CSS px at the current size shows
as narrow does, its tree untouched. So a desktop's 8-block page opens on a tablet without editing
it.

### 4.6 Limits

| Limit | Value | Past it |
|---|---|---|
| Blocks per Workspace | 50 (today's tabs) | The open is refused with today's notice |
| Pages | 1..50 | — (a page needs a leaf) |
| Blocks per page, visible at once | 8 [M-1] | **Split** is disabled; a drop that would make a 9th is refused |
| Live blocks per dashboard page | 16 wide, 4 narrow [M-1, M-2] | §6.2 |
| Splits | 2..4 children, depth 3, each at least 10 % | Refused by the UI and the CP |

## 5. Rendering inside the isolation model (Q3)

### 5.1 Flat frames, placed from the tree

- One container holds every block's frame slot, in creation order, as today [V
  `WorkspaceView.tsx:324-326`]. Order never changes, so React only appends and removes; no frame is
  moved. A slot's rectangle is computed from the tree and set with React's `style` prop (CSSOM,
  allowed under `style-src 'self'`, `docs/design/dashboard-workspace.md` §1). Slots of other pages
  and of zoomed-away blocks get `hidden`, as today.
- Headers, dividers, drop zones, state cards and the empty block's chooser are `D`'s own elements in
  the same container, above the frames' rectangles, never inside them. Headers are in tree order
  (left to right, top to bottom), so their tab order follows the screen.
- **Rejected:** re-parenting frames into a nested DOM tree (a move reloads the frame and kills its
  connection); `moveBefore()` (§14).

### 5.2 Pointer: headers, dividers, the cover and the settle

Pointer events over a cross-origin frame go to that frame; `D` sees none.

- **Drag handles are `D`'s:** a block's header (not its buttons) moves the block; a rail item can be
  dragged in too. `D` takes pointer capture on the handle.
- **The cover.** From the drag's first move to its end, `D` puts a transparent element over the
  whole container and sets `pointer-events: none` on every frame slot, so no frame sees the drag.
  Drop zones are computed from the tree's rectangles, not by hit testing frames: the outer quarter
  of a block's side splits it there, its centre swaps, a page's strip entry moves the block to that
  page. The drag ends on release, `pointercancel`, Escape or the window losing focus, and always
  restores the frames.
- **Dividers** are `D` elements in the gaps between blocks; the cover is up while one is dragged.
  The new sizes apply **on release**, with an outline meanwhile: resizing live would send a resize to
  the engine at every frame of the drag, reflowing full-screen programs and every viewer's window
  (ADR-0010 §7.3).
- **The settle.** After any pointer-driven layout change (a drop, a divider's release, a click on
  Zoom or Split), frames stay `pointer-events: none` until the pointer is up **and** 300 ms have
  passed, so a click or the second click of a double click cannot land in a frame the change moved
  under the pointer. No layout action is bound to a double click.

### 5.3 Zoom

**Zoom** (header button, block mode `z`) makes one block fill its page; the page's other blocks get
`hidden` and stay live. The header stays, with **Unzoom**. Per device. Today's **Full screen** (the
browser's full screen with one block, ADR-0003 implementation notes §G) is kept as it is.

### 5.4 Keyboard

Keys typed in a frame never reach `D`. So:

- **The chord.** One key combination, the same everywhere, is withheld from programs: the terminal
  frame's key handler [V `term.js:1163`] takes a trusted `keydown` of it, cancels it and posts
  `focus_out`. The app frame's script listens for it on the content document in the capture phase,
  best effort (app script that registers first can swallow it; the header still works). Default
  **Ctrl+Shift+Space** (O-2): xterm.js 5.5 should send the same byte (NUL) for Ctrl+Space and
  Ctrl+Shift+Space (M-7 checks it), so no program can tell the two apart, and Ctrl+Space keeps
  working. `term.js` already takes keys before xterm (Shift+Enter [V `term.js:638-642`]). Settings
  offer a short fixed list and **Off**, per browser. Collisions with browsers, systems and input
  methods are M-7.
- **Block mode.** On an accepted `focus_out`, or the chord in `D`'s own document, `D` focuses the
  block's header and shows a one-line hint: arrows (or `h j k l`) move to the neighbouring block;
  Shift+arrows move the block that way (swap, or split at the edge); `z` zoom; `1`-`9` go to a
  page; **Enter** types in the selected block; **Escape** returns to the block it came from. Any
  other key ends block mode and does nothing. `D` never sends a key into a frame (it cannot: they
  are cross-origin), so a key typed in block mode reaches no program.
- **Entering a block** is `iframe.focus()`, as today's full screen does [V `frame-host.ts:115-117`;
  `term.js:2489`].
- **Mouse users** never need the chord: a click in a frame focuses it. `D` learns which block has
  the keys from its own window's `blur` and `document.activeElement` (the frame's element), with no
  message.

### 5.5 Focus moved by another block [to measure, M-4]

A frame holds its siblings' `WindowProxy` (`top.frames[i]`) and may call `focus()` on one. If a
browser honours that, a hostile block could move the user's typing into the user's own terminal
block mid-sentence. M-4 measures it on each engine, with and without the hostile frame's own user
activation, for shown and hidden siblings.

- **If no engine lets it:** no control is built (a control needs an attack that fails without it);
  M-4's check stays as a regression test and §10.2 records the residual.
- **If any engine does: the focus gate.** The terminal frame takes typed input only after its focus
  came from a press in its own document, or within 1 s of a `focus` message from `D`, which `D`
  sends just before its own `iframe.focus()` (block mode's Enter, a header's Enter or click, full
  screen). Otherwise keys are dropped and the frame shows "Click here to type";
  program copy's input window (ADR-0003 §7) does not open, since no input was taken. Apps are not
  gated: Lem cannot gate an app's own keys; §10.2 records it.

### 5.6 Frame messages, exactly

Each follows ADR-0003 §5's rules: `{v:1, t, …}`, closed, the exact window and origin, no ports,
exact `targetOrigin`; none causes a permit request.

| Dir | `t` | Fields | `D` or the frame takes it when | Effect, all of it |
|---|---|---|---|---|
| F→D | `focus_out` | none | That frame's iframe is `document.activeElement` and `document.hasFocus()`; at most 4 a second per frame | `D` focuses that block's header and enters block mode. A frame can give away only its own focus |
| D→F | `focus` | none | Terminal frames only; only if M-4 calls for the gate (§5.5) | Arms typed input for 1 s |
| F→D | `status` | `s`: `none`, `idle`, `working`, `blocked`, `done` | Terminal frames; at most 4 a second per frame, the rest dropped | §9. Display only |
| F→D | `bell` | none | Same | §9. Display only |

`status` and `bell` are added with the terminal work that emits them (§12 step 8), not before.
**Nothing else is added:** no title, no text, no size, no layout, no message naming another block.

### 5.7 Accessibility

- Each block is a `group` named "Terminal: *shell* on *nas*" (plus "someone else's" for a share);
  the frame keeps its title [V `frame-host.ts:72-74` (`FrameHost.title`)].
- Headers are buttons in tree order; frames get `tabindex="-1"` and are entered from their header
  (Enter) or by a click, so sequential focus follows the screen, not creation order.
- Dividers follow the WAI-ARIA window splitter: `role="separator"`, orientation, value in percent,
  arrows move 5 %, Home and End to the bounds; at least 24 px of target, 44 px on coarse pointers.
- Every drag has a keyboard path (Shift+arrows in block mode; **Move to page…** and **Move left,
  right, up, down** in the header's menu). Changes are said in the existing status line [V
  `WorkspaceView.tsx:355-357`] ("*shell* moved right", "*grafana* zoomed").
- The focused block's border is `D`'s, as the focused pane's is today [V `WorkspaceView.tsx:395`].
  No layout animation under `prefers-reduced-motion`.

## 6. Connections and cost (Q4)

### 6.1 What a live block costs

One RTCPeerConnection, one DTLS association, a terminal's xterm or an app's connection frame and
worker client, per live block, in the browser and on the engine; one TURN credential per connect;
relay allocations when relayed (ADR-0006 §3.6). Every `lemhost.app` frame is same-site with every
other, so a browser may put all blocks in one process [to measure, M-1]: memory, CPU and any per-
process cap (WebGL contexts, peer connections) are shared by every block.

| Constraint | Bound today | Effect on blocks |
|---|---|---|
| Browser peer connections | [M-2] | The live cap is set below half of it |
| Memory and CPU per live block | [M-1] | The live and visible caps |
| WebGL contexts | Not used (DOM renderer) | If a GPU renderer comes: a terminal frame holds a context only while its own box is non-zero (it can tell without a message), and falls back to the DOM renderer when a context is lost; the cap per process is M-8 |
| Relay, `user-quota` 16 | 3-4 relay-only, about 8 `auto` per user | A user who needs the relay has 3-4 live blocks; the next is refused by coturn and its card says so [M-3, O-6] |
| CP permits, 30 per user per minute | Restoring a page of 8 costs 8 | Flipping through pages never shown before can pass it. Today a **first** connect refused `rate_limited` fails with **Try again**; only a recovery waits [V `web/dashboard/src/runtime/connection.ts:601-616`, `:1097`]. Step 6 makes a block's first connect and a resume wait and retry the same way, spending nothing |
| Reconnect cap, 3 per resource per 5 min | Automatic reconnects only | Resuming a suspended block is a first connection, as an idle tab's is today, not a reconnect |
| Guest, 2 connections per person per resource | Shared by blocks, devices and own tabs | A guest's third is refused with today's `limit_reached` card |
| Terminal attachments, 8 | One block per terminal per Workspace | Other dashboard tabs and devices still take their own, as today |

### 6.2 Policy

- **Visible blocks are live.** A shown block connects as an idle tab does today.
- **Hidden blocks stay live** until one of:
  - **the live cap** (16 wide, 4 narrow): opening or showing one more suspends the hidden block
    shown least recently, of any kind;
  - **a terminal hidden 30 minutes** is suspended (tmux keeps its state; the history overlay reads
    tmux's own history). **Apps are never suspended by idleness**: resuming one loses its page
    state, which surprises.
- **Suspended** is today's idle `ready` state: connection closed, frame unmounted through
  `about:blank`, slot empty [V `workspace.ts:707-740`; `frame-host.ts:119-124`]. Its card says
  "Suspended to save connections" with **Resume**; showing the block resumes it. A suspended block
  holds no frame, so sign-out's `lem-frames` lock is released for it as for a closed tab.
- **Never more than one connection per block**; a block popped out (§8) holds none.

### 6.3 Many blocks on one machine

Each block is its own connection to that engine. Sharing one connection between blocks would put
several resources behind one frame and one permit, which ADR-0003 §4 forbids (§14). The engine's
cost per idle connection is M-1's engine half.

### 6.4 Phones

The narrow cap of 4 live blocks; one shown. Mobile systems freeze hidden tabs; connections that die
then reconnect by today's path. Whether hidden live blocks drain a phone's battery enough to
suspend them when the page is hidden is M-9.

## 7. Cross-machine and sharing semantics (Q5)

### 7.1 The header

`D` draws one line above every block (28 px; 32 px on coarse pointers): the kind's icon; the
resource's name; the machine ("on *nas*"; for a share "on *<owner>*'s *nas*"); for a share the
fixed mark **Someone else's terminal** / **Someone else's app** [V
`web/dashboard/src/components/sharing/Presence.tsx:593-607`] and the role (**Can type**, **View
only**, **Can use**); presence for the owner's shared resource (today's line and pill); the
connection chip; the status chip (§9); the menu (Split right, Split down, Zoom, Duplicate (apps),
Move to page…, Open in its own tab, Rename, Details, Share, Stop sharing (the owner's), Close
block). A share's block also gets a sky-coloured border drawn by `D` around its whole rectangle. On a
small block the names shorten first; the whose mark, role and Stop sharing never do. Names are set
as text, from the inventory and the share, never from a frame.

### 7.2 Block states

| Event | Block shows | Connection |
|---|---|---|
| Machine offline | Today's offline card; connects when it is back | Closed by its host |
| Share stopped, expired, left, blocked | "Access ended", why, **Remove block** (today's `AppGuestState`, `ViewEnded`) | Revoked by the CP (ADR-0013 §9.2) |
| Resource or machine removed | Removed from the page at the next inventory read, as an idle tab is today | Closed |
| Suspended (§6.2) | Card and **Resume** | None |
| Guest's limit reached, relay refused | Today's card and words | None |

Other blocks are unaffected by any of these.

### 7.3 Blocks are islands

**Invariant.** No block's content can learn about, message, navigate, drive or change another
block, or change the layout, the page, zoom or focus. Specifically:

- `D` relays nothing from one frame to another: no bytes, messages, sizes, names or state; no
  message type names another block.
- Each frame takes messages only from its parent at `D`'s origin [V `lem-frame.js:146`], and `D`
  takes a frame's messages only from that frame [V `frame-host.ts:90`]: a message one frame posts to
  a sibling is dropped there (its source is not the parent), and one it posts to `D` is taken only
  as that frame's own, about itself.
- Frames of different resources, or of the same resource for different users, are different
  origins (ADR-0003 §3): no shared storage, no scripting.
- A sandboxed frame without `allow-top-navigation` cannot navigate a sibling: it is neither same-
  origin with the sibling's parent nor its ancestor.
- The only frame message that touches `D`'s state is `focus_out`, from the focused frame, about
  itself.

**Known leaks, accepted:** `top.frames.length` gives the number of live frames, and
`top.frames[i].frames.length` whether a sibling is an app (it has a child frame); a busy block slows
others in a shared process; side channels where processes are shared (ADR-0003 §7, ADR-0014 §7.2);
two blocks of the same app share its origin (same user, same resource: ADR-0003 §4, "Several
tabs"). **Test:** WB-01 (§10.3).

### 7.4 A layout shared with another person: out of scope

Not trivial: it needs a membership model, a push channel, per-member rights over the layout, and an
answer to "what does a member see of a block they have no grant for". Shared layouts are LATER, with
their own design; nothing here stores anything another user reads.

## 8. Own tabs (Q6)

- **Pop out.** "Open in its own tab" on a block's menu starts ADR-0014's open (its intent and
  `window.open`, ADR-0014 §4.2). The block becomes a placeholder, "Open in its own tab", with **Show
  here again**, and its connection is closed: one live view per block, and a guest's two
  connections are not spent on both (§6.1). Per device, not in the document.
- **Back.** **Show here again** connects the block again. `D` cannot close the other tab (opened
  with `noopener`, cross-origin); the user closes it. The tab's bar's **Workspace** opens a new
  dashboard tab (ADR-0014 D8).
- **Same-site deployments** have no own tabs (ADR-0014 §11): no menu item.

## 9. Status surface (Q7)

Designed now so the header leaves room; built after the terminal work emits OSC 7501 program status
and the bell.

- **Block header:** a chip with fixed words and an icon: **Working**, **Needs you** (`blocked`),
  **Done**, **Idle**; none for `none`. A bell is a dot on the header until the block is focused.
- **Page strip:** the page's most pressing state among its blocks (`blocked`, then `done`, then a
  bell, then `working`), as a dot and in the entry's accessible name.
- **Never:** focus or page changes, reordering, sound, system notifications (LATER, with their own
  permission prompt), program-set titles or any text from the frame (ADR-0003 §5 stands).
- A share's block shows its status under the whose mark: it is the owner's program's.

## 10. Security (Q8)

### 10.1 What changes in ADR-0003

- **§5's table** gains `focus_out` (F→D) and, if M-4 calls for it, `focus` (D→F); later `status` and
  `bell` (§5.6).
- **Unchanged:** labels, origins and sandbox (§3, §4); every listener rule (§5); "`D` shows no
  frame-supplied title, icon or location"; `D`'s chrome outside frames; the reconnect cap; program
  copy (a frame must be focused and shown, with input in the last 3 s, §7); sign-out (§9.4).
  **Nothing is loosened.**

### 10.2 Threats

| Actor | Target | Control | Residual |
|---|---|---|---|
| A hostile block (another user's shared app, hostile terminal output owning a frame) | Message, navigate or read another block | §7.3: listener checks, origins, sandbox (WB-01) | §7.3's known leaks |
| A hostile block | Move the user's typing into the user's own terminal block (`focus()` on a sibling) | The focus gate, if M-4 shows the move works (§5.5, WB-03) | Into an app block: not gated |
| A hostile block | Change the layout, page, zoom or focus; pull keys into block mode | No message does; `focus_out` only from the focused frame, about itself; block mode forwards no key (WB-01, WB-02, WB-05) | — |
| A hostile block | Clickjacking by layout: make a click land in a frame the user did not aim at | Cover during drags; the settle; no double-click action (§5.2, WB-06) | — |
| A hostile block | Look like another block, or like Lem's header | Headers, borders and the whose mark are `D`'s, outside every frame's rectangle, at every size (§7.1, WB-11) | Fake content inside its own rectangle; full screen of an app (ADR-0003 §7) |
| A hostile program | Trigger the chord, or block mode | Only a trusted `keydown` in the frame; output cannot make one (WB-04) | — |
| A hostile program | Claim attention to lure the user (`blocked`, bells) | Enums only, rate-capped, display only, its own block (§9, WB-14) | The user looks at that block |
| A forged document (another device's bug, a script with the cookie) | Open someone else's resource, or a share not the user's | IDs grant nothing; `POST /v1/connections` authorises (§4.2, WB-08) | — |
| Many blocks | Exhaust the user's relay, permits, or the engine | Today's caps, unchanged; the live cap (§6, WB-12) | A relayed user has 3-4 live blocks |
| A guest | Keep using a block after Stop sharing | Revocation as today; the block shows Access ended (WB-15) | — |
| The owner | Not knowing who is in a shared resource shown as one small block | Presence and Stop sharing in every header, never truncated (§7.1, WB-15) | — |

### 10.3 Tests

Each `[secure]` test plants the attack and fails with its control removed; every `[secure]` spec in
`web/tests-runtime` gets a `web/tests-runtime/fakecp/mutations.json` entry.

| ID | Attack or check, expected result | Control | Where, lane |
|---|---|---|---|
| WB-01 | `[secure]` **islands:** a hostile shared app, the user's own terminal and own app on one page. The hostile app posts every frame type to `top` and to each `top.frames[i]` with `'*'`, assigns each sibling's `location`, reads each sibling's `document`, and spams `focus_out` while not focused → the terminal receives no byte, the app no `init` or `offer`, no navigation happens, reads throw, `D`'s page, layout, zoom and focus are unchanged | §7.3 | `runtime-e2e`; `hostile.spec.ts` on three lanes |
| WB-02 | `[secure]` `focus_out` from an unfocused frame → nothing; from the focused one → its header focused, block mode; the fifth in a second → dropped | §5.6 | vitest; `runtime-e2e` |
| WB-03 | `[secure]` (if M-4) a hostile block calls `focus()` on the terminal block, the user types → no byte reaches the engine, "Click here to type" shown; after a click in it or block mode's Enter → bytes arrive | §5.5 | `runtime-e2e`, three lanes |
| WB-04 | `[secure]` the chord in a terminal → no byte to the engine, block mode; Ctrl+Space still sends NUL; output containing any bytes never enters block mode | §5.4 | `runtime-e2e` |
| WB-05 | `[secure]` block mode: letters, digits beyond the pages, Tab → no byte anywhere; Enter → focus in the selected block | §5.4 | `runtime-e2e` |
| WB-06 | `[secure]` a planted counter in a hostile app sees no pointer event during a header or divider drag over it; a click within 300 ms of a drop at the old pointer place reaches no frame; `pointercancel`, Escape and window blur restore the frames' pointer | §5.2 | `runtime-e2e`, three lanes |
| WB-07 | Frames never move: through split, swap, drag, zoom, page switch, migration and adopting another device's document, every live frame keeps its element, fires no `load`, keeps its connection's `cid`; a `MutationObserver` sees only slots added at open and removed at close or suspend | §5.1 | vitest; `runtime-e2e` |
| WB-08 | CP checks of version 2: each §4.2 rule broken, an unknown member, a 9th leaf, 5 children, depth 4, nested same direction, sizes off 10000 or under 1000 → 400; over 32 KiB → 413; version 1 still accepted; a forged `share_id` or another user's resource → stored, its connection `not_found` | §4.2 | `internal/cp` unit; schema vectors |
| WB-09 | Migration golden cases (`single`, `split`, `stack`, empty panes, 50 tabs); merge: different pages both kept, the same page this device's, a block closed here and moved there stays closed, a block in no page lands on a new page, none lost without the count | §4.3, §4.4 | vitest |
| WB-10 | An older dashboard given version 2 writes nothing; its stale version-1 write gets 409 | §4.3 | vitest; `internal/cp` unit |
| WB-11 | `[secure]` a share's block shows its mark, owner, role and border at the minimum size, zoomed, narrow and in block mode, also when named like one of the user's own; a name `<img src=x onerror=…>` is text | §7.1 | vitest; e2e |
| WB-12 | The 9th block refused; the 51st refused with the notice; the 17th live suspends the least recently shown hidden block, which resumes when shown without spending N-30's cap; a terminal hidden 30 minutes (fake clock) suspended, an app not; a first connect refused `rate_limited` waits and connects, none fails; a guest's third connection → `limit_reached` | §4.6, §6.1, §6.2 | vitest; probe |
| WB-13 | `[secure]` sign-out with blocks live, suspended and popped out: every frame gone, `lem-frames` released, app origins cleared (ADR-0003 §9.4) | §6.2 | e2e, three lanes |
| WB-14 | `[secure]` (step 8) `status` with an unknown value, a text member, or past 4 a second → dropped; neither message changes focus, page or layout | §5.6, §9 | vitest; `runtime-e2e` |
| WB-15 | `[secure]` Presence: the owner's shared block shows who is in and Stop sharing at the minimum size; Stop sharing closes the guest within 5 s, whose block then shows Access ended and holds no connection | §7.1 | e2e |
| WB-16 | Accessibility: axe on a 4-block page; separators operable by keyboard; header order follows the screen; moves announced | §5.7 | Playwright |
| WB-17 | Pop out: the block becomes a placeholder and its connection closes; Show here again connects; no item on a same-site deployment | §8 | e2e (after ADR-0014) |

## 11. Measurements (step 0)

In a harness-only page, in the pattern of `scripts/own-tab-measure.sh` (not part of the merge
gate), on Chromium, Firefox and WebKit; phones and Safari by hand.

| # | What | Stop rule |
|---|---|---|
| M-1 | Memory and CPU per live terminal block and app block, idle and streaming, with 1, 4, 8, 16 and 32 live; whether all `lemhost.app` frames share one process; `D`'s input latency (a header drag) with 8 visible terminals streaming; the engine's memory and CPU per idle connection | Visible cap = the largest of 4, 6, 8 that keeps `D`'s drag under 50 ms p95 on a mid-range laptop; live cap = the largest of 8, 12, 16 that keeps the dashboard tab under 1.5 GB. Under 4 visible: **stop** and put it to the owner |
| M-2 | Peer connections per page and per process before failure, per engine | Live cap at most half of the lowest |
| M-3 | Relay allocations per live block in `auto` per engine (ADR-0006 left Chromium's unmeasured) | If a relayed user cannot hold 4 live blocks at `user-quota` 16, O-6 goes to the owner before step 6 |
| M-4 | A frame's `top.frames[i].focus()` on a sibling, shown and hidden, with and without its own user activation; `top.frames[i].location = …`; per engine | Any engine moves focus: build the gate (§5.5). None: no gate, keep the check as a regression test |
| M-5 | During a drag with the cover and `pointer-events: none`, no pointer event reaches any frame, mouse and touch (iPad), per engine | **Stop**: §5.2 needs it |
| M-6 | Resize messages to the engine during a divider drag, on release versus live | Informational |
| M-7 | The chord reaches the terminal frame's `keydown` on Windows, macOS, Linux, ChromeOS, with common input methods on and off, and is not taken by the browser or system; xterm sends the same byte for Ctrl+Space and Ctrl+Shift+Space | Change the default to one that does; if none, **Off** by default and block mode from `D` only |
| M-8 | Only if a GPU renderer is proposed: WebGL contexts per process before one is lost | The renderer work's own stop rule |
| M-9 | Battery: a phone with 0 and 4 hidden live terminal blocks for 30 minutes, page hidden | If the drain is noticeable, suspend hidden blocks when the page is hidden, on narrow screens |
| M-10 | The worst-case version-2 document's size (§4.2) | Over 32 KiB: lower name length or the page cap |

## 12. Build sequence

Small steps to `main`, no long-lived branch, each with its tests (§10.3) on every lane in CI. No
step needs an engine release.

| Step | What | After | Independent security review |
|---|---|---|---|
| 0 | Measurements M-1 to M-10 | — | — |
| 1 | **Wire and CP:** `workspace_state` version 2 (`one_of`), the CP's checks, 32 KiB, vectors | 0 | Yes, light: a parser and its limits |
| 2 | **Model, no new controls:** the tree module (split, close, move, swap, resize, normal form), migration, the per-page merge, version-2 sync, per-device page; the slots placed from the tree; today's three layouts expressed as trees; shared blocks stored | 1 | **Yes**: frames never moved, the whose mark |
| 3 | **Tiling:** pages strip, Split, the empty block, Close, dividers with the cover and the settle, Zoom, the narrow switcher, the fit rule, accessibility | 2 | **Yes**: the cover and the settle |
| 4 | **Drag** of blocks and rail items | 3 | **Yes**, with 3's reviewer |
| 5 | **Keyboard:** the chord in `term.js` and `app-frame.js`, `focus_out`, block mode, the focus gate if M-4 calls for it, the frame schema and vectors | 2 | **Yes**: new messages, input gating |
| 6 | **Connections:** live cap, suspend and resume, idle terminals, a first connect refused `rate_limited` waits (§6.1) | 2 | **Yes**: connection lifecycle, sign-out |
| 7 | **Pop out** | 3, ADR-0014 step 5 | With ADR-0014's |
| 8 | **Status and bell** | 3, the terminal work emitting them | **Yes**: new messages |

## 13. Non-goals

Layouts shared with other people and any shared canvas (LATER, own design); floating blocks; tabbed
stacks inside a block; block kinds beyond terminal, app and empty; one connection serving several
blocks; program titles in `D`'s chrome; system notifications and sounds; a command palette (LATER);
dropping files onto a terminal (the terminal work); dragging blocks between browser windows;
synced zoom, focus or current page; any engine change.

## 14. Alternatives rejected

| Alternative | Why not |
|---|---|
| One frame hosting many terminals (or one connection per machine for all its blocks) | ADR-0003 §4: one origin per resource, so a compromised xterm in one owns only that one; permits name one resource |
| Re-parenting frames into a nested DOM tree | A move reloads the frame and ends its connection |
| `Element.moveBefore()` to keep state across moves | Not in every engine [to check at step 2]; positioning needs no move at all |
| tmux-drawn panes in one terminal frame | One machine, terminals only, no apps, no per-block owner, role or presence; tmux control mode was removed after crashing every session (ADR-0003 §7). Users keep tmux splits inside a block |
| A zoomable free canvas | Scaled terminal text, overlapping frames and pointer routing over many frames; a shared canvas is LATER with its own design |
| Tabbed stacks inside a leaf | Pages already are the tabs (§4.1) |
| Live resize while a divider is dragged | Resize storms on the engine and on every viewer of a shared window (§5.2) |
| Syncing the current page and focus | Devices would move each other's view (§4.4) |
| An operation log or CRDT for the layout | One user's document, rarely written twice at once; the per-page merge suffices. Real time belongs to shared layouts, LATER |
| A frame message carrying the program's title | ADR-0003 §5: `D` shows no frame-supplied text |

## 15. Open questions for the owner

| # | Question | Recommendation |
|---|---|---|
| O-1 | "Page" for the strip's entries, "block" for a resource's rectangle? | **Yes** (§3.1) |
| O-2 | The chord: Ctrl+Shift+Space by default, configurable per browser, with Off? | **Yes**, subject to M-7 |
| O-3 | Current page, focus and zoom per device, not synced? | **Yes** (§4.4) |
| O-4 | 8 visible blocks per page, 16 live per dashboard tab (4 narrow)? | **Yes** as starting numbers; M-1 and M-2 set them |
| O-5 | Suspend a terminal hidden 30 minutes; never an app for idleness? | **Yes** |
| O-6 | `user-quota` 16 gives a relayed user 3-4 live blocks. Raise it (ADR-0006 lists 24) or relay only after a direct attempt fails (ADR-0006's preferred fix)? | Decide after M-3; ship with 16 and the card meanwhile |
| O-7 | Store shared blocks in the document, so they follow the user across devices? | **Yes** (§4.2) |
| O-8 | A terminal in one block only; apps may be duplicated? | **Yes** (§3.3) |
| O-9 | Machine status, files and note blocks LATER? | **Yes** (§3.4) |

## 16. Changes to earlier decisions (on acceptance)

Each gets a dated one-line pointer where it lives.

| Where | Today | Becomes |
|---|---|---|
| ADR-0003 §5 | The frame message table | Plus `focus_out`, `focus` (if M-4), later `status` and `bell` (§5.6) |
| `docs/design/dashboard-workspace.md` §4 | Tabs, two panes, three layouts, focus synced | Pages of blocks in a split tree; current page and focus per device; 50 blocks |
| Wire contract `workspace_state`; `workspace.go` `MaxBody` | Version 1 only; 16 KiB | Version 1 or 2; 32 KiB |
| ADR-0014 §13 | "Open in its own tab" on a Workspace tab's menu | On a block's menu; the block becomes a placeholder (§8) |
