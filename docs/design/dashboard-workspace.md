# Dashboard refactor: the workspace layout

Status: in progress on the dashboard refactor branch. Superseded in part by ADR-0015: the
Workspace is the tiling ("Workspaces"); the tab strip, the rail, the layout button (single, split,
stack, "tabs open here"), the status bar and the `add` ("Add to workspace") dialog described below
were removed. Read those parts as history. Source: the product study ("study 02"), in its
"01 · Current core" horizon. The study gives structure and flows only. Logo, colours, type and
component styling stay Lem's (`web/dashboard/src/index.css`, `components/ui`, `components/brand.tsx`).

Not built (other horizons, or cut): the horizon selector, the organization switcher, Sandboxes,
Shared, Inference, Usage, cloud provisioning, sharing. No "demo"/"prototype" copy.

## 1. Constraints that shape the build

- **CSP on the dashboard is `style-src 'self'`** (`internal/cp/serve/serve.go`): no `<style>` element,
  no `style` attribute set through HTML or `setAttribute`. React's `style` prop is fine (CSSOM).
  Radix primitives that mount `react-remove-scroll` or inject a style element (Dialog, modal
  DropdownMenu, Select, ScrollArea) are therefore out. **Dialogs are shadcn's Dialog API on the native
  `<dialog>` element** (`showModal()`: top layer, focus trap, Escape, `::backdrop`). Any new
  dependency must pass `web/tests-runtime` `csp.spec.ts` with no violation. Prefer no new dependency.
- **The dashboard never renders host content.** Every terminal and app stays a frame on its own
  origin, and **a frame is never moved in the DOM** (moving reloads it). Layout changes are CSS
  placement only.
- `web/dashboard` rules: Tailwind and `components/ui`, no hand-written CSS files, `strict`, no `any`,
  AGPL header on new files, no external origin. Checks run in containers only (CLAUDE.md).
- No backend change is planned. The control plane serves `index.html` for any extension-less path.
  Pages that list resources across machines read `api.machines()` and `api.resources(id)` per
  machine.

## 2. Information architecture

