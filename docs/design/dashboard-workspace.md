# Dashboard refactor: the workspace layout

Status: in progress on the dashboard refactor branch. Source: the product study ("study 02"), in its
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
- **Machines**: the machine list, primary action `Add machine`.
- **Machine detail**: back link, alias and status, `Refresh`. Sections **Apps** (action `Connect
  app`) and **Terminals** (action `New terminal`) as cards, each preset to this machine. At the
  bottom, `Remove machine` (destructive, confirmed in a dialog that names the machine and says it is
  final).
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
is disabled (still named `Open <label>` / `Resume <label>`), the rail item is disabled and search
goes to the machine's page; `More` and the resource dialog still open. In that dialog `Stop
terminal` / `Delete app` are disabled too, with one line saying they can be used once the machine is
back. Lists put an offline machine's resources after the online ones (otherwise in order) and dim
them; Home's **Continue working** lists terminals on online machines only. Tabs already open are left alone: a direct
connection can outlive the machine's control channel, so only new opens are gated.

## 3. Dialogs

One controller (`useDialogs()`), one dialog open at a time, each on native `<dialog>`.

| Dialog | Opened from | Content |
|---|---|---|
| `create` | top bar Create | choices: `New terminal`, `Connect an app`, `Connect a machine` (goes to `/enroll`) |
| `add` ("Add to workspace") | workspace tab strip `+` | a field (`Find a terminal or app`) and every terminal and app by machine, as the rail lists them (`workspace/ResourceList.tsx`, one component for both): offline machines' items disabled with their status, open ones marked; choosing one opens it as a tab or shows its tab; Enter opens the first that can be opened. At its foot `New terminal` and `Connect app` (on a phone there is no rail) |
| `terminal` | create, Terminals, machine detail, workspace rail, enroll | `Run on` (online machines, preset when opened from a machine), `Name` (default `shell`), note: "Runs with your user's permissions on that machine." Action `Create terminal`: creates it, opens it in the workspace |
| `app` | create, Apps, machine detail, workspace rail, enroll | `Run on`, `Name`, `Loopback port`. Line: "The app must already be running. Connecting it does not make it public." Action `Connect and open`. The foreign-listener approval (ADR-0004 §4.2) is a step inside this dialog, with today's warning text |
| `resource` | a card's More, a pane's More | state, machine, port or "Terminal session", actions `Open`, and `Stop terminal` / `Delete app` with a confirm step that keeps today's warnings |
| `connection` | a pane's connection chip, the workspace status bar | state, path (direct, relayed, relay only), detail text, `Reconnect (n)`, `Relay only` / `Allow direct`. One sentence: direct or relayed is the route; the connection is end-to-end encrypted and the host's identity is checked either way |
| `search` | top bar Search, ⌘K / Ctrl+K | a field and a list of every app, terminal and machine; Enter or click opens it |
| `activity` | top bar Security activity | the newest machine changes and sign-ins, the notice's advice line, link to Settings & security |

With no online machine, `terminal` and `app` say so and offer `Connect a machine`.
The words: "Connect app" replaces "Publish app" everywhere the user reads it.

## 4. Workspace

The runtime (`runtime/workspace.ts`, `connection.ts`, `frame-host.ts`, `fullscreen.ts`) keeps its
security behaviour unchanged. Changes:

- **Layout**: `single`, `split` (side by side) or `stack` (one above the other), replacing the
  `split` boolean. One button cycles them. The two-pane focus model stays ("tabs open here").
  Below md only `single` is offered, as today.
- **Tab strip**: tabs as today (icon, name, machine, status dot, relay mark, close; closing a tab
  leaves the resource running), then `+` (`Add to workspace`: opens `add`), then, at the right, the
  rail toggle and the layout button.
- **Rail** (md and up, collapsible, the choice kept with the workspace, below): "Resources", every
  app and terminal by machine, the open ones marked; activating one opens it, or shows its tab.
  Under it `Connect app` and `New terminal`.
- **Pane head**: name and machine, the connection chip (state and path; a button, opens
  `connection`), `+`, `Full screen`, `More` (opens `resource`). `Reconnect` and `Relay only` live
  in the `connection` dialog; the not-connected overlay keeps `Try again`.
- **A pane's `+`** opens another tab like the one in the pane, next to it in the strip and in that
  pane (which takes the focus). For an app (`Another tab: <label>`): a second tab onto the same app,
  with its own frame and connection, like duplicating a browser tab. For a terminal
  (`New terminal on <alias>`): a new terminal on the same machine, made with the terminal dialog's
  default name (`shell`) and no dialog; if it cannot be made, the terminal dialog opens preset to
  that machine. (`TERMINAL_BESIDE` in `WorkspaceView.tsx` switches it to a second view of the same
  shell, which the host allows: up to 8 attachments per terminal.) The `+` is disabled while the
  tab's machine is offline. Opening from the rail, a card, search or `add` still shows the
  resource's tab when it has one: only a pane's `+` makes a second.
- **Tab identity**: a tab is not its resource. Each tab has its own ID (`Tab.id`), frame and
  connection; panes, full screen, the `connection` dialog and the kept workspace name tabs by that
  ID. What stays per resource: `data-testid` `tab-<resource id>` and `slot-<resource id>` (two tabs
  of one app have two elements with it, told apart by `data-tab`), the rail's and the picker's open
  mark, and the reconnect cap (ADR-0002 N-30: per resource, so two tabs of one app share it). Two
  frames of one app in one page are two clients of that origin's worker, as two browser tabs on it
  are (e2e O-19): the worker carries a request on a connected frame's connection, preferring the
  focused one (`label-sw.js` `pickConnection`), so their traffic may share a connection; closing
  one leaves the other serving.
- **Status bar**: the focused pane's connection in words, and "Closing a tab does not stop what
  runs in it."
- Empty workspace: "Nothing open yet", with `New terminal` and `Connect app`.

### Kept across reloads

The workspace comes back as it was left when the dashboard is loaded again in the same browser
(`runtime/persist.ts`).

- **What**: the tabs in order (machine ID, resource kind and ID, the machine's alias and the
  resource's name as last known), each pane's tab, the layout, the focused pane and whether the
  rail is shown. Not full screen. IDs and names only: no permit, key or anything a frame said.
- **Where**: one JSON value in the dashboard origin's `localStorage`, per user:
  `lem.workspace.v1.<user id>`, `{"v":1,"tabs":[{"machine","alias","kind","id","label"}],
  "panes":[i|null,i|null],"layout","focus","rail"}` (at most 50 tabs). Written on every change of
  them (unchanged values are not rewritten); a tab closed is gone from it.
- **Read strictly**: a value that is not exactly that shape (a key more or fewer, an index out of
  range, a second pane in `single`, an ID outside `[A-Za-z0-9_-]{1,128}`, …) is removed whole and the
  workspace starts empty. No migration: a new shape is a new version, and the old value is dropped.
- **Removed** at sign-out with the rest (`signOut` removes every user's at once and again at its
  end, after any write another tab made before it heard the broadcast; a tab that hears the
  broadcast removes them too; a sign-out finished on a later load does as well). A sign-in removes
  every other user's: another user never sees it. A session that merely expires keeps it, as it
  keeps the recorded app origins.
- **Restore connects lazily.** Kept tabs come back without a frame, as `idle` ("not connected
  yet", grey; `data-status="idle"`). Nothing connects until (1) the inventory has confirmed the
  resource, and (2) the tab is shown in a pane while the Workspace page is shown. A reload on the
  Workspace connects the tabs in its panes (one or two); the rest connect when first shown; a
  reload on another page connects nothing until the Workspace is opened. First paint does not wait
  for the inventory: until it answers, a shown kept tab says "Checking `<label>` on `<machine>`…".
- **Reconcile** with the inventory (each time it changes), for tabs not connected yet: a machine
  gone or removed, or a resource no longer listed or no longer openable (a terminal stopped or
  exited, an app deleted), drops the tab quietly. A machine offline keeps the tab, as `offline`
  ("Machine offline", grey; `data-status="offline"`; its pane says "`<machine>` is offline.
  `<label>` connects once it is back." with `Check again`, which reads the inventory again); it
  connects when shown once the machine is back. A machine whose list cannot be read keeps the tab
  waiting (`Check again`). Tabs already connected are left alone (§2's status rule). Every tab
  takes the alias and name as listed now.
- **Several dashboard tabs**: each writes its own workspace, whole, on its own changes: the last
  change wins, and no tab reads another's writes while open. A second dashboard tab restores the
  last written workspace and connects its shown tabs: those are new connections of their own (a
  terminal takes up to 8 attachments, an app's frames share its origin's worker), and the first
  tab's connections are not touched. Frames are coordinated across tabs by `lem-frames` as before:
  a kept tab takes the lock only when it is framed.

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
`+` is `Another tab: <label>` (an app) or `New terminal on <alias>` (a terminal); `data-status`
also takes `idle` and `offline` (a kept tab not connected yet); tabs and slots carry `data-tab`
(the tab's own ID). Changed: a card's open action is a button named `Open <label>` or
`Resume <label>`; its More button is `More: <label>`. `Reconnect (n)` and `Relay only` are inside the
`connection` dialog, opened by the pane's button named `Connection: <label>`. Dialogs are `dialog`
elements named by their title.

## 6. Work order

1. Foundation: ui primitives, shell, routes, inventory, the dialog controller with `create`,
   `terminal`, `app`.
2. In parallel: pages and `resource`/`search`; workspace and `connection`; settings, `activity`,
   enroll steps.
3. The Playwright suites (`web/tests-runtime`, `e2e/tests`) follow the new DOM; then the gate.
