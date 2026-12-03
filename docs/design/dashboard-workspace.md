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
| `create` | top bar Create, workspace tab strip `+` | choices: `New terminal`, `Connect an app`, `Connect a machine` (goes to `/enroll`) |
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
  leaves the resource running), then `+` (opens `create`), then, at the right, the rail toggle and
  the layout button.
- **Rail** (md and up, collapsible, the choice kept in `localStorage`): "Resources", every app and
  terminal by machine, the open ones marked; activating one opens it. Under it `Connect app` and
  `New terminal`.
- **Pane head**: name and machine, the connection chip (state and path; a button, opens
  `connection`), `Full screen`, `More` (opens `resource`). `Reconnect` and `Relay only` live in the
  `connection` dialog; the not-connected overlay keeps `Try again`.
- **Status bar**: the focused pane's connection in words, and "Closing a tab does not stop what
  runs in it."
- Empty workspace: "Nothing open yet", with `New terminal` and `Connect app`.

## 5. Naming contract (tests rely on it)

Kept exactly: a single visible button named `Sign out`; `list` named `Machines` whose items contain
the alias and `online`/`offline`; `list` named `Terminals` and `Apps` whose items contain the label
and state; `data-testid` `tab-<id>` (with `data-status`, `data-path`), `slot-<id>`, `exit-full`,
`machine-notices`, `key-fingerprint`, `approver`; `list` `Sessions`, `list` `Machine changes`;
the enroll page's labels and sentences (`Code`, `Continue`, `Name it`, `Approve`, …); the
`Full screen: <label>` and `Exit full screen: <label> on <machine>` buttons and the full-screen
status sentences; `Close <label>` on a tab; `alertdialog` names `Remove <alias>`,
`Stop <label>`, `Delete <label>`, `Sign out everywhere`.

Kept: the region is named `Workspace`. Changed: a card's open action is a button named `Open <label>` or
`Resume <label>`; its More button is `More: <label>`. `Reconnect (n)` and `Relay only` are inside the
`connection` dialog, opened by the pane's button named `Connection: <label>`. Dialogs are `dialog`
elements named by their title.

## 6. Work order

1. Foundation: ui primitives, shell, routes, inventory, the dialog controller with `create`,
   `terminal`, `app`.
2. In parallel: pages and `resource`/`search`; workspace and `connection`; settings, `activity`,
   enroll steps.
3. The Playwright suites (`web/tests-runtime`, `e2e/tests`) follow the new DOM; then the gate.