| Route | Page | Was |
|---|---|---|
| `/` | Home | machine list |
| `/apps` | Apps (all machines) | new |
| `/terminals` | Terminals (all machines) | new |
| `/workspace` | Workspace | same |
| `/machines` | Machines | `/` |
| `/machines/:id` | Machine detail | same |
| `/enroll` | Connect a machine (stays a page: the installer's link and step-up return here) | same |
| `/settings` | Settings & security | Sign-ins (`/sessions`) |

### Shell

- **Sidebar** (md and up, fixed width, `aside`): Lem logo (links Home); nav `Home`, `Apps`,
  `Terminals`, `Workspace` (count of open tabs); group label `Infrastructure`: `Machines`. Pinned to
  the bottom: relay usage (label, "used / allowance GB", a bar; the warning state when exhausted;
  nothing when the deployment has no allowance), `Settings & security`, then the signed-in user
  (initials, name, email) with `Sign out`.
- **Top bar** (the page's only `header`): breadcrumb (`Home`, `Machines / <alias>`), then `Search`
  with its ⌘K hint, the primary `Create` button, and the `Security activity` icon button (a dot when
  there are undismissed machine notices).
- **Below md**: no sidebar. The top bar keeps the logo, Search (icon), Create, Sign out (icon), and a
  horizontally scrolling nav strip sits under it, as today.
- Workspace full screen hides the header and the sidebar, as today it hides the header.
- The nav element keeps `aria-label="Main"`.

### Pages

- **Home**: title "Your environment", line "Open your apps or pick up where you left off.". The
  machine notices banner (existing `MachineNotices`, with Review). Sections: **Continue working**
  (terminals on online machines, most recently attached first, up to 3, link "Open workspace"),
  **Your apps** (up to 3, link "View all"), **Your machines** (the machine list, action "Add
  machine"). With no machine: the existing "Add your first machine" card instead of the sections.
- **Apps**, **Terminals**: every app or terminal on every active machine, as cards. A search field
  and a machine filter (`All machines`). Primary action `Connect app` / `New terminal`. A machine
  whose list cannot be read is named in one line, never silently dropped.
- **Machines**: the machine list, primary action `Add machine`. Each row (here and on Home) shows
  the engine's version under the alias, "Engine v0.1.3" (the raw text when it is not a release
  version; nothing before the engine has said one), and an outline badge "Update available" when
  it is known to be older than the latest release (below). Removed machines are folded under the
  others (below, "Folded lists").
- **Machine detail**: back link, alias, status and engine version, `Refresh`. When the engine is
  behind: a region `Engine update`, "Update available: Lem Engine vX.Y.Z", "<alias> runs Lem Engine vA.B.C.
  To update it, run this in a terminal on <alias>:" and `lem update` in the copyable command box.
  Only an instruction: nothing in the dashboard updates an engine (ADR-0005 §8.5). Sections **Apps**
  (action `Connect app`) and **Terminals** (action `New terminal`) as cards, each preset to this
  machine. At the bottom, `Remove machine` (destructive, confirmed in a dialog that names the
  machine and says it is final).
- **Engine versions** (`lib/engine-version.ts`): the version is the engine's last hello
  (`machine.list.response`'s `engine_version`), the latest release is `me.response`'s
  `latest_engine_version` (the release the control plane is). "Behind" only when both parse as
  release versions and the engine's is strictly lower; otherwise nothing is said. Features that
  need a newer engine are listed by version in `lib/engine-features.ts`; today two, both v0.1.4:
  touch scrollback at the prompt, hinted in a terminal's `resource` dialog, and renaming a terminal
  or an app, disabled with what to run in `rename`.
- **Connect a machine** (`/enroll`): the existing flow under a three-step indicator: `Get a code`,
  `Verify`, `Confirm on the machine`. When the machine has joined: "What next?" with `Open a
  terminal`, `Connect a running app` (both preset to the new machine) and `View machines`.
- **Settings & security**: Account (name, email, provider, Sign out), Sign-ins (list, Sign out
  everywhere), Machine changes, Relay usage.
- **Workspace**: see §4.

### Resource card

One component for apps and terminals. Icon tile, name, "`<machine>` · Web app" or "`<machine>` ·
Terminal", a status line, and a footer action: `Open` (app) or `Resume` (terminal). Activating the
card opens the resource in the workspace and goes there. A `More` button opens the resource dialog.
A resource that cannot be opened (terminal not running, app not published) shows its state and its
card does not open.

**Status rule** (one function, `web/dashboard/src/lib/resource-status.ts`, used by cards, the
workspace rail, search and the resource dialog). A resource's status depends on its machine as well
as on itself: the control plane keeps answering an offline machine's last reported list, so the
item's own state is current only while the machine is active and online. Otherwise the status is
"Machine offline" (a removed machine: "Machine removed") with a grey, still dot, and what it last
reported is secondary text: "Was running · last seen 2 d ago", "Was reachable · …" ("last seen" left
out when the machine never reported a time). Such a resource cannot be opened: `Open` / `Resume`
is disabled (still named `Open <label>` / `Resume <label>`), the workspace rail and the `add`
picker leave it out (§4) and search goes to the machine's page; `More` and the resource dialog still open. In that dialog `Stop
terminal` / `Delete app` are disabled too, with one line saying they can be used once the machine is
back. Lists put an offline machine's resources after the online ones (otherwise in order) and dim
them; Home's **Continue working** lists terminals on online machines only. Tabs already open are left alone: a direct
connection can outlive the machine's control channel, so only new opens are gated.

### Folded lists

What is no longer live is folded under the rest, in a part closed by default: removed machines
under `Removed` (the list "Removed machines"; with no other machine, "All your machines were
removed." above it), and stopped terminals and apps under `Stopped` (the list "Stopped terminals"
or "Stopped apps") wherever cards are listed: Home, Apps, Terminals, a machine's page. Stopped is
the item's own state, whatever its machine's: a terminal stopped, exited or lost, or an app not
connected. A failed terminal stays in the main list, so a failure is never out of sight; a
terminal starting or stopping is not stopped yet. The fold is a button with its count and
`aria-expanded`; nothing is shown when it would be empty. A section's count (beside its title)
counts its main list only. While a search is typed on Apps or Terminals there is no fold: every
match is in the main list, stopped or not. Whether a fold is open is this browser's, per user and
per fold (§4, "The rail"): opening `Stopped` opens it in every list. Continue working takes
terminals not stopped first. The workspace rail and the `add` picker list only what can be
opened, so they have nothing to fold; the search dialog lists everything.

## 3. Dialogs

One controller (`useDialogs()`), one dialog open at a time, each on native `<dialog>`.

| Dialog | Opened from | Content |
|---|---|---|
| `create` | top bar Create | choices: `New terminal`, `Connect an app`, `Connect a machine` (goes to `/enroll`) |
| `add` ("Add to workspace") | workspace tab strip `+` | a field (`Find a terminal or app`) and the terminals and apps that can be opened, by machine, as the rail lists them (`workspace/ResourceList.tsx`, one component for both, §4): open ones marked; choosing one opens it as a tab or shows its tab; Enter opens the first. Nothing to open: "Nothing running to open." ("No terminals or apps yet." when there is nothing at all), apart from "Nothing matches “…”." when only the filter leaves nothing. At its foot `New terminal` and `Connect app` (on a phone there is no rail) |
| `terminal` | create, Terminals, machine detail, workspace rail, enroll | `Run on` (online machines, preset when opened from a machine), `Name` (default the next free `shell` on the machine chosen: `shell`, else `shell 2`, …; it follows the machine until typed in), note: "Runs with your user's permissions on that machine." Action `Create terminal`: creates it, opens it in the workspace. A name taken on that machine is refused (below) |
| `app` | create, Apps, machine detail, workspace rail, enroll | `Run on`, `Name`, `Loopback port`. Line: "The app must already be running. Connecting it does not make it public." Action `Connect and open`. The foreign-listener approval (ADR-0004 §4.2) is a step inside this dialog, with today's warning text. A name taken on that machine is refused (below) |
| `resource` | a card's More, a pane's More → `Details` | state, machine, port or "Terminal session", actions `Open`, `Rename` (opens `rename` in its place), and `Stop terminal` / `Delete app` with a confirm step that keeps today's warnings. A terminal on an engine known to be older than v0.1.4: "Scrolling back with touch at the prompt needs Lem Engine v0.1.4 or newer. Run lem update on <alias>." |
| `rename` ("Rename terminal" / "Rename app") | the `resource` dialog's `Rename`, a pane's More → `Rename…` | "On <alias>", one `Name` field prefilled with the name and selected, `Cancel` and `Save` (Enter saves, Escape cancels; `Save` disabled while the name is unchanged or blank, "Saving…" while it runs). Names below. Done: the machine's list is read until it shows the new name and the dialog closes; tabs, rail, search, cards, the status bar and the frame's title follow the inventory. The machine offline: field and `Save` disabled, "The machine is offline: you can rename this terminal once it is back." An engine known to be older than v0.1.4: disabled, "Renaming needs Lem Engine v0.1.4 or newer. Run lem update on <alias>." An engine whose version cannot tell may try: its `not_found` reads "<alias> did not rename it. Renaming needs Lem Engine v0.1.4 or newer: run lem update on <alias>." |
| `rename-machine` ("Rename machine") | the machine page's `Rename` (not for a removed machine) | the same form: "The name you see it by. Its engine and connections are not affected." Works while the machine is offline (the name is the control plane's). Another of the user's machines' name: "You already have a machine named <name>." (here, and for the control plane's `alias_taken`). Done: the machines list is read again; the page title, breadcrumb, rail groups, tabs and cards follow. |
| `connection` | a pane's connection chip, the workspace status bar | state, path (direct, relayed, relay only), detail text, `Reconnect (n)`, `Relay only` / `Allow direct`. One sentence: direct or relayed is the route; the connection is end-to-end encrypted and the host's identity is checked either way |
| `search` | top bar Search, ⌘K / Ctrl+K | a field and a list of every app, terminal and machine; Enter or click opens it |
| `activity` | top bar Security activity | the newest machine changes and sign-ins, the notice's advice line, link to Settings & security |

With no online machine, `terminal` and `app` say so and offer `Connect a machine`.

**Names, one per machine and kind.** A new terminal takes no name another terminal on the same
machine has, stopped ones included; a new app none another app on it has (outer spaces and case
aside). The same name on two machines is fine: the machine is always shown beside it. `terminal`
and `app` say so under `Name` ("This machine already has a terminal named shell. Try shell 2.",
the suggestion the next free number) and send nothing until it changes. The engine is the authority
(ADR-0004 implementation notes, H): it refuses a taken name with the operation error `name_taken`,
whose message ("This machine already has a terminal named shell.") the dialogs show as it is. The
dashboard's check (`lib/names.ts`) is a courtesy that saves the round trip: it reads the inventory,
which can be stale, and while the machine's list has not been read it refuses nothing. A pane's
`+` that gets `name_taken` reads the machine's list again and tries the next free name once, under
a new key; refused again, it opens the terminal dialog. An older engine does not enforce the rule,
so a duplicate it made, or one made before the rule, is shown as it is. A rename (`rename`) is
held to the same rule, without its own name: keeping it, or changing only its case, is fine
(ADR-0004 implementation notes, R). Machines: no two of the user's machines that are not removed
share a name (outer spaces and case aside); the control plane refuses one with `alias_taken`
(ADR-0002 implementation notes), and the dialog checks first. The machine notices name a machine as
it was called when it was added, and say the name it has now beside it: "Machine studio (now
workstation) approved …"; a rename never rewrites what a notice said.
The words: "Connect app" replaces "Publish app" everywhere the user reads it.

## 4. Workspace

The runtime (`runtime/workspace.ts`, `connection.ts`, `frame-host.ts`, `fullscreen.ts`) keeps its
security behaviour unchanged. Changes:

- **Layout**: `single`, `split` (side by side) or `stack` (one above the other), replacing the
  `split` boolean. One button cycles them. The two-pane focus model stays ("tabs open here").
  Below md one pane is shown, the focused one, and the layout is left as it is (below).
- **Tab strip**: tabs as today (icon, name, machine, status dot, relay mark, close; closing a tab
  leaves the resource running), then `+` (`Add to workspace`: opens `add`), then, at the right, the
  rail toggle and the layout button. The strip scrolls sideways; the focused pane's tab (on a phone,
  the one shown) is kept in view, as the phone's navigation strip keeps its page.
- **Rail** (md and up, collapsible, the choice kept in this browser, below): "Resources", the
  apps and terminals that can be opened now (a running terminal, a connected app, on a machine
  that is online), by machine, the open ones marked; activating one opens it, or shows its tab.
  A stopped terminal and anything on an offline machine are left out, and so is a machine with
  nothing to open; so is one open in a tab that can no longer be opened, as its tab says what
  happened. The other lists (Home, Apps, Terminals, a machine's page, search) still show
  everything, with its state. Nothing to open: "Nothing running to open." Under it `Connect app`
  and `New terminal`.
- **Pane head**: name and machine, the connection chip (state and path; a button, opens
  `connection`), another one beside (two windows for an app, a prompt for a terminal: never a `+`, which
  is the tab strip's `Add to workspace` alone), `Open in its own tab` (where own tabs are on;
  `Use here` while the pane's tab is in its own tab, ADR-0014 §13), `Full screen`, `More` (a
  menu, `components/ui/menu.tsx`: `Rename…` opens `rename`, `Details` opens `resource`). Below
  `sm` every button is an icon and stays; what gives way, in order: the machine's name (a screen
  reader's only), Full screen's word, the chip's words (down to its dot), then the resource's
  name. `Reconnect` and `Relay only` live
  in the `connection` dialog; the not-connected overlay keeps `Try again`.
- **A pane's another-one-beside button** opens another tab like the one in the pane, next to it in the strip and in that
  pane (which takes the focus). For an app (`Open <label> in another tab`): a second tab onto the
  same app, with its own frame and connection, like duplicating a browser tab. For a terminal
  (`New terminal on <alias>`): a new terminal on the same machine (a fresh shell, no dialog), not
  a second view of the same shell, named after the tab's with the next free number among that
  machine's terminals, stopped ones included (`shell` makes `shell 2`; `shell 3` makes the lowest
  free of `shell`, `shell 2`, …; `lib/names.ts`), so it does not read as the tab it came from;
  if the engine refuses the name (`name_taken`), the list is read again and the next free name
  tried once; if it still cannot be made, the terminal dialog opens preset to that machine. Like every create, the button is disabled
  while the inventory says the tab's machine is offline (or before it has said), connected tab or
  not. Opening from the rail, a card, search or `add` still shows the
  resource's tab when it has one: only a pane's another-one-beside button makes a second.
- **Tab identity**: a tab is not its resource. Each tab has its own ID (`Tab.id`), frame and
  connection; panes, full screen, the `connection` dialog and the workspace document name tabs by that
  ID. What stays per resource: `data-testid` `tab-<resource id>` and `slot-<resource id>` (two tabs
  of one app have two elements with it, told apart by `data-tab`, the tab's own ID: kept so, as
  every spec and helper finds a resource's tab by its resource; one that needs a given tab of two
  uses `data-tab`), the rail's and the picker's open mark, and the reconnect cap (ADR-0002 N-30:
  per resource, so two tabs of one app share it, and each shows what is left of it). Two
  frames of one app in one page are two clients of that origin's worker, as two browser tabs on it
  are (e2e O-19): the worker carries a request on a connected frame's connection, preferring the
  focused one (`label-sw.js` `pickConnection`), so their traffic may share a connection; closing
  one leaves the other serving.
- **Status bar**: the focused pane's connection in words, and "Closing a tab does not stop what
  runs in it."
- Empty workspace: "Nothing open yet", with `New terminal` and `Connect app`.

### Kept by the control plane

The workspace is the user's, on the control plane, the same in every browser they sign in from:
a reload, another dashboard tab or another device opens the workspace as it was last written
(`runtime/workspace-sync.ts`, `runtime/workspace-doc.ts`; the endpoint `internal/cp/workspace`).

- **What**: the tabs in order (each its own random ID, the machine ID, the resource kind and ID),
  each pane's tab, the layout and the focused pane. IDs only: no alias or name (they come from
  the inventory), no permit, key or anything a frame said, not full screen. Two tabs of one app
  are two entries with their own IDs.
- **Where**: one document per user, table `workspaces` (`user_id`, `revision`, `state`,
  `updated_at`; migration 9). `GET /v1/workspace` answers `{"user_id","revision","state"}`
  (revision `0` and the empty workspace when there is none). `PUT /v1/workspace` sends
  `{"user_id","revision","state"}`, the revision it was read at: if that is still the stored one
  it is stored and the answer is the new revision; if not, `409` with problem code `conflict` and
  the stored `{"user_id","revision","state"}`. `user_id` is always the session's user: a `PUT`
  naming another is refused (`403`, problem code `user_mismatch`) and stores nothing. The shape
  is the wire contract's `workspace_state` (`{"v":1,"tabs":[{"id","machine_id","kind","ref"}],
  "layout","panes":[id|"",id|""],"focus"}`, at most 50 tabs), closed: an unknown field, a pane
  naming no tab, a second pane in `single`, a tab ID twice, a body over 16 KB (refused before it
  is parsed) is a `400` or `413` and changes nothing. Stored writes are limited to 60 a minute per
  user, and every `PUT` (stored or refused) to 240 a minute (`429`). Cookie-authenticated,
  `Origin` checked on `PUT` like every write. IDs are only checked for their form: a document may
  name a machine or resource the user does not (or no longer) own, and opening it is refused when
  the dashboard asks for a connection, as for any ID.
- **Loading**: the dashboard reads it once signed in. Until the first read answers, an empty
  workspace says "Loading your workspace…", never an empty strip. Nothing is written before a
  read has succeeded, so a page that could not read cannot overwrite what is stored. A read that
  fails leaves the workspace working, says "Not saved" in the status bar, and is retried (2 s,
  5 s, 15 s, 30 s, then each minute); once it answers, what was opened meanwhile is merged into
  what is stored (below) and written. Signed out (`401`) it stops; a write refused as it stands
  (`400`, `413`, `403`) says "Not saved" and is not sent again until the workspace changes.
- **Writing**: about a second after the last change (debounced), and at once when the page is
  hidden or left. Every write is sent with `keepalive` (a document is at most 32 KiB, about
  24 KB in practice, ADR-0015 M-10; the 64 KiB keepalive allowance is shared by every keepalive
  request in flight, and one workspace write is in flight at most), so a write under way outlives
  the page. A write is only ever sent
  over a revision the control plane answered (a read, a stored write or a conflict), never a
  guessed one: a guess could land over another device's write and replace it unmerged. So a
  page hidden or left while a read or write is under way sends what changed since the moment
  that answers, if the page still lives; if it does not, that last change is lost (it was never
  stored). Only a change writes: the document is compared, not the page.
- **Conflicts**: a `409` means another tab or device wrote first. The stored document is taken,
  this page's changes since its last read are applied to it again (tabs closed here are dropped,
  tabs opened here are added after the tab they followed; the layout, panes and focus are this
  page's if it changed them, else the stored ones) and it is written again. After two refusals in
  a row the stored document is taken as it is. What is stored is kept whole: a tab opened here
  that no longer fits (50) is closed, and the workspace says so.
- **Picking up other writes**: when the page is shown again (if it last read 2 s ago or more)
  or the window gets focus (15 s, as the inventory: focus comes back from every frame clicked
  in), it reads the document; if the revision moved and it has nothing waiting to be written, it
  takes it: new tabs appear (idle until shown), tabs closed elsewhere close here with their
  connections, and the panes and focus follow. A page never pushes its own state over a newer
  one.
- **Bound to the user**: every answer names whose document it is. An answer for another user
  than the page's (the browser's session became someone else's: they signed in in another tab
  without this one signing out) is never adopted; nothing more is read or written, the page's
  frames close, and it says "Someone signed in to Lem in another tab or window of this browser,
  so you were signed out here."
- **At most 50 tabs**: an open past that (a list, search, the picker, a pane's another-one-beside button, a create) is
  refused; the workspace says "The workspace holds at most 50 tabs. Close one to open another."
  (`workspace-notice`, dismissable). No tab is dropped quietly.
- **Narrow screens** (below md) show one pane, the focused one; showing a tab there moves the focus
  to the pane it is in, or puts it in the focused pane. The layout and the other pane are left as
  they are, so a phone does not undo a desktop's split. The layout button is not shown there.
- **Typing on a phone** (little room: below md wide or 500 px high, or iOS's keyboard up), a
  terminal focused and the on-screen keyboard up: the top bar, the machine notices, the tab strip
  and the status bar step aside, so the terminal keeps its rows; the pane head stays (what is in
  the pane, its connection, Full screen; a guest's line: whose terminal it is). They come back at
  once when the keyboard goes down or the focus leaves the terminal. The keyboard is told from the
  visible height (`visualViewport`) at least 150 px under its height with no focus, at the same
  width (Chrome on Android shrinks the layout viewport, Safari on iOS the visual one), the same
  rule as the frame's key bar; the chrome goes 200 ms after, so the frame sees the keyboard
  first, and the key bar stays up while the frame is shorter than before it (`lib/viewport.ts`,
  `keybar.js`). Not in full screen, which has its own layout.
- **The rail** (shown or hidden) is a preference of this browser, not of the workspace: one
  `localStorage` key per user, `lem.workspace.rail.v1.<user id>`, `hidden` or absent. So are the
  open folds of the lists (§2): `lem.workspace.open.v1.<user id>.<fold>` (`removed`, `stopped`),
  `open` or absent. Nothing else about the workspace is kept in the browser.
- **Sign-out** removes every `lem.workspace…` key with the rest (`signOut` removes them at once
  and again at its end; a tab that hears the broadcast removes them too; a sign-out finished on a
  later load does as well). A sign-in removes every other user's. The document stays on the
  control plane, for the next sign-in; another user reads only their own.
- **Restore connects lazily.** Tabs from the document come without a frame, as `idle` ("not
  connected yet", grey; `data-status="idle"`), named "Terminal" or "App" on "…" until the
  inventory names them. Nothing connects until (1) the inventory has confirmed the resource, and
  (2) the tab is shown in a pane while the Workspace page is shown. A reload on the Workspace
  connects the tabs in its panes (one or two; one on a phone); the rest connect when first shown;
  a reload on another page connects nothing until the Workspace is opened. Until the inventory
  answers, a shown tab says "Checking this tab…", with `Check again`, which reads the inventory
  again.
- **Reconcile** with the inventory (each time it changes), for tabs not connected yet: a machine
  gone or removed, or a resource no longer listed or no longer openable (a terminal stopped or
  exited, an app deleted), drops the tab quietly (and the next write drops it from the document),
  but only on an inventory read made after the tab came from the document: a read from before
  may predate it (opened on another device a moment ago), and a drop on it would be written over
  that device's tab. Until then the tab stays "Checking", and the machine's list (or the
  machines, for a machine not in the list read) is read again at once, or as soon as the
  Workspace page is mounted if it is not.
  A machine offline keeps the tab, as `offline` ("Machine offline", grey;
  `data-status="offline"`; its pane says "`<machine>` is offline. `<label>` connects once it is
  back." with `Check again`, which reads the inventory again); it connects when shown once the
  machine is back. A machine whose list cannot be read keeps the tab waiting (`Check again`). Tabs
  already connected are left alone (§2's status rule). Every tab takes the alias and name as
  listed now.
- **Several dashboard tabs and devices**: each has its own frames and connections; the document
  only says which tabs there are and how they are laid out. A second tab or device opening the
  workspace connects the tabs it shows: new connections of its own (a terminal takes up to 8
  attachments, an app's frames share its origin's worker), and the first one's are not touched.
  Frames are coordinated across tabs of one browser by `lem-frames` as before: a tab from the
  document takes the lock only when it is framed.
- **Rollback**: migration 9 only adds the table. A control plane image from before it refuses to
  start on a database that has it (the schema version is newer), so going back past it means
  restoring the database too, not just the image.

## 5. Naming contract (tests rely on it)

Kept exactly: a single visible button named `Sign out`; `list` named `Machines` whose items contain
the alias and `online`/`offline`; `list` named `Terminals` and `Apps` whose items contain the label
and state; `data-testid` `tab-<id>` (with `data-status`, `data-path`), `slot-<id>`, `exit-full`,
`machine-notices`, `key-fingerprint`, `approver`; `list` `Sessions`, `list` `Machine changes`;
the enroll page's labels and sentences (`Code`, `Continue`, `Name it`, `Approve`, …); the
`Full screen: <label>` and `Exit full screen: <label> on <machine>` buttons and the full-screen
status sentences; `Close <label>` on a tab; `alertdialog` names `Remove <alias>`,
`Stop <label>`, `Delete <label>`, `Sign out everywhere`.

Kept: the region is named `Workspace`. New: the tab strip's `+` is `Add to workspace` (was `New
tab`), its dialog `Add to workspace` with a `searchbox` named `Find a terminal or app`; a pane's
another-one-beside button is `Open <label> in another tab` (an app) or `New terminal on <alias>` (a
terminal), and its own-tab button `Open in its own tab: <label>` or `Use here: <label>`; `data-status`
also takes `idle` and `offline` (a tab from the document not connected yet); the status bar's
`workspace-unsaved` ("Not saved") shows while the workspace cannot be read or written; tabs and slots carry `data-tab`
(the tab's own ID; with two tabs of one resource, `data-testid` is not unique and `data-tab` tells
them apart). Also new: `workspace-notice` (a refused open, dismissable). Changed: a card's open action is a button named `Open <label>` or
`Resume <label>`; its More button is `More: <label>`. A pane's `More: <label>` is a menu button
(`aria-haspopup="menu"`) whose `menu`, also named `More: <label>`, has the `menuitem`s `Rename…` and
`Details`. `Reconnect (n)` and `Relay only` are inside the
`connection` dialog, opened by the pane's button named `Connection: <label>`. Dialogs are `dialog`
elements named by their title. New: the folds are buttons whose names start `Removed` and
`Stopped` (then the count), with `aria-expanded`; inside, the `list`s `Removed machines`, `Stopped
terminals` and `Stopped apps`; `Machines`, `Terminals` and `Apps` hold the rest.

## 6. Work order

1. Foundation: ui primitives, shell, routes, inventory, the dialog controller with `create`,
   `terminal`, `app`.
2. In parallel: pages and `resource`/`search`; workspace and `connection`; settings, `activity`,
   enroll steps.
3. The Playwright suites (`web/tests-runtime`, `e2e/tests`) follow the new DOM; then the gate.
